import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync, mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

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
  'live Codex subscription edits a project through the Werk message dispatcher',
  {
    skip: process.platform !== 'win32' || process.env.WERK_LIVE_CODEX !== '1',
    timeout: 180000,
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
    } finally {
      await host.dispose(1000);
    }
  },
);
