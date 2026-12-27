import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { MAX_ARCHIVE_BYTES, MAX_CONFIGURATION_BYTES } from '../shared/model.js';
import type { Manifest } from '../shared/model.js';
import { ArchiveTooLarge, importChallengeArchive } from './challenge-archive.js';
import { DefaultManifestError, selectConfiguration, selectManifest } from './configuration.js';
import { pickFolder } from './folder-picker.js';
import { createMonitor } from './monitor.js';

type Configuration = Awaited<ReturnType<typeof selectConfiguration>>;
type Scene = { manifest: Manifest; monitor: ReturnType<typeof createMonitor>; repositoryPath: string };

const securityHeaders = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff'
};

function event(name: string, value: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`;
}

function snapshot({ manifest, monitor, repositoryPath }: Scene): string {
  return event('snapshot', {
    repositoryPath,
    name: manifest.name,
    viewBox: manifest.viewBox,
    integrationRef: manifest.integrationRef,
    pieces: manifest.pieces.map(({ id, name, branch }) => ({ id, name, branch })),
    snapshot: monitor.snapshot
  });
}

async function prepareScene({ git, manifest }: Configuration): Promise<Scene> {
  const monitor = createMonitor(git, manifest);
  await monitor.scan();
  return { manifest, monitor, repositoryPath: git.repositoryPath };
}

class ConfigurationTooLarge extends Error {}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(req.headers['content-length']) > MAX_CONFIGURATION_BYTES) throw new ConfigurationTooLarge();
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_CONFIGURATION_BYTES) throw new ConfigurationTooLarge();
    chunks.push(chunk);
  }
  let contents: unknown;
  try {
    contents = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('La configuration doit être un objet JSON valide.');
  }
  if (!contents || typeof contents !== 'object' || Array.isArray(contents)) {
    throw new Error('La configuration doit être un objet JSON.');
  }
  return contents as Record<string, unknown>;
}

function repository(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error('Indique le chemin du dépôt ou du worktree.');
  }
  return value;
}

async function readImport(req: IncomingMessage, contentType: string | undefined, signal: AbortSignal) {
  if (contentType === 'application/json') {
    const selection = await readJson(req);
    if (typeof selection.url !== 'string' || !selection.url.trim()) {
      throw new Error('Indique l’URL de l’archive ZIP.');
    }
    return importChallengeArchive(repository(selection.repo), { url: selection.url.trim() }, signal);
  }
  if (Number(req.headers['content-length']) > MAX_ARCHIVE_BYTES) throw new ArchiveTooLarge();
  const header = req.headers['x-repository-path'];
  let path: string;
  try {
    path = typeof header === 'string' ? decodeURIComponent(header) : '';
  } catch {
    throw new Error('Le chemin du dépôt est invalide.');
  }
  const stream = req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>;
  return importChallengeArchive(repository(path), { stream }, signal);
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
}

function configurationError(res: ServerResponse, status: number, message: string, manifestRequired = false) {
  json(res, status, { message, manifestRequired });
}

export async function serve(options: {
  configuration?: Configuration;
  initialPrompt?: { repo: string; message: string };
  webRoot: string;
  port: number;
}) {
  const { webRoot } = options;
  const clients = new Set<ServerResponse>();
  const html = await readFile(join(webRoot, 'index.html'));
  let scene = options.configuration ? await prepareScene(options.configuration) : undefined;
  let configuring = false;
  let browsing = false;

  let port = options.port;
  const server = createServer(async (req, res) => {
    for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
    res.setHeader('Cache-Control', 'no-store');
    const host = req.headers.host;
    const defaultHost = port === 80 && (host === '127.0.0.1' || host === 'localhost');
    if (!defaultHost && host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      res.writeHead(403).end();
      return;
    }
    const path = req.url;
    if ((path === '/configuration' || path === '/configuration/browse' || path === '/configuration/import') && req.method === 'POST') {
      if (req.headers.origin !== `http://${host}`) {
        configurationError(res, 403, 'Cette configuration doit être envoyée depuis le Viewer.');
        return;
      }
      if (path === '/configuration/browse') {
        if (browsing) {
          configurationError(res, 409, 'Un sélecteur de dossiers est déjà ouvert.');
          return;
        }
        browsing = true;
        const abort = new AbortController();
        res.once('close', () => abort.abort());
        try {
          const directory = await pickFolder(scene?.repositoryPath ?? options.initialPrompt?.repo ?? '.', abort.signal);
          if (res.destroyed) return;
          if (directory) {
            json(res, 200, { directory });
          } else {
            res.writeHead(204).end();
          }
        } catch (error) {
          if (!res.destroyed) configurationError(res, 503, (error as Error).message);
        } finally {
          browsing = false;
        }
        return;
      }
      const importing = path === '/configuration/import';
      const contentType = req.headers['content-type']?.split(';')[0];
      if (contentType !== 'application/json' && !(importing && contentType === 'application/zip')) {
        configurationError(res, 415, importing ? 'Choisis une archive ZIP ou indique son URL.' :
          'La configuration doit être envoyée en JSON.');
        return;
      }
      if (configuring) {
        configurationError(res, 409, 'Une configuration est déjà en cours.');
        return;
      }
      configuring = true;
      const abort = new AbortController();
      res.once('close', () => abort.abort());
      try {
        let next: Scene;
        if (importing) {
          const { git, destination } = await readImport(req, contentType, abort.signal);
          try {
            next = await prepareScene({ git, manifest: await selectManifest(git) });
          } catch (error) {
            if (!(error instanceof DefaultManifestError)) throw error;
            if (!res.destroyed) json(res, 200, { repositoryPath: destination, manifestRequired: true });
            return;
          }
        } else {
          const selection = await readJson(req);
          if (selection.manifestText !== undefined && typeof selection.manifestText !== 'string') {
            throw new Error('Sélectionne un manifeste JSON.');
          }
          next = await prepareScene(await selectConfiguration({
            repo: repository(selection.repo), manifestText: selection.manifestText
          }));
        }
        if (stopped || res.destroyed) return;
        scene = next;
        broadcast(snapshot(next));
        res.writeHead(204).end();
      } catch (error) {
        req.resume();
        if (res.destroyed) return;
        if (error instanceof ConfigurationTooLarge || error instanceof ArchiveTooLarge) {
          configurationError(res, 413, error instanceof ArchiveTooLarge ? error.message :
            'La configuration est trop volumineuse.');
        } else {
          configurationError(res, 422, (error as Error).message, error instanceof DefaultManifestError);
        }
      } finally {
        configuring = false;
      }
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end();
      return;
    }
    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    } else if (path === '/events') {
      if (clients.size >= 24) {
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
      clients.add(res);
      res.on('close', () => { clients.delete(res); });
      res.write('retry: 1000\n\n' + (scene ? snapshot(scene) : event('configuration-required', options.initialPrompt ?? {})));
    } else if (path && /^\/pieces\/[a-f0-9]{64}\.svg$/.test(path)) {
      const svg = scene?.monitor.getAsset(path);
      if (!svg) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' }).end(svg);
    } else if (path && /^\/assets\/[\w-]+\.(?:css|js)$/.test(path)) {
      const asset = await readFile(join(webRoot, path)).catch(() => undefined);
      if (!asset) {
        res.writeHead(404).end();
        return;
      }
      const type = path.endsWith('.js') ? 'text/javascript' : 'text/css';
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(asset);
    } else {
      res.writeHead(404).end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', resolve);
  });
  port = (server.address() as AddressInfo).port;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  function broadcast(message: string, heartbeat = false) {
    for (const client of clients) {
      // A large event can exceed the high-water mark even on a healthy connection.
      if (!client.writableNeedDrain) client.write(message);
      else if (!heartbeat) client.destroy();
    }
  }
  async function poll() {
    const current = scene;
    try {
      const update = await current?.monitor.scan();
      if (update && current === scene) broadcast(event('update', update));
    } catch (error) {
      console.error('Échec de l’actualisation du Viewer.', error);
      if (current === scene) for (const client of clients) client.destroy();
    } finally {
      if (!stopped) timer = setTimeout(poll, 1000);
    }
  }
  timer = setTimeout(poll, 1000);
  const heartbeat = setInterval(() => broadcast(': heartbeat\n\n', true), 15_000);
  return {
    url: `http://127.0.0.1:${port}`,
    close() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      server.close();
      server.closeAllConnections();
    }
  };
}
