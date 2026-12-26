import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

type Demo = { root: string; repo: string; manifest: string; worktrees: Record<string, string> };

export function createDemo(): Demo {
  const json = execFileSync(process.execPath, ['demo/create.mjs', '--json'], { encoding: 'utf8' });
  return JSON.parse(json) as Demo;
}

export function fixtureGit(demo: Demo, cwd: string, ...args: string[]) {
  return execFileSync('git', [
    '-c', 'user.name=Viewer Test',
    '-c', 'user.email=viewer@example.invalid',
    '-c', `core.hooksPath=${join(demo.root, 'no-hooks')}`,
    '-c', 'commit.gpgSign=false', '-C', cwd, ...args
  ], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  });
}
