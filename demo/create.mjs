import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await mkdtemp(join(tmpdir(), 'agentic-house-puzzle-'));
const repo = join(root, 'repository');
const manifest = fileURLToPath(new URL('./house-puzzle.json', import.meta.url));
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
Object.assign(env, {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null'
});
const git = (...args) => execFileSync('git', [
  '-c', 'user.name=House Puzzle Fixture',
  '-c', 'user.email=house-puzzle@example.invalid',
  '-c', `core.hooksPath=${join(root, 'no-hooks')}`,
  '-c', 'commit.gpgSign=false', '-C', repo, ...args
], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

const copy = (worktree, name, variation = name) => copyFile(
  new URL(`./pieces/${variation}.svg`, import.meta.url),
  join(worktree, 'src', 'pieces', `${name}.svg`)
);

try {
  await mkdir(join(repo, 'src', 'pieces'), { recursive: true });
  git('init', '-b', 'integration/house-puzzle');
  await copy(repo, 'terrain');
  await copy(repo, 'walls');
  await copy(repo, 'roof', 'roof-integrated');
  git('add', '--', 'src/pieces');
  git('commit', '-m', 'House Puzzle demonstration fixture');
  const worktrees = {};
  for (const part of ['setting', 'walls', 'roof', 'openings']) {
    worktrees[part] = join(root, 'worktrees', part);
    git('worktree', 'add', '-b', `feature/${part}`, worktrees[part]);
  }
  await copy(worktrees.setting, 'sun');
  await copy(worktrees.roof, 'roof');
  await copy(worktrees.openings, 'openings');
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ root, repo, manifest, worktrees }));
  } else {
    console.log('House Puzzle · fixture de démonstration');
    console.log(`npm start -- --repo "${repo}" --manifest "${manifest}"`);
    console.log(`SVG de travail à modifier : "${join(worktrees.roof, 'src', 'pieces', 'roof.svg')}"`);
    console.log(`Répertoire temporaire : "${root}"`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
