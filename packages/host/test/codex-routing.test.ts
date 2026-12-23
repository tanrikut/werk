import assert from 'node:assert/strict';
import {test} from 'node:test';

import {codexInstructions, type WerkTool} from '../src/codex-server.ts';

const options = {
  cwd: process.cwd(),
  roots: [],
  instructions: 'Workspace instructions',
  readOnly: false,
};

const tool = (name: string): WerkTool => ({
  type: 'function',
  name,
  description: name,
  inputSchema: {},
});

const catalog = [tool('find_tools'), tool('call_tool')];

test('Codex uses its shell for local Git and preserves the Werk commit index', () => {
  const text = codexInstructions(options, catalog);
  assert.ok(text.startsWith(options.instructions));
  assert.match(text, /native Codex shell for local Git/);
  assert.match(text, /find_tools.*call_tool.*Never use either for local Git/);
  assert.match(text, /git diff --cached/);
  assert.match(text, /Do not stage or unstage.*paths to git commit.*-a/);
  assert.doesNotMatch(text, /message_bot/);
});

test('read-only sessions receive no Git write instructions', () => {
  const text = codexInstructions({...options, readOnly: true}, catalog);
  assert.match(text, /Only inspect Git state/);
  assert.doesNotMatch(text, /git commit|stage only/);
});

test('bot handoffs and tool-free output contracts remain independent of discovery', () => {
  const text = codexInstructions(options, [tool('message_bot')]);
  assert.match(text, /message_bot.*answering=true/);
  assert.doesNotMatch(text, /find_tools|call_tool/);
  assert.equal(codexInstructions(options, []), options.instructions);
});
