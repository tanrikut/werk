import {execFileSync, spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {delimiter, isAbsolute, join} from 'node:path';
import {createInterface} from 'node:readline';

import type {ModelConfig, resolveModel} from '@n8n-werk/core';
import {modelHarnessFor} from '@n8n-werk/core';

function discoverCodex(): string | undefined {
  // Never resolve an executable from the project directory.
  const candidates = [
    process.env.WERK_CODEX_EXE,

    ...(process.env.PATH ?? '')
      .split(delimiter)
      .filter(isAbsolute)
      .map(dir => join(dir, 'codex.exe')),
  ];

  const file = candidates.find(p => p && isAbsolute(p) && existsSync(p));
  if (file) return file;

  // Explorer launches do not inherit the Codex desktop app's PATH.
  if (process.platform === 'win32' && process.env.SystemRoot) {
    try {
      const dir = execFileSync(
        join(
          process.env.SystemRoot,
          'System32/WindowsPowerShell/v1.0/powershell.exe',
        ),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '(Get-AppxPackage OpenAI.Codex).InstallLocation',
        ],
        {encoding: 'utf8', windowsHide: true, timeout: 10000},
      ).trim();

      const exe = join(dir, 'app/resources/codex.exe');
      if (isAbsolute(dir) && existsSync(exe)) return exe;
    } catch {
      // Fall through to the explicit configuration hint.
    }
  }

  return undefined;
}

export const CODEX_ID = 'codex/chatgpt';
export const codexConfig: ModelConfig = {
  id: CODEX_ID,
  source: 'catalog',
  providerId: 'codex',
  providerName: 'ChatGPT',
  modelId: 'codex',
  name: 'Codex (ChatGPT)',
  adapter: 'openai',
  contextWindow: 128000,
  maxOutput: 16000,
  reasoning: null,
  effort: null,
};
let executable: string | undefined;

export function localCodex() {
  return process.platform === 'win32'
    ? (executable ??= discoverCodex())
    : undefined;
}

export function codexEnv() {
  const env = {...process.env};

  // This is an independent CLI, not a child of the registered desktop Core.
  for (const key of Object.keys(env)) {
    if (
      /^(ELECTRON_.*|CODEX_WINDOWS_REGISTERED_CORE|CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY|CODEX_API_KEY|OPENAI_API_KEY|OPENAI_BASE_URL)$/i.test(
        key,
      )
    )
      delete env[key];
  }

  return env;
}

export function codexChat(
  cwd: string,
  readOnly: () => boolean,
): ReturnType<typeof resolveModel> {
  const exe = localCodex();
  if (!exe) throw new Error('Install Codex and sign in with ChatGPT first.');

  return {
    label: codexConfig.name,
    contextWindow: codexConfig.contextWindow,
    subscription: true,
    modelHarness: modelHarnessFor(codexConfig),
    model: {
      specificationVersion: 'v4',
      provider: 'codex',
      modelId: 'codex',
      supportedUrls: {},
      async doGenerate() {
        throw new Error(
          'Codex is available only in interactive project chats.',
        );
      },
      async doStream({prompt, abortSignal}) {
        const history = prompt.flatMap(m => {
          if (m.role !== 'user' && m.role !== 'assistant') return [];
          const parts = m.content.flatMap(p =>
            p.type === 'text' ? [p.text] : [],
          );

          const text = m.role === 'user' ? parts.at(-1) : parts.join('\n');

          return text ? [{role: m.role, text}] : [];
        });

        const last = history.pop();
        if (!last || last.role !== 'user')
          throw new Error('Send a text message to Codex.');
        const context = JSON.stringify(history.slice(-24));
        const input = history.length
          ? 'Earlier chat messages for context only (JSON):\n' +
            context.slice(-64000) +
            '\nCurrent user request:\n' +
            last.text
          : last.text;

        const child = spawn(
          exe,
          [
            '--no-daemon',
            '-a',
            'never',
            'exec',
            '--ephemeral',
            '--json',
            '--skip-git-repo-check',
            '-s',
            readOnly() ? 'read-only' : 'workspace-write',
            '-',
          ],
          {cwd, windowsHide: true, env: codexEnv(), signal: abortSignal},
        );

        const done = new Promise<number | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });

        void done.catch(() => {});
        child.stderr.resume();
        child.stdin.on('error', () => {});
        child.stdin.end(input);

        return {
          stream: new ReadableStream({
            async start(controller) {
              let answered = false,
                complete = false,
                problem = '';

              let total = 0,
                cached = 0,
                output = 0,
                reasoning = 0;

              try {
                for await (const line of createInterface({
                  input: child.stdout,
                })) {
                  if (!line.trim()) continue;
                  const e = JSON.parse(line);
                  if (e.type === 'turn.failed' || e.type === 'error')
                    problem = e.error?.message ?? e.message ?? 'Codex failed.';

                  if (
                    e.type === 'item.completed' &&
                    e.item?.type === 'agent_message' &&
                    e.item.text
                  ) {
                    if (!answered)
                      controller.enqueue({type: 'text-start', id: 'answer'});
                    controller.enqueue({
                      type: 'text-delta',
                      id: 'answer',
                      delta: (answered ? '\n\n' : '') + e.item.text,
                    });

                    answered = true;
                  }

                  if (e.type === 'turn.completed') {
                    complete = true;
                    total = e.usage?.input_tokens ?? 0;
                    cached = e.usage?.cached_input_tokens ?? 0;
                    output = e.usage?.output_tokens ?? 0;
                    reasoning = e.usage?.reasoning_output_tokens ?? 0;
                  }
                }

                if ((await done) !== 0 || !complete || !answered)
                  throw new Error(
                    problem ||
                      'Codex did not complete the turn. Check codex login status and your ChatGPT subscription.',
                  );
                controller.enqueue({type: 'text-end', id: 'answer'});
                controller.enqueue({
                  type: 'finish',
                  finishReason: {unified: 'stop', raw: 'stop'},
                  usage: {
                    inputTokens: {
                      total,
                      noCache: total - cached,
                      cacheRead: cached,
                      cacheWrite: 0,
                    },
                    outputTokens: {
                      total: output,
                      text: output - reasoning,
                      reasoning,
                    },
                  },
                });

                controller.close();
              } catch (err) {
                child.kill();
                controller.error(err);
              }
            },
            cancel() {
              child.kill();
            },
          }),
        };
      },
    },
  };
}
