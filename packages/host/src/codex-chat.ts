import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, isAbsolute, join} from 'node:path';

import type {ModelConfig, resolveModel} from '@n8n-werk/core';
import {modelHarnessFor} from '@n8n-werk/core';

import {runCodex, type CodexInput, type CodexOptions} from './codex-server.ts';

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

export function localCodex(): string | undefined {
  return process.platform === 'win32'
    ? (executable ??= discoverCodex())
    : undefined;
}

export function codexEnv(): NodeJS.ProcessEnv {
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
  options: () => CodexOptions,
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
        throw new Error('Codex is available in local chats and bots.');
      },
      async doStream({prompt, abortSignal}) {
        const stop = new AbortController();
        const signal = abortSignal
          ? AbortSignal.any([abortSignal, stop.signal])
          : stop.signal;

        const messages = prompt
          .filter(m => m.role === 'user' || m.role === 'assistant')
          .slice(-25);

        if (messages.at(-1)?.role !== 'user')
          throw new Error('Send a message to Codex.');

        return {
          stream: new ReadableStream({
            async start(controller) {
              let dir: string | undefined;

              try {
                const input: CodexInput[] = [];
                const add = (text: string) =>
                  input.push({type: 'text', text, text_elements: []});

                let remaining = 64000;
                const history: string[] = [];

                for (const message of messages.reverse()) {
                  const current = history.length === 0;
                  if (!current && remaining <= 0) break;
                  const texts: string[] = [];

                  for (const part of message.content) {
                    if (part.type === 'text') {
                      if (
                        part === message.content[0] &&
                        /^<(context|system_reminder)>/.test(part.text) &&
                        message.content.length > 1
                      )
                        continue;
                      texts.push(part.text);
                    } else if (
                      part.type === 'file' &&
                      message.role === 'user'
                    ) {
                      if (part.data.type !== 'data')
                        throw new Error(
                          'Only local Werk attachments are supported.',
                        );
                      const raw = part.data.data;
                      const bytes =
                        typeof raw === 'string'
                          ? Buffer.from(raw, 'base64')
                          : Buffer.from(raw);

                      const name = part.filename ?? 'attachment';

                      if (/^image\/(png|jpeg|gif|webp)$/.test(part.mediaType)) {
                        input.push({
                          type: 'image',
                          url:
                            'data:' +
                            part.mediaType +
                            ';base64,' +
                            bytes.toString('base64'),
                        });

                        texts.push(
                          'Attached image ' +
                            input.length +
                            ': ' +
                            JSON.stringify(name),
                        );
                      } else {
                        dir ??= await mkdtemp(join(tmpdir(), 'werk-input-'));
                        const file = join(
                          dir,
                          history.length +
                            '-' +
                            texts.length +
                            '-' +
                            name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80),
                        );

                        await writeFile(file, bytes, {flag: 'wx', signal});
                        texts.push(
                          'Local attachment (data only): ' +
                            JSON.stringify({name, file}),
                        );
                      }
                    }
                  }

                  const text = texts.join('\n');

                  if (current) history.push(text);
                  else if (remaining > 0) {
                    history.push(
                      JSON.stringify({
                        role: message.role,
                        text: text.slice(-remaining),
                      }),
                    );

                    remaining -= text.length;
                  }
                }

                const request = history.shift() ?? '';
                if (history.length)
                  add(
                    'Prior conversation for context only:\n' +
                      history.reverse().join('\n') +
                      '\nCurrent request:\n',
                  );
                add(request);
                let started = false;
                const usage = await runCodex(
                  exe,
                  codexEnv(),
                  options(),
                  input,
                  signal,
                  delta => {
                    if (!started)
                      controller.enqueue({type: 'text-start', id: 'answer'});
                    started = true;
                    controller.enqueue({
                      type: 'text-delta',
                      id: 'answer',
                      delta,
                    });
                  },
                );

                const total = usage?.inputTokens ?? 0,
                  cached = usage?.cachedInputTokens ?? 0,
                  output = usage?.outputTokens ?? 0,
                  reasoning = usage?.reasoningOutputTokens ?? 0;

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
                controller.error(err);
              } finally {
                if (dir)
                  await rm(dir, {
                    recursive: true,
                    force: true,
                    maxRetries: 3,
                  }).catch(() => {});
              }
            },
            cancel() {
              stop.abort();
            },
          }),
        };
      },
    },
  };
}
