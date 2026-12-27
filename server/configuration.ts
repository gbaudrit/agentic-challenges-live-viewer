import { constants } from 'node:fs';
import { lstat, open, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DEFAULT_MANIFEST_NAME, MAX_CONFIGURATION_BYTES } from '../shared/model.js';
import { connectGit } from './git.js';
import { parseManifest } from './manifest.js';

export class DefaultManifestError extends Error {}

type ManifestSelection = { manifestPath?: string; manifestText?: string };
type Git = Awaited<ReturnType<typeof connectGit>>;

function decodeManifest(text: string) {
  let contents: unknown;
  try {
    contents = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Le manifeste doit être un fichier JSON valide.');
  }
  return parseManifest(contents);
}

async function readDefault(path: string) {
  const expected = await lstat(path);
  if (!expected.isFile()) throw new Error('Le manifeste par défaut doit être un fichier ordinaire.');
  if (expected.size > MAX_CONFIGURATION_BYTES) throw new Error('Le manifeste est trop volumineux.');
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(path, flags);
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.dev !== expected.dev || stats.ino !== expected.ino) {
      throw new Error('Le manifeste a changé pendant son ouverture.');
    }
    const bytes = Buffer.alloc(expected.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== expected.size) throw new Error('Le manifeste a changé pendant sa lecture.');
    return bytes.toString('utf8', 0, length);
  } finally {
    await file.close();
  }
}

export async function selectManifest(git: Git, selection: ManifestSelection = {}) {
  if (selection.manifestText !== undefined) return decodeManifest(selection.manifestText);
  if (selection.manifestPath !== undefined) {
    return decodeManifest(await readFile(resolve(selection.manifestPath), 'utf8'));
  }
  try {
    const root = await git.worktreeRoot() ?? git.repositoryPath;
    return decodeManifest(await readDefault(join(root, DEFAULT_MANIFEST_NAME)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new DefaultManifestError(`Aucun ${DEFAULT_MANIFEST_NAME} à la racine du dépôt ou worktree choisi.`);
    }
    throw new DefaultManifestError(`Impossible d’utiliser ${DEFAULT_MANIFEST_NAME}. ${(error as Error).message}`);
  }
}

export async function selectConfiguration(selection: ManifestSelection & { repo: string }) {
  const git = await connectGit(resolve(selection.repo));
  return { git, manifest: await selectManifest(git, selection) };
}
