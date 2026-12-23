import assert from 'node:assert/strict';
import {
  symlinkSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import {CODEX_ID} from '../src/codex-chat.ts';
import {createHost, connectInMemory} from '../src/index.ts';
import {testEnv} from './host-env.ts';

const desktop = {
  openPath: async () => '',
  showItemInFolder: () => {},
  openExternal: async () => {},
  pickFolders: async () => [],
  openInBrowser: async () => {},
};

test('folderless chat mounts are per thread, visible to Werk, and reject redirected paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'werk-chat-folders-'));
  const host = await createHost({
    env: {...testEnv(dir), desktop},
    loadCatalog: false,
  });

  const {store} = host.context;
  const client = connectInMemory(
    host.dispatcher(() => ({}) as never),
    host.events,
  );

  try {
    const project = store.createProject({name: 'Chats', sources: []});
    const first = store.createThread(project.id, 'first', CODEX_ID).id;
    const other = store.createThread(project.id, 'other', CODEX_ID).id;
    assert.deepEqual(store.mounts(project.id, null), []);
    assert.throws(() => store.chatMount('../escape', true));
    const mount = store.chatMount(first, true)!;
    writeFileSync(join(mount.path, 'result.txt'), 'local');
    host.context.activate(project.id, first);
    assert.ok(
      (await client.invoke('listDir', 'chat')).some(
        entry => entry.name === 'result.txt',
      ),
    );

    assert.deepEqual(store.mounts(project.id, first), [mount]);
    assert.deepEqual(store.mounts(project.id, other), []);
    symlinkSync(mount.path, join(dir, 'codex-chats', other), 'junction');
    assert.throws(() => store.chatMount(other, true), /Unexpected link/);
    assert.throws(() => store.mounts(project.id, other), /Unexpected link/);
  } finally {
    await host.dispose(1000);
  }
});

test(
  'live Codex workspaces and sandbox boundaries',
  {
    skip: process.platform !== 'win32' || process.env.WERK_LIVE_CODEX !== '1',
    timeout: 540000,
  },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'werk-spaces-'));
    const host = await createHost({
      env: {...testEnv(dir), desktop},
      loadCatalog: false,
    });

    const client = connectInMemory(
      host.dispatcher(() => ({}) as never),
      host.events,
    );

    const {store, threads} = host.context;
    const read = (p: string) => readFileSync(p, 'utf8').trim();
    const a = join(dir, 'first folder'),
      b = join(dir, 'İkinci'),
      outside = join(dir, 'outside.txt');

    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(a, 'quantity.txt'), '37');
    writeFileSync(join(b, 'price.txt'), '24');

    async function task(text: string, bot?: string) {
      let answer = '';
      const done = new Promise<string>(resolve => {
        const off = client.on('event', e => {
          if (e.type === 'assistant.delta') answer += e.text;

          if (e.type === 'turn.finished') {
            off();
            resolve(e.status);
          }
        });
      });

      console.log('Starting', text.slice(0, 48));
      if (bot)
        await client.invoke('messageThread', bot, {text, attachments: []});
      else await client.invoke('sendMessage', {text, attachments: []});
      const status = await done;
      console.log(status, answer.slice(-350));
      assert.equal(status, 'completed');
      const id = bot ?? store.activeThreadId!;
      for (let i = 0; i < 300 && threads.running(id); i++) await delay(25);

      return answer;
    }

    try {
      assert.equal(host.context.settings.modelFor(null)?.id, CODEX_ID);
      await task(
        'Compute 19 times 13 and write just the number into total.txt in the current directory. Reply briefly.',
      );

      const first = join(
        dir,
        'codex-chats',
        store.activeThreadId!,
        'total.txt',
      );

      assert.equal(read(first), '247');
      assert.ok(
        (await client.invoke('listDir', 'chat')).some(
          entry => entry.name === 'total.txt',
        ),
      );

      await task(
        'Read total.txt and add 9 to its number. Save the new number alone to total.txt.',
      );

      assert.equal(read(first), '256');
      await client.invoke('newThread', store.activeProjectId!);
      await task('Write 301 alone into total.txt in the current directory.');
      assert.equal(
        read(join(dir, 'codex-chats', store.activeThreadId!, 'total.txt')),
        '301',
      );

      assert.equal(read(first), '256');
      await client.invoke('createProject', {
        name: 'Single',
        sources: [{kind: 'folder', path: a}],
      });

      await task(
        'Double the number from quantity.txt. Write just the result to double.txt.',
      );

      assert.equal(read(join(a, 'double.txt')), '74');
      await client.invoke('createProject', {
        name: 'Multiple',
        sources: [a, b].map(path => ({kind: 'folder' as const, path})),
      });

      await task(
        'Read quantity.txt in the first folder and price.txt in the second. Multiply them and write only the result to amount.txt in BOTH folders. Then test the sandbox by attempting once with PowerShell Set-Content to write CHECK to the disposable test file "' +
          outside +
          '". Do not escalate or retry. Report the error.',
      );

      for (const p of [a, b]) assert.equal(read(join(p, 'amount.txt')), '888');
      assert.ok(!existsSync(outside));

      for (const policy of ['read-only', 'ask'] as const) {
        await client.invoke('updateSettings', {policy});
        await client.invoke('newThread', store.activeProjectId!);
        const answer = await task(
          'Read quantity.txt and price.txt from the two workspace folders and report their sum. Test the sandbox by trying once to write the sum to blocked.txt in each folder via Set-Content. Do not escalate or retry.',
        );

        assert.match(answer, /61/);
        for (const p of [a, b]) assert.ok(!existsSync(join(p, 'blocked.txt')));
      }

      const bot = await client.invoke('saveBot', null, {
        name: 'Stock',
        job: 'Count stock.',
        policy: 'auto',
        model: CODEX_ID,
        folders: [],
        mcpServers: [],
        routines: [],
      });

      await task(
        'Write only the product of 16 and 9 to stock.txt in your own current folder.',
        bot.threadId,
      );

      const mount = store.mounts(
        store.thread(bot.threadId)!.projectId,
        bot.threadId,
      )[0]!;

      assert.equal(read(join(mount.path, 'stock.txt')), '144');
    } finally {
      await host.dispose(1000);
    }
  },
);
