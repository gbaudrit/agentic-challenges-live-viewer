import { readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import { importChallengeArchive } from '../server/challenge-archive.js';
import { selectManifest } from '../server/configuration.js';
import { createDemo, fixtureGit } from './demo.js';
import { makeZip } from './zip.js';

function install(repo: string, zip: Buffer) {
  return importChallengeArchive(repo, { stream: Readable.from([zip]) }, new AbortController().signal);
}

it('déplie le dossier enveloppe d’une archive de challenge à la racine du worktree choisi', async () => {
  const demo = createDemo();
  try {
    const root = demo.worktrees.roof;
    const head = fixtureGit(demo, root, 'rev-parse', 'HEAD').trim();
    const zip = await makeZip([
      { path: 'house/agentic-challenge.json', text: await readFile(demo.manifest, 'utf8') },
      { path: 'house/ressources/livré.txt', text: 'Contenu importé' }
    ]);
    const { git } = await install(join(root, 'src'), zip);
    await expect(selectManifest(git)).resolves.toMatchObject({ name: 'House Puzzle' });
    await expect(readFile(join(root, 'ressources', 'livré.txt'), 'utf8')).resolves.toBe('Contenu importé');
    expect(fixtureGit(demo, root, 'rev-parse', 'HEAD').trim()).toBe(head);
  } finally {
    await rm(demo.root, { recursive: true, force: true });
  }
});

it('rejette les collisions et les chemins interdits avant toute écriture dans le dépôt', async () => {
  const demo = createDemo();
  try {
    const old = await readFile(join(demo.repo, 'src', 'pieces', 'roof.svg'), 'utf8');
    const added = { path: 'inédit.txt', text: 'Nouveau' };
    const escape = await makeZip([added, { path: 'XX/escape.txt', text: 'Interdit' }]);
    const encodedName = Buffer.from('XX/escape.txt');
    for (let position = escape.indexOf(encodedName); position !== -1; position = escape.indexOf(encodedName)) {
      escape.write('..', position);
    }
    const damaged = await makeZip([added, { path: 'contenu.txt', text: 'Checksum de test' }]);
    damaged[damaged.indexOf('Checksum de test')] ^= 1;

    await expect(install(demo.repo, await makeZip([added, { path: 'src/pieces/roof.svg', text: 'Écrasement' }])))
      .rejects.toThrow(/existe déjà/);
    await expect(install(demo.repo, await makeZip([added, { path: '.git/config', text: 'Interdit' }])))
      .rejects.toThrow(/Chemin interdit/);
    await expect(install(demo.repo, escape)).rejects.toThrow(/Archive ZIP refusée/);
    await expect(install(demo.repo, damaged)).rejects.toThrow(/corrompu/);
    await expect(install(demo.repo, await makeZip([added, {
      path: 'lien', text: '../ailleurs.txt', mode: 0o120777
    }]))).rejects.toThrow(/lien ou un fichier spécial/);

    await expect(readFile(join(demo.repo, 'inédit.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(demo.root, 'escape.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(demo.repo, 'src', 'pieces', 'roof.svg'), 'utf8')).resolves.toBe(old);
  } finally {
    await rm(demo.root, { recursive: true, force: true });
  }
});

it('rejette un répertoire de destination redirigé vers un autre worktree', async () => {
  const demo = createDemo();
  try {
    const target = join(demo.worktrees.roof, 'témoin.txt');
    await writeFile(target, 'Contenu original');
    await symlink(demo.worktrees.roof, join(demo.repo, 'redirigé'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(install(demo.repo, await makeZip([{ path: 'redirigé/nouveau.txt', text: 'Interdit' }])))
      .rejects.toThrow(/Dossier non autorisé/);
    await expect(readFile(join(demo.worktrees.roof, 'nouveau.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(target, 'utf8')).resolves.toBe('Contenu original');
  } finally {
    await rm(demo.root, { recursive: true, force: true });
  }
});
