import { constants, createWriteStream } from 'node:fs';
import type { Stats } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { crc32 } from 'node:zlib';
import { openPromise } from 'yauzl';
import type { Entry } from 'yauzl';
import { DEFAULT_MANIFEST_NAME, MAX_ARCHIVE_BYTES } from '../shared/model.js';
import { connectGit } from './git.js';
import { isPortablePathSegment } from './manifest.js';

const MAX_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_MEMBERS = 50_000;
type Source = { url: string } | { stream: AsyncIterable<Uint8Array> };
type Member = { path: string; directory: boolean };
type Created = { path: string; directory: boolean; stats: Stats };

export class ArchiveTooLarge extends Error {
  constructor() {
    super('L’archive dépasse 256 Mio.');
  }
}

async function download(url: string, signal: AbortSignal) {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error('Indique une URL HTTP ou HTTPS valide.');
  }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new Error('L’URL doit utiliser HTTP ou HTTPS et ne pas contenir d’identifiants.');
  }
  const response = await fetch(target, { signal }).catch(() => {
    throw new Error('Impossible de télécharger l’archive à cette URL.');
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Téléchargement de l’archive impossible (HTTP ${response.status}).`);
  }
  if (Number(response.headers.get('content-length')) > MAX_ARCHIVE_BYTES) {
    await response.body.cancel();
    throw new ArchiveTooLarge();
  }
  return Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
}

async function* limitArchive(source: AsyncIterable<Uint8Array>) {
  let bytes = 0;
  for await (const chunk of source) {
    bytes += chunk.length;
    if (bytes > MAX_ARCHIVE_BYTES) throw new ArchiveTooLarge();
    yield chunk;
  }
}

async function* verifyFile(source: Readable, expected: number) {
  let checksum = 0;
  for await (const chunk of source) {
    checksum = crc32(chunk, checksum);
    yield chunk;
  }
  if (checksum !== expected) throw new Error('Un fichier de l’archive est corrompu.');
}

function registerEntry(members: Map<string, Member>, entry: Entry): Member {
  const directory = entry.fileName.endsWith('/');
  const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
  if ((mode !== 0 && mode !== (directory ? 0o040000 : 0o100000)) ||
      (entry.externalFileAttributes & 0x400)) {
    throw new Error('L’archive contient un lien ou un fichier spécial.');
  }
  const name = directory ? entry.fileName.slice(0, -1) : entry.fileName;
  const parts = name.split('/');
  if (name.length > 1024 || parts.length > 64 || !parts.every(isPortablePathSegment)) {
    throw new Error(`Chemin interdit dans l’archive (${JSON.stringify(name)}).`);
  }
  let path = '';
  for (const [index, part] of parts.entries()) {
    path = path ? `${path}/${part}` : part;
    const key = path.normalize('NFC').toLowerCase();
    const isDirectory = directory || index < parts.length - 1;
    const existing = members.get(key);
    if (existing && (!isDirectory || !existing.directory || existing.path !== path)) {
      throw new Error(`Chemins en conflit dans l’archive (${path}).`);
    }
    if (!existing) members.set(key, { path, directory: isDirectory });
    if (members.size > MAX_MEMBERS) throw new Error('L’archive contient trop de fichiers ou de dossiers.');
  }
  return { path, directory };
}

async function extract(archive: string, staged: string, signal: AbortSignal) {
  const zip = await openPromise(archive, {
    lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true
  }).catch(() => { throw new Error('Le fichier sélectionné doit être une archive ZIP valide.'); });
  const members = new Map<string, Member>();
  let bytes = 0;
  try {
    if (zip.entryCount > MAX_MEMBERS) throw new Error('L’archive contient trop d’entrées.');
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      const { path, directory } = registerEntry(members, entry);
      bytes += entry.uncompressedSize;
      if (bytes > MAX_EXTRACTED_BYTES) throw new Error('L’archive dépasse 2 Gio après extraction.');
      const target = join(staged, path);
      await mkdir(directory ? target : dirname(target), { recursive: true });
      if (!directory) {
        const stream = await zip.openReadStreamPromise(entry);
        await pipeline(verifyFile(stream, entry.crc32), createWriteStream(target, { flags: 'wx' }), { signal });
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`Archive ZIP refusée. ${(error as Error).message}`);
  } finally {
    zip.close();
  }
  return [...members.values()];
}

function payload(staged: string, members: Member[]) {
  const roots = members.filter(member => !member.path.includes('/'));
  const wrapper = roots.length === 1 && roots[0].directory ? roots[0].path : undefined;
  if (wrapper && members.some(member => !member.directory && member.path === `${wrapper}/${DEFAULT_MANIFEST_NAME}`)) {
    return {
      source: join(staged, wrapper),
      entries: members.filter(member => member.path !== wrapper)
        .map(member => ({ ...member, path: member.path.slice(wrapper.length + 1) }))
    };
  }
  return { source: staged, entries: members };
}

function statIfPresent(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

async function checkFolder(path: string, stats: Stats) {
  if (!stats.isDirectory() || relative(path, await realpath(path))) {
    throw new Error(`Dossier non autorisé dans le dépôt (${path}).`);
  }
}

async function rollback(created: Created[]) {
  for (const { path, directory, stats } of created.reverse()) {
    const current = await statIfPresent(path);
    if (!current) continue;
    await checkFolder(dirname(path), await lstat(dirname(path)));
    if (current.dev !== stats.dev || current.ino !== stats.ino || current.isSymbolicLink() ||
        (!directory && (current.size !== stats.size || current.mtimeMs !== stats.mtimeMs))) {
      throw new Error('Un élément importé a été modifié pendant l’opération.');
    }
    if (directory) await rmdir(path);
    else await unlink(path);
  }
}

async function install(source: string, destination: string, entries: Member[], signal: AbortSignal) {
  for (const member of entries) {
    signal.throwIfAborted();
    const path = join(destination, member.path);
    const existing = await statIfPresent(path);
    if (!existing) continue;
    if (!member.directory) throw new Error(`Le chemin existe déjà dans le dépôt (${member.path}).`);
    await checkFolder(path, existing);
  }

  const created: Created[] = [];
  try {
    for (const member of entries) {
      signal.throwIfAborted();
      const path = join(destination, member.path);
      const parent = dirname(path);
      await checkFolder(parent, await lstat(parent));
      if (member.directory) {
        const existing = await statIfPresent(path);
        if (existing) {
          await checkFolder(path, existing);
          continue;
        }
        await mkdir(path);
      } else {
        await copyFile(join(source, member.path), path, constants.COPYFILE_EXCL);
      }
      created.push({ path, directory: member.directory, stats: await lstat(path) });
    }
  } catch (error) {
    try {
      await rollback(created);
    } catch (rollbackError) {
      throw new Error(`Import interrompu et nettoyage incomplet. ${(rollbackError as Error).message}`);
    }
    throw error;
  }
}

export async function importChallengeArchive(repo: string, source: Source, signal: AbortSignal) {
  const git = await connectGit(resolve(repo));
  const worktree = await git.worktreeRoot();
  if (!worktree) throw new Error('Choisis un dépôt avec un répertoire de travail.');
  const destination = await realpath(worktree);
  const temp = await mkdtemp(join(tmpdir(), 'agentic-challenge-import-'));
  try {
    const archive = join(temp, 'archive.zip');
    const staged = join(temp, 'staged');
    const transfer = 'url' in source ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : signal;
    const stream = 'url' in source ? await download(source.url, transfer) : source.stream;
    await pipeline(limitArchive(stream), createWriteStream(archive, { flags: 'wx' }), { signal: transfer });
    const { source: files, entries } = payload(staged, await extract(archive, staged, signal));
    if (!entries.some(entry => !entry.directory)) throw new Error('L’archive ne contient aucun fichier.');
    await install(files, destination, entries, signal);
    return { git, destination };
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
      console.warn('Impossible de nettoyer le dossier temporaire de l’import.', error);
    });
  }
}
