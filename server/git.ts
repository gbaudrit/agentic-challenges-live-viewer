import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Piece } from '../shared/model.js';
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

function git(args: string[], maxBuffer = 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
      env: gitEnv, timeout: 5000, windowsHide: true, encoding: 'buffer', maxBuffer
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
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
  const run = (args: string[], limit?: number) => git([`--git-dir=${gitDir}`, ...args], limit);

  return {
    async worktrees(): Promise<Worktree[]> {
      const output = await run(['worktree', 'list', '--porcelain', '-z']);
      return Promise.all(parseWorktrees(output.toString('utf8')).map(async tree => {
        if (tree.state === 'unavailable') return tree;
        try {
          if ((await lstat(tree.path)).isDirectory()) return { ...tree, path: await realpath(tree.path) };
        } catch {
          // A worktree may have been removed since Git listed it.
        }
        return { ...tree, state: 'unavailable' };
      }));
    },
    async integrationRevision(ref: string): Promise<string> {
      const oid = (await run(['show-ref', '--verify', '--hash', ref])).toString().trim();
      if (!objectId.test(oid)) throw new Error('Référence Git invalide.');
      const revision = (await run(['rev-parse', '--verify', '--end-of-options', `${oid}^{commit}`])).toString().trim();
      if (!objectId.test(revision)) throw new Error('La référence Git ne désigne pas un commit.');
      return revision;
    },
    async integratedPieces(revision: string, pieces: Piece[]): Promise<Map<string, Source>> {
      const paths = [...new Set(pieces.map(piece => piece.path))];
      const tree = (await run(['ls-tree', '-z', revision, '--', ...paths])).toString('utf8');
      const entries = new Map<string, { mode: string; oid: string }>();
      for (const entry of tree.split('\0')) {
        const tab = entry.indexOf('\t');
        if (tab === -1) continue;
        const [mode, , oid] = entry.slice(0, tab).split(' ');
        entries.set(entry.slice(tab + 1), { mode, oid });
      }
      const sources = new Map<string, Source>();
      await Promise.all(paths.map(async path => {
        const item = entries.get(path);
        let source: Source;
        if (!item) {
          source = { status: 'missing', detail: 'Pièce absente de ce commit.' };
        } else if (!['100644', '100755'].includes(item.mode) || !objectId.test(item.oid)) {
          source = { status: 'invalid', detail: 'La pièce intégrée doit être un fichier SVG ordinaire.' };
        } else {
          try {
            const size = Number((await run(['cat-file', '-s', item.oid], 128)).toString().trim());
            source = size <= MAX_SVG_BYTES && Number.isSafeInteger(size) && size >= 0
              ? { bytes: await run(['cat-file', 'blob', item.oid], MAX_SVG_BYTES + 1) }
              : { status: 'invalid', detail: 'SVG trop volumineux (256 Kio maximum).' };
          } catch {
            source = { status: 'unavailable', detail: 'Objet Git temporairement illisible.' };
          }
        }
        sources.set(path, source);
      }));
      return sources;
    }
  };
}
