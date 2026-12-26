import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Manifest } from '../shared/model.js';
import type { createMonitor } from './monitor.js';

const securityHeaders = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff'
};

function event(name: string, value: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(value)}\n\n`;
}

export async function serve(options: {
  manifest: Manifest;
  monitor: ReturnType<typeof createMonitor>;
  webRoot: string;
  port: number;
}) {
  const { manifest, monitor, webRoot } = options;
  const clients = new Set<ServerResponse>();
  const html = await readFile(join(webRoot, 'index.html'));
  await monitor.scan();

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
    if (req.method !== 'GET') {
      res.writeHead(405, { Allow: 'GET' }).end();
      return;
    }
    const path = req.url;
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
      res.write('retry: 1000\n\n' + event('snapshot', {
        name: manifest.name,
        viewBox: manifest.viewBox,
        integrationRef: manifest.integrationRef,
        pieces: manifest.pieces.map(({ id, name, branch }) => ({ id, name, branch })),
        snapshot: monitor.snapshot
      }));
    } else if (path && /^\/pieces\/[a-f0-9]{64}\.svg$/.test(path)) {
      const svg = monitor.getAsset(path);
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
    try {
      const update = await monitor.scan();
      if (update) broadcast(event('update', update));
    } catch (error) {
      console.error('Échec de l’actualisation du Viewer.', error);
      for (const client of clients) client.destroy();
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
