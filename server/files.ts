import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { Source } from './git.js';
import { piecePath } from './manifest.js';
import { MAX_SVG_BYTES } from './svg.js';

class UnsafePath extends Error {}

function isWithin(root: string, file: string): boolean {
  const path = relative(root, file);
  return Boolean(path) && !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

async function checkedPath(worktree: string, segments: string[]) {
  if (!(await lstat(worktree)).isDirectory()) throw new UnsafePath();
  const root = await realpath(worktree);
  // A registered worktree can disappear or be replaced while scanning.
  if (relative(worktree, root)) throw new UnsafePath();
  let path = root;
  for (const [index, segment] of segments.entries()) {
    path = join(path, segment);
    const info = await lstat(path);
    const leaf = index === segments.length - 1;
    if (leaf ? !info.isFile() : !info.isDirectory()) throw new UnsafePath();
    if (leaf) {
      if (!isWithin(root, await realpath(path))) throw new UnsafePath();
      return { path, root, info };
    }
  }
  throw new UnsafePath();
}

function sameFile(a: Stats, b: Stats): boolean {
  return b.isFile() && a.ino === b.ino && a.dev === b.dev && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

export async function readLiveSvg(worktree: string, path: string): Promise<Source> {
  try {
    const segments = piecePath(path);
    const file = await checkedPath(worktree, segments);
    if (file.info.size > MAX_SVG_BYTES) return { status: 'invalid', detail: 'SVG trop volumineux (256 Kio maximum).' };
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(file.path, flags);
    try {
      if (process.platform === 'linux' && !isWithin(file.root, await realpath(`/proc/self/fd/${handle.fd}`))) {
        throw new UnsafePath();
      }
      const current = await handle.stat();
      if (!sameFile(file.info, current) || !sameFile(current, (await checkedPath(worktree, segments)).info)) {
        throw new Error('Fichier modifié pendant la lecture.');
      }
      const bytes = Buffer.alloc(current.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== bytes.length || !sameFile(current, await handle.stat()) ||
          !sameFile(current, (await checkedPath(worktree, segments)).info)) {
        throw new Error('Fichier modifié pendant la lecture.');
      }
      return { bytes };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof UnsafePath || (error as NodeJS.ErrnoException).code === 'ELOOP') {
      return { status: 'invalid', detail: 'Chemin non autorisé (lien ou fichier non ordinaire).' };
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing', detail: 'Fichier absent du worktree.' };
    }
    return { status: 'unavailable', detail: 'Le fichier de travail est temporairement illisible.' };
  }
}
