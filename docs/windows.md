# Windows x64 and Codex CLI

This fork runs the Electron desktop app and embedded PostgreSQL natively on Windows. No WSL distribution is required. The first launch may take a minute while the database initializes.

## Build

Use Node.js 24 and pnpm 12.4.2 from the repository root.

```powershell
npx --yes pnpm@12.4.2 install --frozen-lockfile
npx --yes pnpm@12.4.2 --filter @n8n-werk/desktop dist:win
```

The unsigned installer is under `apps/desktop/dist`. The Windows build uses the x64 binaries supplied by the locked packages, including node-pty. It keeps the app outside ASAR so the server can start the PostgreSQL executables from regular Windows paths. For development, run `npx --yes pnpm@12.4.2 desktop`.

## Use Codex App Server in chat and bots

Install a Codex CLI with App Server support (tested with 0.180.0-alpha.5). Use `codex login` to sign in with ChatGPT and check `codex login status`. Restart Werk after installing Codex. Werk finds codex.exe via WERK_CODEX_EXE, PATH or the installed OpenAI.Codex Windows package.

Choose **Codex (ChatGPT)** as the default model. On the welcome screen or under **New workspace**, choose **Start chat without a folder**. Werk groups these threads under Codex Chats. Each gets a separate local folder under the Werk data directory (`codex-chats/<thread-id>`) on first use. In the file browser it is named `chat`. Like other workspace files, these files remain on disk after the thread is deleted.

Alternatively select one or more local folders. The first folder is the working directory and the others are additional workspace roots. The parent directory is never added automatically. Werk checks the returned sandbox mode, network flag, working directory and extra writable roots before sending the prompt. This restricts writes. Local file reads follow the Codex sandbox's read policy. Missing or unlinked project sources do not become temporary folders.

Run `node --import tsx --import ./raw-loader.mjs --test test/codex-workspaces.test.ts` from packages/host with `WERK_LIVE_CODEX=1` to test projectless chats, multiple folders, write boundaries and bot storage using the signed-in account.

Select **Codex (ChatGPT)** in the composer. It is the default when no other models are configured. For a local bot, select the same model, set the job, folders and policy, then send a message or run a routine. The first available folder is the working directory. Additional bot folders are writable in Auto mode. A bot with no extra folders uses its own folder.

Werk starts a hidden App Server over stdio per turn and checks for ChatGPT authentication. API key environment variables are removed. The model still requires an online ChatGPT account and consumes plan usage. No Werk cloud machine is used. Werk keeps the conversation and supplies up to 24 earlier messages with a 64,000 character text budget to each ephemeral thread.

Via the paperclip or paste, attach images (PNG, JPEG, GIF, WebP) or files. Images go to the model. Other files are copied from Werk storage to a temporary directory for Codex to read with its local tools. The copies are removed after the turn. The local werk_document tool handles PDF, Word and Excel as described below. File contents read by Codex may be sent to the model. Werk's attachment limits apply.

Read-only and Ask use the read-only Codex sandbox. Auto and Yolo use workspace-write. Escalation and sandbox network access are disabled. The adapter turns off Codex apps, plugins, web search and MCP servers inherited from the Codex CLI. It uses the experimental dynamic tools feature of App Server. Cloud projects, orchestrator threads and Codex sandbox escalation remain out of scope.

## Read and create documents

The Windows desktop app exposes `werk_document` to local chats and bots. It needs an installed Python 3.11+ with python-docx 1.2+, openpyxl 3.1+, PyMuPDF 1.24+ and ReportLab 4. Set WERK_PYTHON to an absolute python.exe path or put it on PATH. The worker runs in Python isolated mode, so install the dependencies in that interpreter's environment. There is no automatic download. Windows OCR uses the installed recognition languages, and PDF export uses Arial from the Windows Fonts directory.

- Open an XLSX or DOCX attachment for a text and table preview. PDF uses the embedded viewer.
- Ask the bot to read `attachment:satis.xlsx` or a file in its project. The Excel reader lists sheets, chart counts, formulas and any cached values. It does not recalculate formulas. Reads cover the first 100 columns, up to 25,000 cells across sheets, and at most 60,000 characters. PDF reads accept a starting page and process up to ten pages. Image-only pages use OCR. Request OCR explicitly for mixed pages. Table extraction uses the PDF text layer.
- Use `workbook` for XLSX output with named sheets, numeric cells, local arithmetic or SUM/AVERAGE/MIN/MAX/COUNT ranges, and optional column charts. Use `report` for a DOCX with a title and sections containing headings, text and tables. Use `edit` to replace exact text inside individual Word runs in the body and tables, preserving the run style.
- Use `pdf` to typeset Word headings, paragraphs and tables in a new PDF. It does not replicate images, headers, footers or exact pagination. Outputs must be new filenames in the first writable project folder. Existing documents are never overwritten. The same 20 MB per-file limit applies. Legacy DOC/XLS and macro-enabled formats are outside this tool.
- A three-bot workflow can start with a spreadsheet attached to an analyst. Have the analyst send an XLSX summary to the writer, forward the returned DOCX to the publisher, then check the publisher's PDF reply. Each bot uses the local file transfer described below.

From packages/host, run `node --import tsx --import ./raw-loader.mjs --test test/documents.test.ts` with WERK_TEST_DOCUMENTS=1 for the offline round trip or WERK_LIVE_CODEX=1 for the real three-bot scenario. The live test uses the signed-in ChatGPT plan.

## Delegate to a bot and use MCP

Configure MCP connections in Werk and select the allowed connections and access level on each bot. For example, give a pricing bot access to a local rate lookup and ask a sales bot to request a quote from it. The sales bot calls `message_bot` and ends its turn. Werk starts the pricing bot in its own conversation and delivers its final answer to the sales bot as a follow-up turn.

### Send a file to another local bot

Ask the bot to attach the file to its request. For example, “Create invoice.csv, attach it to a message to InvoiceAudit, and ask for a written review.” The bot calls `message_bot` with `attachments: ["invoice.csv"]`. Paths are relative to its first workspace folder. Absolute paths must be inside its own mounts. To forward a file from the incoming message, use `attachments: ["attachment:invoice.csv"]`.

For a file response the reviewer calls `message_bot` with the requesting bot, a message, `answering: true` and `attachments: ["review.json"]`. A successful file reply replaces the automatic text reply. The recipient gets independent copies, including when delivery is queued. No shared folder is needed. Select up to 10 uniquely named files totaling at most 20 MB per handoff. Image processing follows Werk's normal attachment rules.

Codex can use Werk's `find_tools` and `call_tool` catalog, including `werk_mcp` in the `werk` namespace, and the bot and board tools when offered by Werk. The existing Werk tool runner validates calls, records events and enforces the session's normal approval and MCP access rules. Werk runs MCP servers independently of the Codex shell sandbox. Only connect trusted servers. A pending Codex tool request expires after 15 minutes. Restarting the app ends the live request.

For the opt-in live test from packages/host, set WERK_LIVE_CODEX=1 and run `node --import tsx --import ./raw-loader.mjs --test test/codex-chat.test.ts`. It uses a temporary project to exercise edits, a bot with CSV and PNG attachments, a manual routine run, a read-only bot and a two-bot price quote using a local stdio MCP fixture. The fixture runs only in the test profile. To run the two-way file review test with the same settings, use `test/bot-files.test.ts`.
