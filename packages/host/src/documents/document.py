"""Local document operations. Read one JSON request, return text or base64 bytes."""
import base64
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape


def office(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) > 4096 or sum(e.file_size for e in entries) > 80 * 1024**2:
            raise ValueError("Office archive is too large")
        for e in entries:
            if e.filename.lower().endswith("vbaproject.bin"):
                raise ValueError("Macro-enabled documents are unsupported")
            if e.filename.endswith((".xml", ".rels")) and b"<!DOCTYPE" in archive.read(e).replace(b"\0", b""):
                raise ValueError("Unsupported XML document")
    return io.BytesIO(data)


def parts(doc):
    from docx.table import Table
    for block in doc.iter_inner_content():
        if isinstance(block, Table):
            yield "table", [[c.text for c in row.cells] for row in block.rows]
        else:
            yield block.style.name, block.text


def table_text(rows):
    return "\n".join("\t".join("" if x is None else str(x) for x in row) for row in rows)


def read_excel(data):
    from openpyxl import load_workbook
    book = load_workbook(office(data), keep_links=False)
    cached = load_workbook(io.BytesIO(data), read_only=True, data_only=True, keep_links=False)
    lines = []
    budget = 25000
    for sheet in book:
        lines.append(f"[{sheet.title}] {sheet.max_row} × {sheet.max_column} | charts: {len(sheet._charts)}")
        width = min(sheet.max_column, 100)
        limit = min(sheet.max_row, budget // width)
        if limit:
            values = cached[sheet.title].iter_rows(max_row=limit, max_col=width, values_only=True)
            for row, cache in zip(sheet.iter_rows(max_row=limit, max_col=width), values):
                lines.append(table_text([[f"{cell.value} [{v}]" if cell.data_type == "f" and v is not None else cell.value
                                          for cell, v in zip(row, cache)]]))
        budget -= limit * width
        if limit < sheet.max_row or width < sheet.max_column:
            lines.append("[Preview truncated]")
    return "\n".join(lines)


def workbook(req, out):
    from openpyxl import Workbook
    from openpyxl.chart import BarChart, Reference
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter
    book = Workbook()
    book.remove(book.active)
    for spec in req["sheets"]:
        sheet = book.create_sheet(spec["name"])
        for row in spec["rows"]:
            for val in row:
                if isinstance(val, str) and val.startswith("=") and not re.fullmatch(
                    r"=(?:(?:SUM|AVERAGE|MIN|MAX|COUNT)\([A-Z]+\d+:[A-Z]+\d+\)|[A-Z]+\d+|[0-9.+*/()-])+", val, re.I
                ):
                    raise ValueError("Use local arithmetic or SUM/AVERAGE/MIN/MAX/COUNT ranges")
            sheet.append(row)
        sheet.freeze_panes = "A2"
        sheet.auto_filter.ref = sheet.dimensions
        for cell in sheet[1]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="164861")
        for i, col in enumerate(sheet.columns, 1):
            sheet.column_dimensions[get_column_letter(i)].width = min(50, max(14, max(len(str(c.value)) for c in col)+3))
        if spec.get("chart"):
            chart = BarChart()
            chart.title = spec["chart"]
            chart.add_data(Reference(sheet, min_col=2, max_col=sheet.max_column, min_row=1, max_row=sheet.max_row), titles_from_data=True)
            chart.set_categories(Reference(sheet, min_col=1, min_row=2, max_row=sheet.max_row))
            sheet.add_chart(chart, f"A{sheet.max_row+3}")
    book.save(out)


def word(req, data, out):
    from docx import Document
    from docx.shared import Pt, RGBColor, Cm
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    if data:
        doc = Document(office(data))
        count = 0
        for p in list(doc.paragraphs) + [p for t in doc.tables for row in t.rows for cell in row.cells for p in cell.paragraphs]:
            for run in p.runs:
                if req["find"] in run.text:
                    run.text = run.text.replace(req["find"], req["replace"])
                    count += 1
        if not count:
            raise ValueError("No exact single-run match found. Source was left unchanged.")
    else:
        doc = Document()
        section = doc.sections[0]
        section.page_width, section.page_height = Cm(21), Cm(29.7)
        section.left_margin = section.right_margin = Cm(2.2)
        doc.styles["Normal"].font.name = "Calibri"
        doc.styles["Normal"].font.size = Pt(11)
        doc.core_properties.title = req["title"]
        doc.add_heading(req["title"], 0)
        for group in req["sections"]:
            doc.add_heading(group["heading"], 1)
            if group.get("body"):
                doc.add_paragraph(group["body"])
            rows = group.get("table")
            if rows:
                t = doc.add_table(rows=0, cols=max(map(len, rows)))
                for i, row in enumerate(rows):
                    cells = t.add_row().cells
                    for cell, val in zip(cells, row):
                        fill = OxmlElement("w:shd")
                        fill.set(qn("w:fill"), "164861" if not i else ("EAF3F5" if i % 2 else "F6F9FA"))
                        cell._tc.get_or_add_tcPr().append(fill)
                        p = cell.paragraphs[0]
                        p.paragraph_format.space_before = p.paragraph_format.space_after = Pt(5)
                        r = p.add_run(str(val))
                        r.bold = not i
                        r.font.size = Pt(10)
                        r.font.color.rgb = RGBColor.from_string("FFFFFF" if not i else "173448")
    doc.save(out)


def export_pdf(data, out):
    from docx import Document
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.colors import HexColor
    from reportlab.lib.pagesizes import A4
    from reportlab.platypus import SimpleDocTemplate, Paragraph, Table, TableStyle
    doc = Document(office(data))
    fonts = Path(os.environ["SystemRoot"]) / "Fonts"
    for name, filename in [("Regular", "arial.ttf"), ("Bold", "arialbd.ttf")]:
        pdfmetrics.registerFont(TTFont(name, str(fonts / filename)))
    pdf = SimpleDocTemplate(out, pagesize=A4, title=doc.core_properties.title, leftMargin=48, rightMargin=48, topMargin=55, bottomMargin=55)
    def paragraph(text, size=11, bold=False, color="#173448", space=0):
        return Paragraph(escape(str(text)).replace("\n", "<br/>"), ParagraphStyle("body",
            fontName="Bold" if bold else "Regular", fontSize=size, leading=size*1.45,
            textColor=HexColor(color), spaceAfter=space, keepWithNext=bold and size>12))
    story = []
    for style, block in parts(doc):
        if style == "table" and block:
            rows = [[paragraph(c, 9, not i, "#FFFFFF" if not i else "#173448") for c in row] for i,row in enumerate(block)]
            t = Table(rows, colWidths=[(pdf.width-12)/len(rows[0])]*len(rows[0]), repeatRows=1, spaceAfter=15)
            t.setStyle(TableStyle([("BACKGROUND",(0,0),(-1,0),HexColor("#164861")),
                ("ROWBACKGROUNDS",(0,1),(-1,-1),[HexColor("#EAF3F5"),HexColor("#F6F9FA")]),
                ("VALIGN",(0,0),(-1,-1),"MIDDLE"),("TOPPADDING",(0,0),(-1,-1),7),("BOTTOMPADDING",(0,0),(-1,-1),7)]))
            story.append(t)
        elif style == "Title":
            story.append(paragraph(block, 23, True, space=15))
        elif style.startswith("Heading"):
            story.append(paragraph(block, 14, True, "#066D72", 6))
        elif block:
            story.append(paragraph(block, space=12))
    if not story:
        raise ValueError("No text or tables to export")
    def footer(canvas, document):
        canvas.setFillColor(HexColor("#066D72"))
        canvas.rect(54, A4[1]-39, 54, 4, fill=1, stroke=0)
        canvas.setFont("Regular", 9)
        canvas.drawRightString(A4[0]-54, 30, str(document.page))
    pdf.build(story, onFirstPage=footer, onLaterPages=footer)


def ocr(page, script):
    import pymupdf
    with tempfile.TemporaryDirectory() as d:
        image = Path(d)/"scan.png"
        zoom = min(3, 2600 / max(page.rect.width, page.rect.height))
        page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom)).save(image)
        ps = Path(os.environ["SystemRoot"])/"System32/WindowsPowerShell/v1.0/powershell.exe"
        result = subprocess.run([str(ps), "-NoProfile", "-NonInteractive", "-Command", script],
            env={**os.environ,"WERK_SCAN":str(image)}, capture_output=True,
            timeout=25, creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode:
            raise ValueError("Windows OCR failed. Check the installed recognition languages.")
        return result.stdout.decode("utf-8-sig").strip()


def read_pdf(data,req):
    import pymupdf
    result = []
    with pymupdf.open(stream=data,filetype="pdf") as doc:
        first = req.get("page",1)-1
        if first >= len(doc):
            raise ValueError("Page out of range")
        for i in range(first,min(first+10,len(doc))):
            page=doc[i]
            text=page.get_text().strip()
            if not text or req.get("ocr"):
                text="[OCR] "+ocr(page,req["ocrScript"])
            result.append(f"Page {i+1}/{len(doc)}\n{text}")
            for t in page.find_tables().tables:
                result.append(table_text(t.extract()))
    return "\n".join(result)


def main():
    req = json.load(sys.stdin)
    data = base64.b64decode(req.get("data",""))
    out = io.BytesIO()
    action = req["action"]
    if action == "read":
        if req["ext"] == ".xlsx":
            text = read_excel(data)
        elif req["ext"] == ".docx":
            from docx import Document
            text = "\n".join(table_text(b) if style=="table" else b for style,b in parts(Document(office(data))))
        else:
            text = read_pdf(data,req)
        return {"text":text[:60000]+("\n[Preview truncated]" if len(text)>60000 else "")}
    if action == "workbook":
        workbook(req,out)
    elif action == "pdf":
        export_pdf(data,out)
    elif action in ("report","edit"):
        word(req,data,out)
    else:
        raise ValueError("Unknown document operation")
    return {"bytes":base64.b64encode(out.getvalue()).decode("ascii")}


try:
    print(json.dumps(main()))
except Exception as error:
    print(json.dumps({"error":str(error)[:400]}))
