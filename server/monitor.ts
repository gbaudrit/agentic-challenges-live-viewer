import { createHash } from 'node:crypto';
import type { Manifest, PieceState, Snapshot, Update } from '../shared/model.js';
import { readLiveSvg } from './files.js';
import { connectGit, ownerWorktree } from './git.js';
import type { Source } from './git.js';
import { validateSvg } from './svg.js';

type Rendered = { state: PieceState; svg?: string };
const fingerprint = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const same = (a: PieceState, b: PieceState | undefined) => JSON.stringify(a) === JSON.stringify(b);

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

  function render(id: string, source: Source, integrated: boolean): Rendered {
    if (!('bytes' in source)) {
      if (!integrated) liveCache.delete(id);
      return { state: { id, ...source } };
    }
    const hash = fingerprint(source.bytes);
    const cached = liveCache.get(id);
    if (!integrated && cached?.hash === hash) return cached.rendered;
    let rendered: Rendered;
    try {
      const svg = validateSvg(source.bytes, manifest.viewBox);
      rendered = { svg, state: {
        id, status: integrated ? 'integrated' : 'available', image: `/pieces/${fingerprint(svg)}.svg`
      } };
    } catch (error) {
      rendered = { state: { id, status: 'invalid', detail: (error as Error).message } };
    }
    if (!integrated) liveCache.set(id, { hash, rendered });
    return rendered;
  }

  async function integratedScene() {
    let revision: string | null = null;
    try {
      revision = await git.integrationRevision(manifest.integrationRef);
      if (integratedCache?.revision === revision) {
        return { revision, issue: null, pieces: integratedCache.rendered };
      }
      const sources = await git.integratedPieces(revision, manifest.pieces);
      const rendered = manifest.pieces.map(piece => render(piece.id, sources.get(piece.path)!, true));
      if (rendered.every(piece => piece.state.status !== 'unavailable')) {
        integratedCache = { revision, rendered };
      }
      return { revision, issue: null, pieces: rendered };
    } catch {
      integratedCache = undefined;
      const issue = revision ? 'Le contenu du commit est temporairement illisible.'
        : 'Référence d’intégration introuvable ou inaccessible.';
      return { revision, issue, pieces: manifest.pieces.map(piece => (
        render(piece.id, { status: 'unavailable', detail: issue }, true)
      )) };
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
      const live = await Promise.all(manifest.pieces.map(async (piece, index) => {
        const tree = ownerWorktree(worktrees ?? [], piece.branch);
        const ownerAvailable = tree?.state === 'available';
        const source = ownerAvailable ? await readLiveSvg(tree.path, piece.path) : {
          status: 'unavailable' as const,
          detail: 'Aucun worktree disponible et unique pour cette branche.'
        };
        const rendered = render(piece.id, source, false);
        const state: PieceState = {
          ...rendered.state,
          status: ownerAvailable ? rendered.state.status : 'worktree-unavailable',
          ...(tree?.head ? { head: tree.head } : {})
        };
        const baseline = integrated.pieces[index];
        if ((state.status === 'missing' || !ownerAvailable) && baseline.svg) {
          return { svg: baseline.svg, state: { ...state, image: baseline.state.image, fallback: true as const } };
        }
        return { ...rendered, state };
      }));
      const next: Snapshot = {
        updatedAt: new Date().toISOString(), revision: integrated.revision, liveIssue,
        integrationIssue: integrated.issue,
        live: live.map(piece => piece.state),
        integrated: integrated.pieces.map(piece => piece.state)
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
