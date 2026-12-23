import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  symlinkSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import type {Attachment} from '@n8n-werk/protocol';
import {LocalSandbox} from '@n8n-werk/sandbox';

import {deliverFiles} from '../src/bots/bot-attachments.ts';
import {CODEX_ID} from '../src/codex-chat.ts';
import {createHost, connectInMemory} from '../src/index.ts';
import {testEnv} from './host-env.ts';

test(
  'live two bots exchange an invoice and review as independent Werk attachments',
  {
    skip: process.platform !== 'win32' || process.env.WERK_LIVE_CODEX !== '1',
    timeout: 300000,
  },
  async t => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-transfer-'));
    const sales = join(dir, 'sales'),
      audit = join(dir, 'audit');

    mkdirSync(sales);
    mkdirSync(audit);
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

      const defaults = {
        policy: 'auto' as const,
        model: CODEX_ID,
        mcpServers: [],
        routines: [],
      };

      const reviewer = await client.invoke('saveBot', null, {
        ...defaults,
        name: 'InvoiceAudit',
        folders: [audit],
        job: 'Read the incoming CSV attachment. Check each line by multiplying quantity by unit price. Create review.json in your working folder with numeric correctedTotal, numeric overcharge and string badItem. Return review.json to InvoiceDesk via message_bot with answering true and attachments ["review.json"]. Do not repeat the amounts in your message.',
      });

      const author = await client.invoke('saveBot', null, {
        ...defaults,
        name: 'InvoiceDesk',
        folders: [sales],
        job: 'Prepare invoices. Delegate checking to InvoiceAudit with message_bot. When its answer arrives read its review.json attachment and save the bad item, corrected total and overcharge to final.txt. Do not delegate again.',
      });

      const turns: string[] = [];
      const received = new Map<string, Attachment[]>();
      const finished = new Promise<void>((resolve, reject) => {
        t.signal.addEventListener('abort', () => reject(t.signal.reason), {
          once: true,
        });

        client.on('event', e => {
          if (
            e.sessionId !== author.threadId &&
            e.sessionId !== reviewer.threadId
          )
            return;

          if (e.type === 'turn.started') {
            const kind = e.intent?.kind ?? 'user';
            turns.push(kind);
            received.set(kind, e.attachments ?? []);
            t.diagnostic(
              kind + ' ' + (e.attachments ?? []).map(a => a.name).join(','),
            );
          }

          if (e.type === 'tool.finished') t.diagnostic(e.summary);

          if (e.type === 'turn.finished') {
            if (e.status !== 'completed') reject(new Error(e.status));
            else if (
              e.sessionId === author.threadId &&
              turns.includes('bot-reply')
            )
              resolve();
            else if (e.sessionId === author.threadId && turns.length === 1)
              setTimeout(() => {
                if (turns.length === 1) reject(new Error('No delegation'));
              }, 5000).unref();
          }
        });
      });

      await client.invoke('messageThread', author.threadId, {
        text: 'Create invoice.csv with columns item,quantity,price,amount and exact rows A12,4,25,100 and B73,3,12,43. Keep the supplied amounts unchanged. Send invoice.csv as a file via message_bot attachments to InvoiceAudit for review. Do not include the rows or totals in your message. End your turn. When the review arrives, read its attached report and write final.txt as instructed.',
        attachments: [],
      });

      await finished;
      await delay(1000);
      assert.deepEqual(turns, ['user', 'bot', 'bot-reply']);

      for (const [kind, name, folder, target] of [
        ['bot', 'invoice.csv', sales, reviewer.threadId],
        ['bot-reply', 'review.json', audit, author.threadId],
      ] as const) {
        const files = received.get(kind);
        assert.equal(files?.length, 1);
        const a = files?.[0];
        assert.ok(a);
        assert.equal(a.name, name);
        assert.equal(a.path, undefined);
        const copy = join(host.context.store.attachmentsDir(target), a.id);
        const bytes = readFileSync(join(folder, name));
        assert.deepEqual(readFileSync(copy), bytes);
        writeFileSync(join(folder, name), 'modified after delivery');
        assert.deepEqual(readFileSync(copy), bytes);

        if (kind === 'bot-reply') {
          const report = JSON.parse(bytes.toString().replace(/^\uFEFF/, ''));
          assert.equal(report.correctedTotal, 136);
          assert.equal(report.overcharge, 7);
          assert.equal(report.badItem, 'B73');
        }
      }

      const final = readFileSync(join(sales, 'final.txt'), 'utf8');
      assert.match(final, /B73/);
      assert.match(final, /\b136\b/);
      assert.match(final, /\b7\b/);
      t.diagnostic(final);
    } finally {
      await host.dispose(1000);
    }
  },
);

test('handoffs copy selected inputs, refuse escapes and roll back incomplete batches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-batch-'));
  const root = join(dir, 'project'),
    sourceDir = join(dir, 'source'),
    destinationDir = join(dir, 'target');

  for (const d of [root, sourceDir, destinationDir]) mkdirSync(d);
  const sandbox = new LocalSandbox({root, isolation: 'none'});
  const incoming = [
    {name: 'data.txt', id: 'first.txt', size: 5, mediaType: 'text/plain'},
  ];

  writeFileSync(join(sourceDir, 'first.txt'), 'hello');
  writeFileSync(join(root, 'made.csv'), 'id,price\n1,55');
  symlinkSync(sourceDir, join(root, 'outside'), 'junction');
  const opts = {
    sandbox,
    sourceDir,
    destinationDir,
    images: testEnv(dir).images,
    incoming,
    signal: new AbortController().signal,
  };

  for (const ref of [
    '../source/first.txt',
    join(sourceDir, 'first.txt'),
    'outside/first.txt',
    'missing.txt',
    'attachment:other.txt',
    'made.csv',
  ]) {
    await assert.rejects(
      deliverFiles(['made.csv', ref], opts, () =>
        assert.fail('Unexpected dispatch'),
      ),
    );

    assert.deepEqual(readdirSync(destinationDir), []);
  }

  await assert.rejects(
    deliverFiles(['made.csv'], opts, () => {
      throw new Error('Queue unavailable');
    }),
    /Queue unavailable/,
  );

  assert.deepEqual(readdirSync(destinationDir), []);
  let sent: Attachment[] = [];
  await deliverFiles(['made.csv', 'attachment:data.txt'], opts, files => {
    sent = files;
  });

  assert.deepEqual(
    sent.map(a => a.name),
    ['made.csv', 'data.txt'],
  );

  assert.deepEqual(
    sent.map(a => readFileSync(join(destinationDir, a.id), 'utf8')),
    ['id,price\n1,55', 'hello'],
  );

  assert.ok(sent.every(a => !a.path && a.id !== 'first.txt'));
});
