import {lstatSync, readFileSync, unlinkSync} from 'node:fs';
import {basename, join} from 'node:path';

import type {Attachment} from '@n8n-werk/protocol';
import {MAX_ATTACHMENT_BYTES} from '@n8n-werk/protocol/host-api/inputs';
import type {Sandbox} from '@n8n-werk/sandbox';

import type {ImageCodec} from '../env';
import {prepareAttachment, writeAttachment} from '../threads/attachments';
import {workspaceFile} from '../threads/workspace-file';

interface Transfer {
  sandbox: Pick<Sandbox, 'mounts' | 'resolve'>;
  images: ImageCodec;
  sourceDir: string;
  destinationDir: string;
  incoming: readonly Attachment[];
  signal: AbortSignal;
}

// Store independent copies under the receiving thread before queuing its turn.
// A failed batch must not leave a partial message or orphaned files.
export async function deliverFiles(
  paths: readonly string[],
  transfer: Transfer,
  send: (files: Attachment[]) => void,
): Promise<void> {
  const {images, sourceDir, destinationDir, incoming, signal, sandbox} =
    transfer;

  const saved: Attachment[] = [];
  const names = new Set<string>();
  let total = 0;

  try {
    for (const path of paths) {
      signal.throwIfAborted();
      const forward = path.startsWith('attachment:');
      const matches = forward
        ? incoming.filter(a => a.name === path.slice('attachment:'.length))
        : [];

      const existing = matches[0];
      if (
        forward &&
        (!existing ||
          matches.length !== 1 ||
          !/^[\w-]+(?:\.\w+)?$/.test(existing.id))
      )
        throw new Error(
          'Choose a unique attachment from the incoming message.',
        );
      const file = existing
        ? join(sourceDir, existing.id)
        : workspaceFile(path, sandbox);

      const name = existing?.name ?? basename(file);
      if (!name || name.length > 500)
        throw new Error('Invalid attachment name.');
      if (names.has(name.toLowerCase()))
        throw new Error('Attachment names must be unique.');
      names.add(name.toLowerCase());
      const info = lstatSync(file);
      if (!info.isFile())
        throw new Error('Only regular files can be attached.');
      total += info.size;
      if (total > MAX_ATTACHMENT_BYTES)
        throw new Error('Bot attachments exceed 20 MB in total.');
      const prepared = existing
        ? {bytes: readFileSync(file), mediaType: existing.mediaType}
        : await prepareAttachment({path: file}, images);

      signal.throwIfAborted();
      saved.push(
        writeAttachment(destinationDir, {
          name,
          mediaType: prepared.mediaType,
          bytes: prepared.bytes,
        }),
      );
    }

    send(saved);
  } catch (err) {
    for (const a of saved) {
      try {
        unlinkSync(join(destinationDir, a.id));
      } catch {
        /* A removed thread may already be gone. */
      }
    }

    throw err;
  }
}
