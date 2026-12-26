import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { connectGit } from '../server/git.js';
import { parseManifest } from '../server/manifest.js';
import { createMonitor } from '../server/monitor.js';
import { createDemo, fixtureGit } from './demo.js';

it('observe des worktrees réels, isole les deux scènes et suit la ref locale', async () => {
  const demo = createDemo();
  try {
    const manifest = parseManifest(JSON.parse(await readFile(demo.manifest, 'utf8')));
    const git = await connectGit(demo.repo);
    const monitor = createMonitor(git, manifest);
    const workingFile = join(demo.worktrees.roof, 'src', 'pieces', 'roof.svg');
    const integratedFile = join(demo.repo, 'src', 'pieces', 'roof.svg');
    const revision = fixtureGit(demo, demo.repo, 'rev-parse', 'HEAD').trim();
    const workingTreeStatus = fixtureGit(demo, demo.worktrees.roof, 'status', '--porcelain');
    const baseline = await readFile(integratedFile, 'utf8');
    const find = (panel: 'live' | 'integrated', id: string) => monitor.snapshot[panel].find(piece => piece.id === id)!;

    expect(await git.worktrees()).toHaveLength(5);
    await monitor.scan();
    expect(monitor.snapshot.revision).toBe(revision);
    expect(find('live', 'roof').status).toBe('available');
    expect(find('integrated', 'roof').status).toBe('integrated');
    expect(find('live', 'openings').status).toBe('available');
    expect(find('integrated', 'openings').status).toBe('missing');
    const image = find('live', 'roof').image!;
    const committed = find('integrated', 'roof').image!;
    expect(monitor.getAsset(image)).toContain('#285752');
    expect(monitor.getAsset(committed)).toContain('#7e6450');
    expect(await monitor.scan()).toBeNull();
    expect(fixtureGit(demo, demo.worktrees.roof, 'status', '--porcelain')).toBe(workingTreeStatus);

    const roof = await readFile(workingFile, 'utf8');
    await writeFile(workingFile, roof.replace('#285752', '#111aaa'));
    expect(await monitor.scan()).toMatchObject({ live: [{ id: 'roof', status: 'available' }], integrated: [] });
    expect(monitor.getAsset(find('live', 'roof').image!)).toContain('#111aaa');
    expect(monitor.getAsset(image)).toBeUndefined();
    expect(find('integrated', 'roof').image).toBe(committed);

    await writeFile(workingFile, '<svg');
    await monitor.scan();
    expect(find('live', 'roof')).toMatchObject({ status: 'invalid' });
    expect(find('live', 'roof')).not.toHaveProperty('image');
    await rm(workingFile);
    await monitor.scan();
    expect(find('live', 'roof')).toMatchObject({ status: 'missing', image: committed, fallback: true });

    fixtureGit(demo, demo.repo, 'worktree', 'remove', demo.worktrees.walls);
    await monitor.scan();
    expect(find('live', 'walls')).toMatchObject({ status: 'worktree-unavailable', fallback: true });
    fixtureGit(demo, demo.repo, 'worktree', 'add', demo.worktrees.walls, 'feature/walls');
    await monitor.scan();
    expect(find('live', 'walls')).toMatchObject({ status: 'available' });

    await writeFile(integratedFile, baseline.replace('#7e6450', '#982d59'));
    expect(await monitor.scan()).toBeNull();
    expect(find('integrated', 'roof').image).toBe(committed);
    fixtureGit(demo, demo.repo, 'add', 'src/pieces/roof.svg');
    fixtureGit(demo, demo.repo, 'commit', '-m', 'Integrate updated roof');
    expect(await monitor.scan()).toMatchObject({ revision: fixtureGit(demo, demo.repo, 'rev-parse', 'HEAD').trim() });
    expect(monitor.getAsset(find('integrated', 'roof').image!)).toContain('#982d59');
    expect(find('live', 'roof')).toMatchObject({ status: 'missing', image: find('integrated', 'roof').image, fallback: true });
  } finally {
    await rm(demo.root, { recursive: true, force: true });
  }
}, 25_000);
