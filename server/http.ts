import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { MAX_CONFIGURATION_BYTES } from '../shared/model.js';
import type { Manifest } from '../shared/model.js';
import { DefaultManifestError, selectConfiguration } from './configuration.js';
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

async function readSelection(req: IncomingMessage) {
  if (Number(req.headers['content-length']) > MAX_CONFIGURATION_BYTES) throw new ConfigurationTooLarge();
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_CONFIGURATION_BYTES) throw new ConfigurationTooLarge();
    chunks.push(chunk);
  }
  let selection: { repo?: unknown; manifestText?: unknown } | null;
  try {
    selection = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('La configuration doit être un objet JSON valide.');
  }
  if (typeof selection?.repo !== 'string' || !selection.repo.trim() || selection.repo.includes('\0')) {
    throw new Error('Indique le chemin du dépôt ou du worktree.');
  }
  if (selection.manifestText !== undefined && typeof selection.manifestText !== 'string') {
    throw new Error('Sélectionne un manifeste JSON.');
  }
  return { repo: selection.repo, manifestText: selection.manifestText };
}

function configurationError(res: ServerResponse, status: number, message: string, manifestRequired = false) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    .end(JSON.stringify({ message, manifestRequired }));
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
    if ((path === '/configuration' || path === '/configuration/browse') && req.method === 'POST') {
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
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
              .end(JSON.stringify({ directory }));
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
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
        configurationError(res, 415, 'La configuration doit être envoyée en JSON.');
        return;
      }
      if (configuring) {
        configurationError(res, 409, 'Une configuration est déjà en cours.');
        return;
      }
      configuring = true;
      try {
        const selection = await readSelection(req);
        const next = await prepareScene(await selectConfiguration(selection));
        if (stopped) return;
        scene = next;
        broadcast(snapshot(next));
        res.writeHead(204).end();
      } catch (error) {
        req.resume();
        if (error instanceof ConfigurationTooLarge) {
          configurationError(res, 413, 'La configuration est trop volumineuse.');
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
