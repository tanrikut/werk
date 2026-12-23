import {isAbsolute, relative, resolve, sep} from 'node:path';

import type {Sandbox} from '@n8n-werk/sandbox';

export function workspaceFile(
  path: string,
  sandbox: Pick<Sandbox, 'mounts' | 'resolve'>,
) {
  const root = sandbox.mounts[0];
  if (
    !root ||
    path.includes('\0') ||
    path.split(/[\\/]/).includes('..') ||
    /^[/\\]{2}/.test(path) ||
    path.replace(/^[a-z]:[\\/]/i, '').includes(':')
  )
    throw new Error('Choose a file in this thread’s workspace.');
  // Codex uses the first mount as cwd. Never extend access to an approved external directory.
  const mounted = (file: string) =>
    sandbox.mounts.some(m => {
      const rel = relative(m.path, file);

      return (
        rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
      );
    });

  const requested = resolve(root.path, path);
  if (!mounted(requested))
    throw new Error('File outside the thread workspace.');
  const file = sandbox.resolve(requested);
  if (!mounted(file)) throw new Error('File outside the thread workspace.');

  return file;
}
