import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readLiveSvg } from '../server/files.js';
import { ownerWorktree, parseWorktrees } from '../server/git.js';
import { parseManifest, piecePath } from '../server/manifest.js';
import { diffSnapshot } from '../server/monitor.js';
import { MAX_SVG_BYTES, validateSvg } from '../server/svg.js';
import type { Snapshot } from '../shared/model.js';

const viewBox = '0 0 400 320';
const wall = { id: 'wall', name: 'Wall', layer: 3, branch: 'feature/wall', path: 'src/pieces/wall.svg' };
const roof = { ...wall, id: 'roof', layer: -2 };
const manifest = { name: 'Puzzle', viewBox, pieces: [wall, roof], integrationRef: 'refs/heads/integration/puzzle' };
const svg = (body: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${body}</svg>`);

describe('conventions du challenge', () => {
  it('valide le manifeste et conserve l’ordre déclaré pour les niveaux égaux', () => {
    expect(parseManifest({ ...manifest, pieces: [wall, roof, { ...wall, id: 'wall2' }] }).pieces
      .map(piece => piece.id)).toEqual(['roof', 'wall', 'wall2']);
    expect(parseManifest(manifest).viewBox).toEqual([0, 0, 400, 320]);
    for (const change of [
      { viewBox: '0,0,0,40' }, { viewBox: '0 0 0x20 40' }, { viewBox: '0 0 1, 2,' },
      { integrationRef: 'HEAD' }, { integrationRef: 'refs/heads/../elsewhere' }, { pieces: [] },
      { pieces: [wall, wall] }, { pieces: [{ ...wall, layer: 2.5 }] },
      { pieces: [{ ...wall, branch: '--help' }] }
    ]) expect(() => parseManifest({ ...manifest, ...change })).toThrow();
  });

  it('accepte 5 000 pièces et refuse un manifeste qui dépasse cette limite', () => {
    const pieces = Array.from({ length: 5_000 }, (_, index) => ({ ...wall, id: `wall-${index}` }));
    expect(parseManifest({ ...manifest, pieces }).pieces).toHaveLength(5_000);
    expect(() => parseManifest({ ...manifest, pieces: [...pieces, wall] })).toThrow(/5 000 pièces/);
  });

  it('refuse les chemins ambigus sur Windows et les sorties de périmètre', () => {
    expect(piecePath('src/pieces/a b.svg')).toEqual(['src', 'pieces', 'a b.svg']);
    for (const path of [
      '../private.svg', '/tmp/test.svg', './test.svg', 'src/../test.svg', 'C:/test.svg',
      'src\\test.svg', 'src/.GiT/config.svg', 'src/file.svg:secret.svg',
      'src/../NUL.svg', 'src/AUX.svg', 'src//x.svg', 'src/lpt¹.svg', 'src/.git /test.svg'
    ]) expect(() => piecePath(path)).toThrow();
  });
});

it('lit les champs délimités par NUL et sélectionne uniquement la branche propriétaire', () => {
  const a = resolve('a tree');
  const b = resolve('b');
  const c = resolve('c');
  const d = resolve('d');
  const head = 'a'.repeat(40);
  const list = [
    [`worktree ${a}`, `HEAD ${head}`, 'branch refs/heads/feature/wall', 'locked fixture'],
    [`worktree ${b}`, `HEAD ${head}`, 'detached'],
    [`worktree ${c}`, `HEAD ${head}`, 'branch refs/heads/feature/roof', 'prunable missing'],
    [`worktree ${d}`, 'bare']
  ].map(fields => fields.join('\0')).join('\0\0') + '\0\0';
  const trees = parseWorktrees(list);
  expect(trees).toEqual([
    { path: a, branch: 'feature/wall', head, state: 'available' },
    { path: b, branch: null, head, state: 'detached' },
    { path: c, branch: 'feature/roof', head, state: 'unavailable' }
  ]);
  expect(ownerWorktree(trees, 'feature/wall')?.path).toBe(a);
  expect(ownerWorktree(trees, 'wall')).toBeUndefined();
  expect(ownerWorktree([...trees, { ...trees[0], path: d }], 'feature/wall')).toBeUndefined();
});

it('valide le SVG et isole les références locales au document', () => {
  const box = parseManifest(manifest).viewBox;
  expect(validateSvg(svg('<defs><linearGradient id="t"><stop offset=".5" stop-color="#abc"/></linearGradient></defs><rect fill="url(#t)" width="15"/><title>A &amp; B</title>'), box))
    .toContain('<title>A &amp; B</title>');
  for (const body of [
    '<script/>', '<foreignObject/>', '<image href="https://example.invalid/a"/>',
    '<circle onload="void 0"/>', '<rect style="fill:red"/>',
    '<rect fill="url(https://example.invalid/a)"/>', '<rect fill="url(&#x2f;&#x2f;example.invalid/a)"/>',
    '<rect fill="u\\72l(#local)"/>', '<g xmlns="urn:other"/>',
    '<?xml-stylesheet href="file.css"?>', '<rect>', '<use href="#external"/>'
  ]) expect(() => validateSvg(svg(body), box)).toThrow();
  expect(() => validateSvg(Buffer.from('<!DOCTYPE svg>' + svg('').toString()), box)).toThrow();
  expect(() => validateSvg(svg(''), [0, 0, 401, 320])).toThrow();
  expect(() => validateSvg(Buffer.alloc(MAX_SVG_BYTES + 1), box)).toThrow(/volumineux/);
});

it('borne les lectures aux fichiers ordinaires du worktree', async () => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'agentic-viewer-path-')));
  try {
    const root = join(fixture, 'worktree');
    const outside = join(fixture, 'outside');
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(outside, 'secret.svg'), svg('<circle/>'));
    await symlink(outside, join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(join(root, 'ok.svg'), svg('<rect/>'));
    await writeFile(join(root, 'large.svg'), Buffer.alloc(MAX_SVG_BYTES + 1));
    expect(await readLiveSvg(root, 'ok.svg')).toHaveProperty('bytes');
    expect(await readLiveSvg(root, 'missing.svg')).toMatchObject({ status: 'missing' });
    expect(await readLiveSvg(root, 'large.svg')).toMatchObject({ status: 'invalid' });
    expect(await readLiveSvg(root, 'outside/secret.svg')).toMatchObject({ status: 'invalid' });
    expect(await readLiveSvg(root, '../outside/secret.svg')).not.toHaveProperty('bytes');
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

it('diffuse uniquement les changements de pièce ou de métadonnée', () => {
  const snapshot: Snapshot = {
    updatedAt: '2026-01-01', revision: 'abc', liveIssue: null, integrationIssue: null,
    live: [{ id: 'wall', status: 'available', image: '/old.svg' }],
    integrated: [{ id: 'wall', status: 'integrated', image: '/baseline.svg' }]
  };
  expect(diffSnapshot(snapshot, { ...snapshot, updatedAt: '2026-01-02' })).toBeNull();
  const live = [{ ...snapshot.live[0], image: '/new.svg' }];
  expect(diffSnapshot(snapshot, { ...snapshot, live })).toEqual({ updatedAt: snapshot.updatedAt, integrated: [], live });
  expect(diffSnapshot(snapshot, { ...snapshot, revision: null })).toMatchObject({ revision: null, live: [], integrated: [] });
});
