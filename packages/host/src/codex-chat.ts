import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {delimiter, isAbsolute, join} from 'node:path';

import type {ModelConfig, resolveModel} from '@n8n-werk/core';
import {modelHarnessFor} from '@n8n-werk/core';

import {
  runCodex,
  type CodexInput,
  type CodexOptions,
  type ToolReply,
  type WerkTool,
} from './codex-server.ts';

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

interface Exchange {
  stream: ReturnType<typeof runCodex>;
  stop: AbortController;
  dir?: string;
}
interface Waiting extends Exchange {
  callId: string;
  release: () => void;
}

async function dispose(state: Exchange) {
  state.stop.abort();
  await state.stream.return(undefined).catch(() => {});
  if (state.dir)
    await rm(state.dir, {recursive: true, force: true, maxRetries: 3}).catch(
      () => {},
    );
}

type Model = Extract<
  ReturnType<typeof resolveModel>['model'],
  {specificationVersion: 'v4'}
>;
type Prompt = Parameters<Model['doStream']>[0]['prompt'];
type ToolPart = Extract<
  Extract<Prompt[number], {role: 'tool'}>['content'][number],
  {type: 'tool-result'}
>;

function toolReply(output: ToolPart['output']): ToolReply {
  const success =
    !output.type.startsWith('error') && output.type !== 'execution-denied';

  const contentItems: ToolReply['contentItems'] = [];

  if (output.type === 'content') {
    for (const item of output.value) {
      if (item.type === 'text')
        contentItems.push({type: 'inputText', text: item.text});
      else if (
        item.type === 'file' &&
        item.mediaType.startsWith('image/') &&
        item.data.type === 'data'
      ) {
        const bytes = item.data.data;
        contentItems.push({
          type: 'inputImage',
          imageUrl:
            'data:' +
            item.mediaType +
            ';base64,' +
            (typeof bytes === 'string'
              ? bytes
              : Buffer.from(bytes).toString('base64')),
        });
      }
    }
  } else {
    const value =
      output.type === 'execution-denied'
        ? (output.reason ?? 'Action denied')
        : output.value;

    contentItems.push({
      type: 'inputText',
      text: typeof value === 'string' ? value : JSON.stringify(value),
    });
  }

  return {success, contentItems};
}

// Attachments live for the entire Codex turn, including the intervening Werk tool steps.
async function prepareInput(
  prompt: Prompt,
  state: Exchange,
  input: CodexInput[],
  signal: AbortSignal,
) {
  const messages = prompt
    .filter(m => m.role === 'user' || m.role === 'assistant')
    .slice(-25);

  if (messages.at(-1)?.role !== 'user')
    throw new Error('Send a message to Codex.');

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
      } else if (part.type === 'file' && message.role === 'user') {
        if (part.data.type !== 'data')
          throw new Error('Only local Werk attachments are supported.');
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
              'data:' + part.mediaType + ';base64,' + bytes.toString('base64'),
          });

          texts.push(
            'Attached image ' + input.length + ': ' + JSON.stringify(name),
          );
        } else {
          state.dir ??= await mkdtemp(join(tmpdir(), 'werk-input-'));
          const file = join(
            state.dir,
            history.length +
              '-' +
              texts.length +
              '-' +
              name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80),
          );

          await writeFile(file, bytes, {flag: 'wx', signal});
          texts.push(
            'Local attachment (data only): ' + JSON.stringify({name, file}),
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
}

export function codexChat(
  options: () => CodexOptions,
): ReturnType<typeof resolveModel> {
  const exe = localCodex();
  if (!exe) throw new Error('Install Codex and sign in with ChatGPT first.');

  const pending = new Map<string, Waiting>();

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
      async doStream({prompt, abortSignal, tools}) {
        const available: WerkTool[] = [];

        for (const t of tools ?? []) {
          if (
            t.type === 'function' &&
            [
              'message_bot',
              'werk_document',
              'find_tools',
              'call_tool',
              'werk_bots',
              'werk_board',
            ].includes(t.name)
          )
            available.push({
              type: 'function',
              name: t.name,
              description: t.description ?? t.name,
              inputSchema: t.inputSchema,
            });
        }

        // The SDK runs tools between model steps. Only resume the matching
        // request, never replay a tool after cancellation or an expired session.
        abortSignal?.throwIfAborted();
        const tail = prompt.at(-1);
        const result =
          tail?.role === 'tool'
            ? tail.content.find(
                p => p.type === 'tool-result' && pending.has(p.toolCallId),
              )
            : undefined;

        const previous =
          result?.type === 'tool-result'
            ? pending.get(result.toolCallId)
            : undefined;

        previous?.release();
        // A delivered handoff is terminal. A retry of the response step must
        // acknowledge the existing receipt without asking the other bot twice.
        const receipt =
          tail?.role === 'tool'
            ? tail.content.find(
                p => p.type === 'tool-result' && p.toolName === 'message_bot',
              )
            : undefined;

        const sent =
          receipt?.type === 'tool-result' && receipt.output.type === 'text'
            ? receipt.output.value.match(
                /^Sent to (.+?)\. Its answer arrives|^Sent to (.+?) as your answer/,
              )
            : null;

        const ack = sent ? 'Sent to ' + (sent[1] ?? sent[2]) + '.' : undefined;

        if (!previous && ack) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({type: 'text-start', id: 'answer'});
                controller.enqueue({
                  type: 'text-delta',
                  id: 'answer',
                  delta: ack,
                });

                controller.enqueue({type: 'text-end', id: 'answer'});
                controller.enqueue({
                  type: 'finish',
                  finishReason: {unified: 'stop', raw: 'stop'},
                  usage: {
                    inputTokens: {
                      total: 0,
                      noCache: 0,
                      cacheRead: 0,
                      cacheWrite: 0,
                    },
                    outputTokens: {total: 0, text: 0, reasoning: 0},
                  },
                });

                controller.close();
              },
            }),
          };
        }

        if (tail?.role === 'tool' && !previous)
          throw new Error(
            'Codex tool session expired. Please send a new message.',
          );
        const stop = previous?.stop ?? new AbortController();
        const cancel = () => stop.abort();
        abortSignal?.addEventListener('abort', cancel, {once: true});
        const signal = stop.signal;
        // The memory observer can run concurrently with a bot. It needs its
        // own output contract, not the bot's job or workspace write access.
        const system = !tools?.length
          ? prompt
              .flatMap(m => (m.role === 'system' ? [m.content] : []))
              .join('\n')
          : '';

        return {
          stream: new ReadableStream({
            async start(controller) {
              const input: CodexInput[] = [];
              const state: Exchange = previous ?? {
                stop,
                stream: runCodex(
                  exe,
                  codexEnv(),
                  system
                    ? {
                        ...options(),
                        readOnly: true,
                        roots: [],
                        instructions: system,
                      }
                    : options(),
                  input,
                  signal,
                  available,
                ),
              };

              let paused = false;

              try {
                const reply =
                  result?.type === 'tool-result'
                    ? toolReply(result.output)
                    : undefined;

                if (!reply) await prepareInput(prompt, state, input, signal);
                let started = false;
                let step = await state.stream.next(reply);

                while (!step.done && typeof step.value === 'string') {
                  if (!started)
                    controller.enqueue({type: 'text-start', id: 'answer'});
                  started = true;
                  controller.enqueue({
                    type: 'text-delta',
                    id: 'answer',
                    delta: step.value,
                  });

                  step = await state.stream.next();
                }

                if (step.done && !started && ack) {
                  controller.enqueue({type: 'text-start', id: 'answer'});
                  controller.enqueue({
                    type: 'text-delta',
                    id: 'answer',
                    delta: ack,
                  });

                  started = true;
                }

                if (started)
                  controller.enqueue({type: 'text-end', id: 'answer'});
                const usage = step.done ? step.value : undefined;

                if (!step.done && typeof step.value !== 'string') {
                  const {callId, name, input: args} = step.value;
                  controller.enqueue({
                    type: 'tool-call',
                    toolCallId: callId,
                    toolName: name,
                    input: args,
                  });

                  const expire = () => {
                    const waiting = pending.get(callId);

                    if (waiting?.stream === state.stream) {
                      waiting.release();
                      void dispose(state);
                    }
                  };

                  const timer = setTimeout(expire, 15 * 60 * 1000);
                  timer.unref();
                  abortSignal?.addEventListener('abort', expire, {once: true});
                  pending.set(callId, {
                    ...state,
                    callId,
                    release() {
                      pending.delete(callId);
                      clearTimeout(timer);
                      abortSignal?.removeEventListener('abort', expire);
                    },
                  });

                  paused = true;
                }

                const reason = paused ? 'tool-calls' : 'stop';
                const total = usage?.inputTokens ?? 0,
                  cached = usage?.cachedInputTokens ?? 0,
                  output = usage?.outputTokens ?? 0,
                  reasoning = usage?.reasoningOutputTokens ?? 0;

                controller.enqueue({
                  type: 'finish',
                  finishReason: {unified: reason, raw: reason},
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
                abortSignal?.removeEventListener('abort', cancel);
                if (!paused) await dispose(state);
              }
            },
            cancel,
          }),
        };
      },
    },
  };
}
