import { resolve } from 'node:path';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DefaultManifestError, selectConfiguration, selectManifest } from './configuration.js';
import { connectGit } from './git.js';
import { serve } from './http.js';

const usage = 'npm start -- [--repo <dépôt Git>] [--manifest <challenge.json>] [--interactive] [--port 4173]';

function unquote(input: string): string {
  return input.trim().replace(/^(["'])(.*)\1$/, '$2');
}

async function configureInTerminal(repo?: string, manifestPath?: string) {
  const terminal = createInterface({ input: stdin, output: stdout, terminal: false });
  const abort = new AbortController();
  const cancel = () => terminal.close();
  process.once('SIGINT', cancel);
  terminal.on('close', () => abort.abort());
  async function askForPath<T>(question: string, select: (path: string) => Promise<T>, fallback = ''): Promise<T> {
    for (;;) {
      const answer = unquote(await terminal.question(question, { signal: abort.signal })) || fallback;
      if (!answer) continue;
      try {
        return await select(answer);
      } catch (error) {
        console.error((error as Error).message);
      }
    }
  }
  try {
    const git = repo !== undefined ? await connectGit(resolve(repo)) :
      await askForPath('Dossier du dépôt ou worktree [.] > ', path => connectGit(resolve(path)), '.');
    let manifest;
    try {
      manifest = await selectManifest(git, { manifestPath });
    } catch (error) {
      if (!(error instanceof DefaultManifestError)) throw error;
      console.error(error.message);
      manifest = await askForPath('Chemin du manifeste JSON > ', path => selectManifest(git, { manifestPath: path }));
    }
    return { git, manifest };
  } finally {
    process.off('SIGINT', cancel);
    terminal.close();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string' },
      manifest: { type: 'string' },
      port: { type: 'string', default: '4173' },
      interactive: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port < 0 || port > 65535) throw new Error('Port invalide.');
  let configuration;
  let initialPrompt;
  if (values.interactive) {
    if (!stdin.isTTY) throw new Error('Le mode interactif nécessite un terminal.');
    configuration = await configureInTerminal(values.repo, values.manifest);
  } else if (values.repo !== undefined) {
    try {
      configuration = await selectConfiguration({ repo: values.repo, manifestPath: values.manifest });
    } catch (error) {
      if (!(error instanceof DefaultManifestError)) throw error;
      initialPrompt = { repo: values.repo, message: error.message };
    }
  } else if (values.manifest !== undefined) {
    throw new Error('--manifest s’utilise avec --repo ou --interactive.');
  }
  const viewer = await serve({
    configuration, initialPrompt, port,
    webRoot: fileURLToPath(new URL('../web/', import.meta.url))
  });
  console.log(`Agentic Challenges Live Viewer · ${viewer.url}`);
  process.once('SIGINT', () => viewer.close());
  process.once('SIGTERM', () => viewer.close());
}

main().catch((error: Error) => {
  if (error.name === 'AbortError') return;
  console.error(error.message);
  process.exitCode = 1;
});
