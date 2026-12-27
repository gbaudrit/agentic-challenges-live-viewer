import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Piece } from '../shared/model.js';
import { batches, mapInBatches } from './batches.js';
import { MAX_SVG_BYTES } from './svg.js';

export type Worktree = {
  path: string;
  branch: string | null;
  head: string | null;
  state: 'available' | 'unavailable' | 'detached';
};

export type Source =
  | { bytes: Buffer }
  | { status: 'missing' | 'invalid' | 'unavailable'; detail: string };

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const BLOB_BATCH_BYTES = 4 * 1024 * 1024;
const unreadable = { status: 'unavailable', detail: 'Objet Git temporairement illisible.' } as const;
const gitEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
Object.assign(gitEnv, {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  LC_ALL: 'C'
});

function git(args: string[], maxBuffer = 1024 * 1024, input = ''): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
      env: gitEnv, timeout: 5000, windowsHide: true, encoding: 'buffer', maxBuffer
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin!.on('error', () => { /* The process exit reports failed requests. */ });
    child.stdin!.end(input);
  });
}

function blobContents(output: Buffer, objects: string[], sizes: Map<string, number>): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  let offset = 0;
  for (const oid of objects) {
    const size = sizes.get(oid)!;
    const header = Buffer.from(`${oid} blob ${size}\n`);
    const start = offset + header.length;
    const end = start + size;
    if (!output.subarray(offset, start).equals(header) || output[end] !== 10) break;
    blobs.set(oid, output.subarray(start, end));
    offset = end + 1;
  }
  return blobs;
}

export function parseWorktrees(output: string): Worktree[] {
  return output.split('\0\0').flatMap(record => {
    const fields = record.split('\0');
    const root = fields[0];
    if (!root.startsWith('worktree ') || fields.includes('bare')) return [];
    const path = root.slice('worktree '.length);
    if (!isAbsolute(path)) return [];
    const head = fields.find(field => field.startsWith('HEAD '))?.slice(5);
    const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice(18) ?? null;
    const prunable = fields.some(field => field === 'prunable' || field.startsWith('prunable '));
    return [{
      path, branch, head: head && objectId.test(head) && !/^0+$/.test(head) ? head : null,
      state: prunable ? 'unavailable' : fields.includes('detached') ? 'detached' : 'available'
    }];
  });
}

export function ownerWorktree(worktrees: Worktree[], branch: string): Worktree | undefined {
  const matches = worktrees.filter(tree => tree.branch === branch && tree.state !== 'detached');
  if (matches.length === 1) return matches[0];
  const available = matches.filter(tree => tree.state === 'available');
  return available.length === 1 ? available[0] : undefined;
}

export async function connectGit(repo: string) {
  let gitDir: string;
  try {
    const output = await git(['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
    gitDir = await realpath(output.toString('utf8').replace(/\r?\n$/, ''));
  } catch {
    throw new Error('Le dépôt sélectionné est inaccessible ou Git est indisponible.');
  }
  const run = (args: string[], limit?: number, input?: string) => git([`--git-dir=${gitDir}`, ...args], limit, input);

  return {
    repositoryPath: repo,
    async selectedRoot(): Promise<string> {
      const output = await git(['-C', repo, 'rev-parse', '--show-toplevel']).catch(() => undefined);
      return output ? output.toString('utf8').replace(/\r?\n$/, '') : repo;
    },
    async worktrees(): Promise<Worktree[]> {
      const output = await run(['worktree', 'list', '--porcelain', '-z'], 16 * 1024 * 1024);
      return mapInBatches(parseWorktrees(output.toString('utf8')), async tree => {
        if (tree.state === 'unavailable') return tree;
        try {
          if ((await lstat(tree.path)).isDirectory()) return { ...tree, path: await realpath(tree.path) };
        } catch {
          // A worktree may have been removed since Git listed it.
        }
        return { ...tree, state: 'unavailable' };
      });
    },
    async integrationRevision(ref: string): Promise<string> {
      const oid = (await run(['show-ref', '--verify', '--hash', ref])).toString().trim();
      if (!objectId.test(oid)) throw new Error('Référence Git invalide.');
      const revision = (await run(['rev-parse', '--verify', '--end-of-options', `${oid}^{commit}`])).toString().trim();
      if (!objectId.test(revision)) throw new Error('La référence Git ne désigne pas un commit.');
      return revision;
    },
    async *integratedPieces(revision: string, pieces: Piece[]): AsyncGenerator<[string, Source]> {
      const paths = [...new Set(pieces.map(piece => piece.path))];
      const entries = new Map<string, { mode: string; oid: string }>();
      // Leave room for the Git executable and directory in Windows command lines.
      for (const group of batches(paths, 12_000, path => path.length + 3)) {
        const tree = (await run(['ls-tree', '-z', revision, '--', ...group])).toString('utf8');
        for (const entry of tree.split('\0')) {
          const tab = entry.indexOf('\t');
          if (tab === -1) continue;
          const [mode, , oid] = entry.slice(0, tab).split(' ');
          entries.set(entry.slice(tab + 1), { mode, oid });
        }
      }
      const pathsByObject = new Map<string, string[]>();
      for (const path of paths) {
        const item = entries.get(path);
        if (!item) {
          yield [path, { status: 'missing', detail: 'Pièce absente de ce commit.' }];
        } else if (!['100644', '100755'].includes(item.mode) || !objectId.test(item.oid)) {
          yield [path, { status: 'invalid', detail: 'La pièce intégrée doit être un fichier SVG ordinaire.' }];
        } else {
          const matching = pathsByObject.get(item.oid);
          if (matching) matching.push(path);
          else pathsByObject.set(item.oid, [path]);
        }
      }
      if (!pathsByObject.size) return;

      // Loose objects require separate filesystem reads even when their blobs are small.
      for (const objects of batches(pathsByObject.keys(), 512, () => 1)) {
        const info = await run(['cat-file', '--batch-check'], undefined, objects.join('\n') + '\n')
          .catch(() => undefined);
        const sizes = new Map<string, number>();
        for (const line of info?.toString('utf8').split('\n') ?? []) {
          const [oid, type, rawSize] = line.split(' ');
          const size = Number(rawSize);
          if (type === 'blob' && Number.isSafeInteger(size) && size >= 0) sizes.set(oid, size);
        }
        const readable: string[] = [];
        for (const oid of objects) {
          const size = sizes.get(oid);
          if (size !== undefined && size <= MAX_SVG_BYTES) {
            readable.push(oid);
          } else {
            const source: Source = size === undefined ? unreadable :
              { status: 'invalid', detail: 'SVG trop volumineux (256 Kio maximum).' };
            for (const path of pathsByObject.get(oid)!) yield [path, source];
          }
        }
        for (const group of batches(readable, BLOB_BATCH_BYTES, oid => sizes.get(oid)! + oid.length + 20)) {
          const output = await run(['cat-file', '--batch'], BLOB_BATCH_BYTES, group.join('\n') + '\n')
            .catch(() => undefined);
          const blobs = output ? blobContents(output, group, sizes) : undefined;
          for (const oid of group) {
            const bytes = blobs?.get(oid);
            for (const path of pathsByObject.get(oid)!) yield [path, bytes ? { bytes } : unreadable];
          }
        }
      }
    }
  };
}
