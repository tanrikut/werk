import type {Attachment} from '@n8n-werk/protocol';
import type {
  FilePart,
  ImagePart,
  ModelMessage,
  TextPart,
  ToolResultPart,
  UserContent,
} from 'ai';

import {DEFAULT_MODEL_INPUTS, OUTPUT, PART, ROLE} from '../shared/constants.ts';
import {formatBytes, looksBinary} from '../shared/file-kind.ts';

/** Reads an attachment's stored bytes. Each host keeps them its own way, outside the saved history. */
export type AttachmentReader = (id: string) => Promise<Uint8Array>;

/** What the model accepts beyond text. */
export interface ModelInputs {
  image: boolean;
  pdf: boolean;
  /** Local adapters that can stage arbitrary files for their sandbox. */
  localFiles?: boolean;
}

/** Text files up to this size are pasted into the message; larger ones are only named. */
const MAX_INLINE_TEXT = 100_000;
/** Stands in for an attachment's bytes in history, so saved threads stay small. Never valid base64. */
const REF_PREFIX = 'rokura-attachment:';
/** An attachment's reference, as history keeps it in place of its bytes. */
const attachmentRef = (id: string): string => `${REF_PREFIX}${id}`;

/** About what a provider charges for one downscaled image, in characters of text (≈1.6k tokens). */
export const IMAGE_CHARS = 6_400;

/** The most images and PDFs one request sends, unless the user's settings say otherwise. */
export const DEFAULT_MAX_IMAGES = 50;

/**
 * Share of the limit still sent once the conversation goes over it. The oldest are left out in batches, so the prefix
 * of the conversation (and the provider's prompt cache) changes once per batch rather than on every step.
 */
const KEEP_SHARE = 0.7;

/** Longest tool input quoted in the note that stands in for an image left out. */
const MAX_INPUT_QUOTE = 200;

const IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

/** The user's message as the model sees it. Images and PDFs are stored as references, resolved per request. */
export async function userContent(
  text: string,
  attachments: readonly Attachment[],
  read: AttachmentReader,
  inputs: ModelInputs,
): Promise<UserContent> {
  if (attachments.length === 0) return text;
  const parts: UserContent = [];
  if (text.trim()) parts.push({type: PART.text, text});

  for (const a of attachments) {
    const ref = attachmentRef(a.id);
    const readable = IMAGE_TYPES.has(a.mediaType)
      ? inputs.image
      : a.mediaType === 'application/pdf' && inputs.pdf;

    if (readable || inputs.localFiles) {
      parts.push({
        type: PART.file,
        data: ref,
        mediaType: a.mediaType,
        filename: a.name,
      });
    } else {
      parts.push({type: PART.text, text: await describe(a, read)});
    }
  }

  return parts;
}

type ToolOutput = ToolResultPart['output'];
type ContentItem = Extract<ToolOutput, {type: 'content'}>['value'][number];

/**
 * A tool's result with images, as history keeps it: the text, then a reference per stored image, resolved per request
 * like an attachment's.
 */
export function toolImageOutput(
  text: string,
  images: readonly {id: string; mediaType: string}[],
): ToolOutput {
  return {
    type: OUTPUT.content,
    value: [
      {type: PART.text, text},
      ...images.map((image): ContentItem => ({
        type: PART.file,
        mediaType: image.mediaType,
        data: {type: 'data', data: attachmentRef(image.id)},
      })),
    ],
  };
}

/**
 * The messages with attachment references replaced by their bytes. Unchanged messages are reused. Images in tool
 * results reach a model that doesn't take images as a note instead, e.g. after the thread switched models.
 */
async function resolveAttachments(
  messages: readonly ModelMessage[],
  read: AttachmentReader,
  inputs: ModelInputs = DEFAULT_MODEL_INPUTS,
): Promise<ModelMessage[]> {
  return Promise.all(
    messages.map(async m => {
      if (m.role === ROLE.tool) {
        if (!m.content.some(hasToolRef)) return m;
        const content = await Promise.all(
          m.content.map(async p =>
            p.type === PART.toolResult && hasToolRef(p)
              ? {...p, output: await resolveToolOutput(p.output, read, inputs)}
              : p,
          ),
        );

        return {...m, content};
      }

      if (
        m.role !== ROLE.user ||
        typeof m.content === 'string' ||
        !m.content.some(isRef)
      )
        return m;
      const content = await Promise.all(
        m.content.map(async (p): Promise<TextPart | ImagePart | FilePart> => {
          const id = refId(p);
          if (!id) return p;
          let bytes: Uint8Array;

          try {
            bytes = await read(id);
          } catch {
            return {
              type: PART.text,
              text: '[An attached file is no longer available.]',
            };
          }

          return {...(p as FilePart), data: bytes};
        }),
      );

      return {...m, content};
    }),
  );
}

/**
 * How many of `count` images, oldest first, are left out to stay within `max`: none at or under it, then whole batches
 * of what lies between the limit and `KEEP_SHARE` of it, so the count left out stays the same for a while as images come
 * in.
 */
export function imagesToDrop(count: number, max: number): number {
  if (count <= max) return 0;
  const batch = Math.max(1, max - Math.floor(max * KEEP_SHARE));

  return Math.min(count, Math.ceil((count - max) / batch) * batch);
}

/** What one request may carry: how many images and PDFs, and how many bytes of them as stored. */
export interface ImageLimits {
  images: number;
  bytes: number;
}

/**
 * Bytes of images one request carries unless the model's harness or a provider's refusal says less: under OpenRouter's
 * 30 MB of images and Anthropic's 32 MB request (images in base64), with room for the text. Stored images are made to
 * weigh about 400 KB at most, so the default 50 fit.
 */
export const DEFAULT_IMAGE_BYTES = 20 * 1024 * 1024;

/** A request's messages once its images were fitted: what it carries, and how many images were left out. */
export interface FittedImages {
  messages: ModelMessage[];
  sent: {images: number; bytes: number};
  leftOut: number;
}

/** An attachment reference in the messages, in order; `current` when it came after the model's last reply. */
interface Ref {
  id: string;
  current: boolean;
}

/**
 * The messages fitted to `limits`, with attachment references replaced by their bytes. The oldest images go first, in
 * batches (see `imagesToDrop`) so the prefix of the conversation, and the provider's prompt cache, changes once per batch
 * rather than on every step. Each is swapped for a note: one from an earlier step names the call that made it, so the
 * agent can make it again; one from the current step (more than fit in one request on their own) asks for fewer at a
 * time. Images left out by count are never read.
 */
export async function fitImages(
  messages: readonly ModelMessage[],
  read: AttachmentReader,
  limits: ImageLimits,
  inputs: ModelInputs = DEFAULT_MODEL_INPUTS,
): Promise<FittedImages> {
  const refs = listRefs(messages);
  const byCount = imagesToDrop(refs.length, Math.max(0, limits.images));
  const bytes = new Map<string, Uint8Array>();
  const sizes = await Promise.all(
    refs.slice(byCount).map(async ({id}) => {
      const b = await read(id).catch(() => undefined);
      if (b) bytes.set(id, b);

      return b?.length ?? 0;
    }),
  );

  const byBytes = bytesToDrop(sizes, limits.bytes);
  const kept = sizes.slice(byBytes);
  const drop = byCount + byBytes;
  const swapped = drop > 0 ? leaveOut(messages, refs, drop) : [...messages];
  const resolved = await resolveAttachments(
    swapped,
    id => {
      const b = bytes.get(id);

      return b ? Promise.resolve(b) : read(id);
    },
    inputs,
  );

  return {
    messages: resolved,
    sent: inputs.image
      ? {images: kept.length, bytes: kept.reduce((a, b) => a + b, 0)}
      : {images: 0, bytes: 0},
    leftOut: drop,
  };
}

/**
 * How many of the images, oldest first, are left out to bring their bytes within `max`: none at or under it, then
 * enough to free a whole number of batches of what lies between the limit and `KEEP_SHARE` of it, so the images left
 * out stay the same for a while as new ones come in.
 */
function bytesToDrop(sizes: readonly number[], max: number): number {
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= max) return 0;
  const batch = Math.max(1, max - Math.floor(max * KEEP_SHARE));
  const target = Math.ceil((total - max) / batch) * batch;
  let freed = 0;
  let n = 0;

  while (n < sizes.length && freed < target) freed += sizes[n++] ?? 0;

  return n;
}

/** The attachment references in the messages, in the order `leaveOut` walks them. */
function listRefs(messages: readonly ModelMessage[]): Ref[] {
  const last = messages.findLastIndex(m => m.role === ROLE.assistant);
  const refs: Ref[] = [];

  messages.forEach((m, i) => {
    const current = i > last;

    if (m.role === ROLE.tool) {
      for (const p of m.content)
        if (p.type === PART.toolResult && p.output.type === OUTPUT.content)
          for (const item of p.output.value) {
            const id = contentRefId(item);
            if (id !== undefined) refs.push({id, current});
          }
    } else if (m.role === ROLE.user && typeof m.content !== 'string') {
      for (const p of m.content) {
        const id = refId(p);
        if (id !== undefined) refs.push({id, current});
      }
    }
  });

  return refs;
}

/** The messages with their first `drop` attachment references swapped for a note saying why each was left out. */
function leaveOut(
  messages: readonly ModelMessage[],
  refs: readonly Ref[],
  drop: number,
): ModelMessage[] {
  const calls = toolCalls(messages);
  let k = 0;
  const next = () => refs[k++];

  return messages.map(m => {
    if (k >= drop) return m;

    if (m.role === ROLE.tool) {
      const content = m.content.map(p => {
        if (k >= drop || p.type !== PART.toolResult) return p;
        if (p.output.type !== OUTPUT.content) return p;
        const value = p.output.value.map((item): ContentItem => {
          if (k >= drop || contentRefId(item) === undefined) return item;
          const call = calls.get(p.toolCallId);

          return {
            type: PART.text,
            text: next()?.current ? tooManyNote(call) : leftOutNote(call),
          };
        });

        return {...p, output: {...p.output, value}};
      });

      return {...m, content};
    }

    if (m.role !== ROLE.user || typeof m.content === 'string') return m;
    const content = m.content.map((p): TextPart | ImagePart | FilePart => {
      if (k >= drop || !isRef(p)) return p;
      const file = p as FilePart;
      const what = `${IMAGE_TYPES.has(file.mediaType) ? 'An image' : 'A file'} the user attached${file.filename ? ` (${file.filename})` : ''}`;

      return {
        type: PART.text,
        text: next()?.current
          ? `[${what} is left out: the attachments were more than the model takes in one request.]`
          : `[${what} is left out to save room.]`,
      };
    });

    return {...m, content};
  });
}

/** The tool calls in the messages by id: the tool's name and what it was called with. */
function toolCalls(
  messages: readonly ModelMessage[],
): Map<string, {toolName: string; input: unknown}> {
  const calls = new Map<string, {toolName: string; input: unknown}>();

  for (const m of messages)
    if (m.role === ROLE.assistant && typeof m.content !== 'string')
      for (const p of m.content)
        if (p.type === PART.toolCall)
          calls.set(p.toolCallId, {toolName: p.toolName, input: p.input});

  return calls;
}

/** The note in place of a tool's image left out, naming the call that made it. */
function leftOutNote(
  call: {toolName: string; input: unknown} | undefined,
): string {
  if (!call) return '[An image this tool returned is left out to save room.]';

  return `[An image is left out to save room: it came from ${call.toolName} ${quote(call.input)}. Call it again if you need to see it.]`;
}

/** The note in place of an image the current step asked for that didn't fit in the request. */
function tooManyNote(
  call: {toolName: string; input: unknown} | undefined,
): string {
  const from = call ? ` from ${call.toolName} ${quote(call.input)}` : '';

  return `[An image${from} is left out: the images asked for at once were more than the model takes in one request. Ask for fewer at a time.]`;
}

function quote(input: unknown): string {
  const json = JSON.stringify(input ?? {}) ?? '{}';

  return json.length > MAX_INPUT_QUOTE
    ? `${json.slice(0, MAX_INPUT_QUOTE)}…`
    : json;
}

/** How many attachment references the messages hold, for sizing the context. */
export function countAttachmentRefs(messages: readonly ModelMessage[]): number {
  let n = 0;

  for (const m of messages) {
    if (m.role === ROLE.user && typeof m.content !== 'string')
      n += m.content.filter(isRef).length;

    if (m.role === ROLE.tool)
      for (const p of m.content)
        if (p.type === PART.toolResult && p.output.type === OUTPUT.content)
          n += p.output.value.filter(
            item => contentRefId(item) !== undefined,
          ).length;
  }

  return n;
}

async function resolveToolOutput(
  output: ToolOutput,
  read: AttachmentReader,
  inputs: ModelInputs,
): Promise<ToolOutput> {
  if (output.type !== OUTPUT.content) return output;
  const value = await Promise.all(
    output.value.map(async (item): Promise<ContentItem> => {
      const id = contentRefId(item);
      if (id === undefined || item.type !== PART.file) return item;

      if (!inputs.image)
        return {
          type: PART.text,
          text: "[An image this tool returned is left out: this model doesn't take images.]",
        };

      try {
        return {...item, data: {type: 'data', data: await read(id)}};
      } catch {
        return {
          type: PART.text,
          text: '[An image this tool returned is no longer available.]',
        };
      }
    }),
  );

  return {...output, value};
}

function hasToolRef(p: {type: string; output?: ToolOutput}): boolean {
  return (
    p.type === PART.toolResult &&
    p.output?.type === OUTPUT.content &&
    p.output.value.some(item => contentRefId(item) !== undefined)
  );
}

function contentRefId(item: ContentItem): string | undefined {
  if (item.type !== PART.file) return undefined;
  const data = item.data as {type?: string; data?: unknown};

  return data.type === 'data' &&
    typeof data.data === 'string' &&
    data.data.startsWith(REF_PREFIX)
    ? data.data.slice(REF_PREFIX.length)
    : undefined;
}

function refId(p: TextPart | ImagePart | FilePart): string | undefined {
  return p.type === PART.file &&
    typeof p.data === 'string' &&
    p.data.startsWith(REF_PREFIX)
    ? p.data.slice(REF_PREFIX.length)
    : undefined;
}

function isRef(p: TextPart | ImagePart | FilePart): boolean {
  return refId(p) !== undefined;
}

/** A text file's contents, or a note naming a file the model can't see directly. */
async function describe(
  a: Attachment,
  read: AttachmentReader,
): Promise<string> {
  const where = a.path ? ` at ${a.path}` : '';

  if (a.size <= MAX_INLINE_TEXT) {
    const text = decodeText(await read(a.id).catch(() => null));
    if (text !== null)
      return `<attachment name="${a.name}"${a.path ? ` path="${a.path}"` : ''}>\n${text}\n</attachment>`;
  }

  return `[The user attached ${a.name} (${a.mediaType}, ${formatBytes(a.size)})${where}. Its contents can't be shown here; read it with your tools if you need it.]`;
}

function decodeText(bytes: Uint8Array | null): string | null {
  if (!bytes || looksBinary(bytes)) return null;

  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    return null;
  }
}
