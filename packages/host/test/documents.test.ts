import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {documentWorker} from '../src/documents/document-tool.ts';
import {createHost, connectInMemory} from '../src/index.ts';
import {attachmentText} from '../src/threads/attachments.ts';
import {testEnv} from './host-env.ts';

const live =
  process.platform === 'win32' && process.env.WERK_LIVE_CODEX === '1';

const local =
  process.platform === 'win32' &&
  (process.env.WERK_TEST_DOCUMENTS === '1' || live);

async function create(
  file: string,
  req: Parameters<typeof documentWorker>[0],
  source?: string,
) {
  const result = await documentWorker(req, source);
  assert.ok(result.bytes);
  writeFileSync(file, Buffer.from(result.bytes, 'base64'));
}

async function sales(dir: string) {
  const file = join(dir, 'satis.xlsx');
  await create(file, {
    action: 'workbook',
    sheets: [
      {
        name: 'Satışlar',
        rows: [
          ['Ay', 'Gelir', 'Maliyet'],
          ['Ocak', 120000, 85000],
          ['Şubat', 150000, 95000],
          ['Mart', 180000, 110000],
        ],
        chart: 'Gelir ve maliyet',
      },
      {
        name: 'Hedefler',
        rows: [
          ['Ölçüt', 'TL'],
          ['Gelir hedefi', 420000],
          ['Kâr hedefi', 145000],
          ['Planlanan maliyet', '=B2-B3'],
        ],
      },
    ],
  });

  return file;
}

test(
  'local workbook, Word edit and PDF round trip in Turkish',
  {skip: !local},
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-files-'));
    await sales(dir);
    const excel = await attachmentText(dir, 'satis.xlsx');
    assert.match(excel ?? '', /charts: 1/);
    assert.match(excel ?? '', /Hedefler/);
    assert.match(excel ?? '', /=B2-B3/);
    const word = join(dir, 'report.docx');
    const edit = join(dir, 'edit.docx');
    const pdf = join(dir, 'final.pdf');
    await create(word, {
      action: 'report',
      title: 'İlk çeyrek',
      sections: [
        {
          heading: 'Sonuç',
          body: 'Taslak',
          table: [
            ['Ay', 'Kâr'],
            ['Şubat', 55000],
          ],
        },
      ],
    });

    await create(
      edit,
      {action: 'edit', find: 'Taslak', replace: 'Onaylandı'},
      word,
    );

    assert.match((await attachmentText(dir, 'report.docx')) ?? '', /Taslak/);
    assert.match((await attachmentText(dir, 'edit.docx')) ?? '', /Onaylandı/);
    await create(pdf, {action: 'pdf'}, edit);
    const result = await documentWorker({action: 'read'}, pdf);
    for (const value of ['İlk çeyrek', 'Onaylandı', 'Şubat', '55000'])
      assert.ok(result.text?.includes(value));
    await assert.rejects(
      create(join(dir, 'bad.xlsx'), {
        action: 'workbook',
        sheets: [
          {name: 'test', rows: [['=WEBSERVICE("https://example.invalid")']]},
        ],
      }),
      /local arithmetic/,
    );
  },
);

test(
  'three local Codex bots analyse Excel, write Word and deliver a reviewed PDF',
  {skip: !live, timeout: 480000},
  async t => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-quarter-'));
    const desktop = {
      openPath: async () => '',
      showItemInFolder: () => {},
      openExternal: async () => {},
      pickFolders: async () => [],
      openInBrowser: async () => {},
    };

    const host = await createHost({
      env: {...testEnv(dir), desktop},
      loadCatalog: false,
    });

    try {
      const client = connectInMemory(
        host.dispatcher(() => ({}) as never),
        host.events,
      );

      const bot = async (name: string, job: string) => {
        const folder = join(dir, name);
        mkdirSync(folder);

        return client.invoke('saveBot', null, {
          policy: 'auto',
          model: 'codex/chatgpt',
          mcpServers: [],
          routines: [],
          name,
          folders: [folder],
          job: 'Use only werk_document and message_bot. ' + job,
        });
      };

      const writer = await bot(
        'Yazar',
        'Read attachment:analiz.xlsx. Create a Turkish report rapor.docx with title, monthly table, total revenue, cost, profit, margin and target variance. Return it via message_bot answering true and attachments ["rapor.docx"] to Analist.',
      );

      const publisher = await bot(
        'Yayin',
        'Check the arithmetic in attachment:rapor.docx using read. Use pdf to render that DOCX to teslim.pdf. Verify the PDF via read. Return it via message_bot answering true and attachments ["teslim.pdf"] to Analist.',
      );

      const analyst = await bot(
        'Analist',
        'For satis.xlsx use read then workbook to create analiz.xlsx with monthly figures, chart and a summary of totals, margins and targets. Send it as a file to Yazar and end the turn. When rapor.docx arrives send it to Yayin for review via attachments ["attachment:rapor.docx"] and stop. When teslim.pdf arrives, read it and report results. Never delegate again.',
      );

      const names = new Map(
        [analyst, writer, publisher].map(b => [b.threadId, b.name]),
      );

      const flow: string[] = [];
      const done = new Promise<void>((resolve, reject) => {
        t.signal.addEventListener('abort', () => reject(t.signal.reason), {
          once: true,
        });

        client.on('event', e => {
          const name = names.get(e.sessionId);
          if (!name) return;

          if (e.type === 'turn.started') {
            const file = e.attachments?.[0];
            flow.push(name + '/' + file?.name);
            if (file?.name === 'teslim.pdf')
              assert.deepEqual(
                readFileSync(
                  join(host.context.store.attachmentsDir(e.sessionId), file.id),
                ),
                readFileSync(join(dir, 'Yayin', 'teslim.pdf')),
              );
          }

          if (e.type === 'turn.finished') {
            if (e.status !== 'completed')
              reject(new Error(name + ' ' + e.status));
            else if (name === 'Analist' && flow.length >= 5) resolve();
          }
        });
      });

      await client.invoke('messageThread', analyst.threadId, {
        text: 'Analyze sales, costs, profit and target variances. Have Yazar write a Word report and Yayin review and return the PDF.',
        attachments: [{path: await sales(dir)}],
      });

      await done;
      assert.deepEqual(flow, [
        'Analist/satis.xlsx',
        'Yazar/analiz.xlsx',
        'Analist/rapor.docx',
        'Yayin/rapor.docx',
        'Analist/teslim.pdf',
      ]);

      for (const path of [
        'Analist/analiz.xlsx',
        'Yazar/rapor.docx',
        'Yayin/teslim.pdf',
      ]) {
        const {text} = await documentWorker({action: 'read'}, join(dir, path));
        const numbers = text?.replace(/[.,\s]/g, '');
        for (const value of ['450000', '290000', '160000'])
          assert.ok(numbers?.includes(value), path + ' ' + value);
      }
    } finally {
      await host.dispose(1000);
    }
  },
);
