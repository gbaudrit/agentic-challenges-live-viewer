import { createHash } from 'node:crypto';
import type { Manifest, PieceState, Snapshot, Update } from '../shared/model.js';
import { mapInBatches } from './batches.js';
import { readLiveSvg } from './files.js';
import { connectGit, ownerWorktree } from './git.js';
import type { Source, Worktree } from './git.js';
import { validateSvg } from './svg.js';

type Rendered = { state: Omit<PieceState, 'id'>; svg?: string };
const fingerprint = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const same = (a: PieceState, b: PieceState | undefined) => JSON.stringify(a) === JSON.stringify(b);

function render(source: Source, viewBox: Manifest['viewBox'], status: 'available' | 'integrated'): Rendered {
  if (!('bytes' in source)) return { state: source };
  try {
    const svg = validateSvg(source.bytes, viewBox);
    return { svg, state: { status, image: `/pieces/${fingerprint(svg)}.svg` } };
  } catch (error) {
    return { state: { status: 'invalid', detail: (error as Error).message } };
  }
}

export function diffSnapshot(previous: Snapshot, next: Snapshot): Update | null {
  const update: Update = {
    updatedAt: next.updatedAt,
    live: next.live.filter((piece, index) => !same(piece, previous.live[index])),
    integrated: next.integrated.filter((piece, index) => !same(piece, previous.integrated[index]))
  };
  for (const field of ['revision', 'liveIssue', 'integrationIssue'] as const) {
    if (previous[field] !== next[field]) update[field] = next[field];
  }
  return update.live.length || update.integrated.length || Object.keys(update).length > 3 ? update : null;
}

export function createMonitor(git: Awaited<ReturnType<typeof connectGit>>, manifest: Manifest) {
  const liveCache = new Map<string, { hash: string; rendered: Rendered }>();
  let integratedCache: { revision: string; rendered: Rendered[] } | undefined;
  let assets = new Map<string, string>();
  let snapshot: Snapshot;

  async function renderLive(key: string, root: string, path: string): Promise<Rendered> {
    const source = await readLiveSvg(root, path);
    if (!('bytes' in source)) {
      liveCache.delete(key);
      return { state: source };
    }
    const hash = fingerprint(source.bytes);
    const cached = liveCache.get(key);
    if (cached?.hash === hash) return cached.rendered;
    const rendered = render(source, manifest.viewBox, 'available');
    liveCache.set(key, { hash, rendered });
    return rendered;
  }

  async function integratedScene() {
    let revision: string | null = null;
    try {
      revision = await git.integrationRevision(manifest.integrationRef);
      if (integratedCache?.revision === revision) {
        return { revision, issue: null, pieces: integratedCache.rendered };
      }
      const byPath = new Map<string, Rendered>();
      const byBlob = new WeakMap<Buffer, Rendered>();
      for await (const [path, source] of git.integratedPieces(revision, manifest.pieces)) {
        const cached = 'bytes' in source ? byBlob.get(source.bytes) : undefined;
        const rendered = cached ?? render(source, manifest.viewBox, 'integrated');
        if ('bytes' in source && !cached) byBlob.set(source.bytes, rendered);
        byPath.set(path, rendered);
      }
      const rendered = manifest.pieces.map(piece => byPath.get(piece.path)!);
      if (rendered.every(piece => piece.state.status !== 'unavailable')) {
        integratedCache = { revision, rendered };
      }
      return { revision, issue: null, pieces: rendered };
    } catch {
      integratedCache = undefined;
      const issue = revision ? 'Le contenu du commit est temporairement illisible.'
        : 'Référence d’intégration introuvable ou inaccessible.';
      const unavailable: Rendered = { state: { status: 'unavailable', detail: issue } };
      return { revision, issue, pieces: manifest.pieces.map(() => unavailable) };
    }
  }

  return {
    get snapshot() { return snapshot; },
    getAsset: (path: string) => assets.get(path),
    async scan(): Promise<Update | null> {
      const [worktrees, integrated] = await Promise.all([
        git.worktrees().catch(() => null),
        integratedScene()
      ]);
      const liveIssue = worktrees === null ? 'Git ne peut pas découvrir les worktrees.' : null;
      const byBranch = new Map<string, Worktree[]>();
      for (const tree of worktrees ?? []) {
        if (!tree.branch) continue;
        const matches = byBranch.get(tree.branch);
        if (matches) matches.push(tree);
        else byBranch.set(tree.branch, [tree]);
      }
      const reads = new Map<string, Promise<Rendered>>();
      const live = await mapInBatches(manifest.pieces, async (piece, index) => {
        const tree = ownerWorktree(byBranch.get(piece.branch) ?? [], piece.branch);
        const key = `${piece.branch}\0${piece.path}`;
        let rendered: Rendered;
        if (tree?.state === 'available') {
          let read = reads.get(key);
          if (!read) {
            read = renderLive(key, tree.path, piece.path);
            reads.set(key, read);
          }
          rendered = await read;
        } else {
          liveCache.delete(key);
          rendered = { state: {
            status: 'worktree-unavailable', detail: 'Aucun worktree disponible et unique pour cette branche.'
          } };
        }
        const state: PieceState = {
          id: piece.id,
          ...rendered.state,
          ...(tree?.head ? { head: tree.head } : {})
        };
        const baseline = integrated.pieces[index];
        if ((state.status === 'missing' || state.status === 'worktree-unavailable') && baseline.svg) {
          return { svg: baseline.svg, state: { ...state, image: baseline.state.image, fallback: true as const } };
        }
        return { ...rendered, state };
      });
      const next: Snapshot = {
        updatedAt: new Date().toISOString(), revision: integrated.revision, liveIssue,
        integrationIssue: integrated.issue,
        live: live.map(piece => piece.state),
        integrated: integrated.pieces.map((piece, index) => ({ id: manifest.pieces[index].id, ...piece.state }))
      };
      const update = snapshot ? diffSnapshot(snapshot, next) : null;
      if (update || !snapshot) {
        snapshot = next;
        assets = new Map([...live, ...integrated.pieces].flatMap(piece =>
          piece.svg && piece.state.image ? [[piece.state.image, piece.svg] as const] : []
        ));
      }
      return update;
    }
  };
}
