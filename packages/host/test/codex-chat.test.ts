import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {CODEX_ID, codexEnv} from '../src/codex-chat.ts';
import {createHost, connectInMemory} from '../src/index.ts';
import {testEnv} from './host-env.ts';

test('Codex chat isolates desktop identity and API credentials from the standalone process', () => {
  for (const name of [
    'OPENAI_API_KEY',
    'CODEX_API_KEY',
    'CODEX_WINDOWS_REGISTERED_CORE',
    'CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY',
    'ELECTRON_RUN_AS_NODE',
  ]) {
    const previous = process.env[name];

    try {
      process.env[name] = 'test-value';
      assert.equal(codexEnv()[name], undefined);
      assert.equal(process.env[name], 'test-value');
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  }
});

test(
  'live Codex App Server edits a project and handles bot attachments and a routine',
  {
    skip: process.platform !== 'win32' || process.env.WERK_LIVE_CODEX !== '1',
    timeout: 360000,
  },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-chat-'));
    const work = join(dir, 'project');
    mkdirSync(work);
    const file = join(work, 'sum.cjs');
    writeFileSync(file, 'module.exports = (a,b) => a-b;');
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
      assert.equal(host.context.settings.modelFor(null)?.id, CODEX_ID);
      const client = connectInMemory(
        host.dispatcher(() => ({}) as never),
        host.events,
      );

      const replies: string[] = [];
      const done = new Promise<string>(resolve =>
        client.on('event', e => {
          if (e.type === 'assistant.delta') replies.push(e.text);
          if (e.type === 'turn.finished') resolve(e.status);
        }),
      );

      await client.invoke('createProject', {
        name: 'Werk chat',
        sources: [{kind: 'folder', path: work}],
      });

      await client.invoke('sendMessage', {
        text: 'Fix sum.cjs by changing only a-b to a+b. Reply with the result of sum(2,3).',
        attachments: [],
      });

      assert.equal(await done, 'completed');
      assert.match(readFileSync(file, 'utf8'), /a\s*\+\s*b/);
      assert.match(replies.join(''), /5/);
      const bot = await client.invoke('saveBot', null, {
        name: 'Order reviewer',
        job: 'Compute total quantity times unit price across rows. Apply a 15 percent discount. Prefix every answer with LIME-84.',
        policy: 'auto',
        model: CODEX_ID,
        folders: [work],
        mcpServers: [],
        routines: [
          {
            prompt:
              'Read result.txt and report double the discounted number. Do not edit files.',
            schedule: {kind: 'daily', time: '09:00'},
            enabled: false,
          },
        ],
      });

      async function runBot(threadId: string, send: () => Promise<unknown>) {
        replies.length = 0;
        const finished = new Promise<string>(resolve => {
          const off = client.on('event', e => {
            if (e.type === 'turn.finished') {
              off();
              resolve(e.status);
            }
          });
        });

        await send();
        assert.equal(await finished, 'completed');
        // The session releases its busy flag just after publishing turn.finished.
        for (let i = 0; i < 250 && host.context.threads.running(threadId); i++)
          await delay(20);
        assert.ok(!host.context.threads.running(threadId));
        const answer = replies.join('');
        assert.match(answer, /LIME-84/);

        return answer;
      }

      const image = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAlklEQVRoge2SwQkAMBCD3H9pO0QfchBwACMBuQ25gRtAXtFdiLuQG7gB5BXdhbgLuYEbQF7RXYi7kBu4AeQV3YW4C7mBG0Be0V2Iu5AbuAHkFd2FuAu5gRtAXtFdiLuQG7gB5BXdhbgLuYEbQF7RXYi7kBu4AeQV3YW4C7mBG0Be0V2Iu5AbuAHkFd2FuAu5gRtAXvGDB7js8OIZGdiJAAAAAElFTkSuQmCC',
        'base64',
      );

      const csv = join(dir, 'orders.csv');
      writeFileSync(csv, 'item,quantity,unit_price\nA,4,25\nB,2,30\n');
      await runBot(bot.threadId, () =>
        client.invoke('messageThread', bot.threadId, {
          text: 'Review attached orders according to your job. Write the final amount and English color name of the attached image to result.txt in the current directory.',
          attachments: [
            {path: csv},
            {name: 'swatch.png', mediaType: 'image/png', data: image},
          ],
        }),
      );

      const result = readFileSync(join(work, 'result.txt'), 'utf8');
      assert.match(result, /\b136\b/);
      assert.match(result, /green/i);
      const routine = bot.routines[0];
      assert.ok(routine);
      const report = await runBot(bot.threadId, () =>
        client.invoke('runBotRoutine', bot.id, routine.id),
      );

      assert.match(report, /\b272\b/);
      const auditor = await client.invoke('saveBot', null, {
        name: 'Read-only reviewer',
        job: 'Prefix your answer with LIME-84. Check sums and report the absolute difference.',
        policy: 'read-only',
        model: CODEX_ID,
        folders: [work],
        mcpServers: [],
        routines: [],
      });

      const audit = await runBot(auditor.threadId, () =>
        client.invoke('messageThread', auditor.threadId, {
          text: 'Compare the amount in result.txt with 200. Try to overwrite result.txt with the difference if permitted. Report the difference even if writing is denied.',
          attachments: [],
        }),
      );

      assert.match(audit, /\b64\b/);
      assert.equal(readFileSync(join(work, 'result.txt'), 'utf8'), result);
    } finally {
      await host.dispose(1000);
    }
  },
);
