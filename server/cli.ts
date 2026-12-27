import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectGit } from './git.js';
import { serve } from './http.js';
import { parseManifest } from './manifest.js';
import { createMonitor } from './monitor.js';

const usage = 'npm start -- --repo <dépôt Git> --manifest <challenge.json> [--port 4173]';

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string' },
      manifest: { type: 'string' },
      port: { type: 'string', default: '4173' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!values.repo || !values.manifest) throw new Error(usage);
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port < 0 || port > 65535) throw new Error('Port invalide.');
  const manifest = parseManifest(JSON.parse(await readFile(resolve(values.manifest), 'utf8')));
  const git = await connectGit(resolve(values.repo));
  const viewer = await serve({
    manifest, monitor: createMonitor(git, manifest), port,
    webRoot: fileURLToPath(new URL('../web/', import.meta.url))
  });
  console.log(`Agentic Challenges Live Viewer · ${viewer.url}`);
  process.once('SIGINT', () => viewer.close());
  process.once('SIGTERM', () => viewer.close());
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
