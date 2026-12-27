import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DefaultManifestError, selectConfiguration } from '../server/configuration.js';
import { createDemo } from './demo.js';

it('sélectionne le manifeste par défaut à la racine du worktree et accepte un fichier explicite', async () => {
  const demo = createDemo();
  try {
    const root = demo.worktrees.roof;
    const repo = join(root, 'src');
    const automatic = join(root, 'agentic-challenge.json');
    await expect(selectConfiguration({ repo })).rejects.toThrow(DefaultManifestError);

    const fixture = JSON.parse(await readFile(demo.manifest, 'utf8'));
    await writeFile(automatic, '\uFEFF' + JSON.stringify({ ...fixture, name: 'Manifeste du worktree' }));
    await expect(selectConfiguration({ repo })).resolves.toMatchObject({ manifest: { name: 'Manifeste du worktree' } });
    await expect(selectConfiguration({ repo, manifestPath: demo.manifest }))
      .resolves.toMatchObject({ manifest: { name: 'House Puzzle' } });

    await writeFile(automatic, '{');
    await expect(selectConfiguration({ repo })).rejects.toThrow(DefaultManifestError);
  } finally {
    await rm(demo.root, { recursive: true, force: true });
  }
});
