import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {lstat, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, extname, isAbsolute, join} from 'node:path';

import {fail, ok, toolFromDef} from '@n8n-werk/core';
import type {Attachment} from '@n8n-werk/protocol';
import {MAX_ATTACHMENT_BYTES} from '@n8n-werk/protocol/host-api/inputs';
import {z} from 'zod';

import {workspaceFile} from '../threads/workspace-file';
import worker from './document.py?raw';
import ocrScript from './ocr.ps1?raw';

const cell = z.union([z.string().max(10000), z.number()]);
const rows = z.array(z.array(cell).min(1).max(50)).min(1).max(1000);
const schema = z.object({
  action: z.enum(['read', 'report', 'edit', 'workbook', 'pdf']),
  source: z
    .string()
    .optional()
    .describe('Workspace path or attachment:filename.ext for a received file.'),
  output: z
    .string()
    .optional()
    .describe('New filename in your working folder, including extension.'),
  page: z.number().int().min(1).optional(),
  ocr: z.boolean().optional(),
  title: z.string().optional(),
  sections: z
    .array(
      z.object({
        heading: z.string(),
        body: z.string().optional(),
        table: rows.optional(),
      }),
    )
    .min(1)
    .max(60)
    .optional(),
  find: z.string().min(1).optional(),
  replace: z.string().optional(),
  sheets: z
    .array(
      z.object({
        name: z.string().min(1).max(31),
        rows,
        chart: z
          .string()
          .optional()
          .describe(
            'Optional bar chart title. First column labels, other columns numeric.',
          ),
      }),
    )
    .min(1)
    .max(16)
    .optional(),
});

function python() {
  const candidates = [
    process.env.WERK_PYTHON,
    ...(process.env.PATH ?? '')
      .split(delimiter)
      .filter(isAbsolute)
      .map(p => join(p, 'python.exe')),
  ];

  const exe = candidates.find(
    p =>
      p &&
      isAbsolute(p) &&
      existsSync(p) &&
      !p.toLowerCase().includes('\\windowsapps\\'),
  );

  if (!exe)
    throw new Error(
      'Set WERK_PYTHON to the absolute path of Python with the Werk document dependencies.',
    );

  return exe;
}

export async function documentWorker(
  request: z.infer<typeof schema>,
  file?: string,
  signal?: AbortSignal,
): Promise<{bytes?: string; text?: string}> {
  const ext = file ? extname(file).toLowerCase() : '';
  let data: string | undefined;

  if (file) {
    if (!['.xlsx', '.docx', '.pdf'].includes(ext))
      throw new Error('Choose an XLSX, DOCX or PDF file.');
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > MAX_ATTACHMENT_BYTES)
      throw new Error('Expected a regular document up to 20 MB.');
    data = (await readFile(file)).toString('base64');
  }

  signal?.throwIfAborted();
  const payload = JSON.stringify({...request, ext, data, ocrScript});

  return new Promise((resolve, reject) => {
    const child = execFile(
      python(),
      ['-I', '-X', 'utf8', '-c', worker],
      {
        cwd: tmpdir(),
        windowsHide: true,
        signal,
        timeout: 90000,
        maxBuffer: 30 * 1024 ** 2,
        encoding: 'utf8',
      },
      (err, stdout) => {
        if (err) {
          reject(
            new Error(
              'Document worker failed. Check Python and the local document dependencies.',
            ),
          );

          return;
        }

        try {
          const response = JSON.parse(stdout);
          if (response.error) reject(new Error(response.error));
          else resolve(response);
        } catch {
          reject(new Error('Invalid document response'));
        }
      },
    );

    child.stdin?.on('error', reject);
    child.stdin?.end(payload);
  });
}

export function documentTools(
  dir: string,
  incoming: () => readonly Attachment[],
) {
  return {
    tools: {
      werk_document: toolFromDef({
        description:
          'Process local Office documents. read extracts text, tables, sheet cells, formula strings and cached values (PDF up to 10 pages, automatic OCR on scans). report creates a DOCX from title and sections. edit replaces exact single-run text in a DOCX copy preserving styles. workbook creates XLSX sheets with headers, local formulas and optional charts. pdf renders DOCX headings, paragraphs and tables into a new PDF, without images or exact pagination. Use attachment:filename.ext for incoming files. Use message_bot attachments to deliver outputs.',
        schema,
        async approval(input, {policy, parentPolicy}) {
          if (input.action === 'read') return null;
          const policies = [policy, parentPolicy];
          const decision = policies.includes('read-only')
            ? 'deny'
            : policies.includes('ask')
              ? 'ask'
              : 'allow';

          return {
            decision,
            action: {
              kind: 'write',
              path: input.output ?? '',
              preview: 'Create document: ' + input.action,
            },
          };
        },
        async run(input, {sandbox, signal, subagent, reviewProfile}) {
          try {
            if (subagent || reviewProfile)
              return fail('Use the main local chat to work with documents.');
            const {source, action, output} = input;
            let file: string | undefined;

            if (action === 'read' || action === 'edit' || action === 'pdf') {
              if (!source) return fail('Provide a source document.');
              if (source.startsWith('attachment:')) {
                const matches = incoming().filter(
                  a => a.name === source.slice(11),
                );

                const a = matches[0];
                if (!a || matches.length !== 1 || !/^[\w-]+\.\w+$/.test(a.id))
                  return fail('Choose one unique attachment from this turn.');
                file = join(dir, a.id);
              } else file = workspaceFile(source, sandbox);
              if (action !== 'read' && extname(file).toLowerCase() !== '.docx')
                return fail('A DOCX source is required.');
            }

            if (action === 'read') {
              const {text} = await documentWorker(input, file, signal);

              return ok(text || '(empty document)', 'Read ' + source);
            }

            const suffix =
              action === 'workbook'
                ? '.xlsx'
                : action === 'pdf'
                  ? '.pdf'
                  : '.docx';

            if (
              !output ||
              /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(output) ||
              !/^[-\p{L}\p{N}_][\p{L}\p{N}_. -]{0,150}$/u.test(output) ||
              extname(output).toLowerCase() !== suffix
            )
              return fail('Use a new filename ending with ' + suffix);
            if (action === 'report' && (!input.title || !input.sections))
              return fail('Provide title and sections.');
            if (action === 'workbook' && !input.sheets)
              return fail('Provide sheets.');
            if (
              action === 'edit' &&
              (!input.find || input.replace === undefined)
            )
              return fail('Provide find and replace.');
            const dest = workspaceFile(output, sandbox);
            if (existsSync(dest)) return fail('Choose a new output filename.');
            const result = await documentWorker(input, file, signal);
            if (!result.bytes) throw new Error('Document creation failed.');
            const bytes = Buffer.from(result.bytes, 'base64');
            if (bytes.length > MAX_ATTACHMENT_BYTES)
              throw new Error('Document exceeds 20 MB.');
            signal.throwIfAborted();
            await writeFile(dest, bytes, {flag: 'wx'});

            return ok(
              'Created ' + output + ' (' + bytes.length + ' bytes).',
              'Created ' + output,
            );
          } catch (e) {
            return fail(
              e instanceof Error ? e.message : 'Document processing failed',
            );
          }
        },
      }),
    },
  };
}
