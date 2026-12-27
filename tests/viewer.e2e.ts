import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { createDemo, fixtureGit } from './demo.js';
import { makeZip } from './zip.js';

let fixture: ReturnType<typeof createDemo>;
let server: ChildProcess | undefined;

async function launch(port = '0', args = ['--repo', fixture.repo, '--manifest', fixture.manifest]): Promise<string> {
  const child = spawn(process.execPath, [
    'dist/server/cli.js', '--port', port, ...args
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  server = child;
  return new Promise((resolve, reject) => {
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const url = output.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (url) resolve(url[0]);
    });
    child.stderr.on('data', chunk => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('exit', code => reject(new Error(`Viewer arrêté (${code})\n${output}`)));
  });
}

async function stop() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const close = once(server, 'close');
  server.kill();
  await close;
}

test.beforeEach(() => { fixture = createDemo(); });
test.afterEach(async () => {
  await stop();
  if (fixture) await rm(fixture.root, { recursive: true, force: true });
});

test('configure et change le challenge depuis le navigateur, avec un manifeste par défaut ou choisi', async ({ page, request }) => {
  const url = await launch('0', []);
  await page.goto(url);
  const dialog = page.getByRole('dialog', { name: 'Configurer un challenge' });
  const repository = dialog.getByLabel('Dossier du dépôt Git ou du worktree');
  const browse = dialog.getByRole('button', { name: 'Parcourir…' });
  const submit = dialog.getByRole('button', { name: 'Ouvrir le challenge' });
  const file = dialog.getByLabel('Manifeste JSON');
  await expect(dialog).toBeVisible();
  expect((await request.post(url + '/configuration', {
    headers: { Origin: 'https://example.invalid' },
    data: { repo: fixture.worktrees.roof }
  })).status()).toBe(403);
  expect((await request.post(url + '/configuration/browse', {
    headers: { Origin: 'https://example.invalid' }
  })).status()).toBe(403);

  const sample = JSON.parse(await readFile(fixture.manifest, 'utf8'));
  const worktree = fixture.worktrees.roof;
  await writeFile(join(worktree, 'agentic-challenge.json'), JSON.stringify({ ...sample, name: 'Manifeste du worktree' }));
  let pickerResult = 204;
  await page.route('**/configuration/browse', async route => {
    expect(route.request().method()).toBe('POST');
    if (pickerResult === 204) await route.fulfill({ status: 204 });
    else if (pickerResult === 503) await route.fulfill({ status: 503, json: { message: 'Sélecteur indisponible.' } });
    else await route.fulfill({ status: 200, json: { directory: join(worktree, 'src') } });
  });
  await browse.click();
  await expect(browse).toBeEnabled();
  await expect(repository).toHaveValue('.');
  pickerResult = 503;
  await browse.click();
  await expect(dialog.getByRole('alert')).toHaveText('Sélecteur indisponible.');
  await expect(repository).toBeEditable();
  pickerResult = 200;
  await browse.click();
  await expect(repository).toHaveValue(join(worktree, 'src'));
  await submit.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Manifeste du worktree' })).toBeVisible();

  await page.getByRole('button', { name: 'Configurer le challenge' }).click();
  await expect(repository).toHaveValue(join(worktree, 'src'));
  await repository.fill(fixture.repo);
  await submit.click();
  await expect(dialog.getByRole('alert')).toContainText('Aucun agentic-challenge.json');
  await file.setInputFiles({
    name: 'challenge.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...sample, name: 'Manifeste choisi' }))
  });
  await submit.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Manifeste choisi' })).toBeVisible();
  await expect(page.getByLabel('5 pièces disponibles sur 5')).toBeVisible();
  expect(page.url()).toBe(url + '/');
});

test('démarre un challenge à partir d’un ZIP local ou d’une URL', async ({ page, request }) => {
  const url = await launch('0', []);
  const manifest = JSON.parse(await readFile(fixture.manifest, 'utf8'));
  const local = await makeZip([
    { path: 'agentic-challenge.json', text: JSON.stringify({ ...manifest, name: 'Challenge importé' }) },
    { path: 'ressources/local.txt', text: 'Archive locale' }
  ]);
  const remote = await makeZip([{ path: 'ressources/distant.txt', text: 'Archive téléchargée' }]);
  const downloads = createServer((req, res) => {
    if (req.url === '/download') res.writeHead(302, { Location: '/challenge.zip' }).end();
    else res.writeHead(200, { 'Content-Type': 'application/zip' }).end(remote);
  });
  await new Promise<void>(resolve => downloads.listen(0, '127.0.0.1', resolve));
  try {
    await page.goto(url);
    const dialog = page.getByRole('dialog', { name: 'Configurer un challenge' });
    const start = dialog.getByRole('radio', { name: 'Démarrer un nouveau challenge' });
    const repository = dialog.getByLabel('Dossier du dépôt Git ou du worktree');
    const submit = dialog.getByRole('button', { name: 'Démarrer le challenge' });
    const localFile = dialog.getByLabel('Archive ZIP locale');
    const archiveUrl = dialog.getByLabel('Ou URL de l’archive ZIP');

    expect((await request.post(url + '/configuration/import', {
      headers: { Origin: 'https://example.invalid' },
      data: { repo: fixture.repo, url: 'https://example.invalid/challenge.zip' }
    })).status()).toBe(403);
    await start.check();
    await expect(repository).toHaveValue('');
    await repository.fill(fixture.repo);
    await localFile.setInputFiles({ name: 'challenge.zip', mimeType: 'application/zip', buffer: local });
    await submit.click();
    await expect(page.getByRole('heading', { name: 'Challenge importé' })).toBeVisible();
    expect(await readFile(join(fixture.repo, 'ressources', 'local.txt'), 'utf8')).toBe('Archive locale');

    await page.getByRole('button', { name: 'Configurer le challenge' }).click();
    await start.check();
    await repository.fill(fixture.worktrees.roof);
    await archiveUrl.fill(`http://127.0.0.1:${(downloads.address() as AddressInfo).port}/download`);
    await submit.click();
    await expect(dialog.getByRole('status')).toContainText('Archive extraite');
    await expect(dialog.getByRole('radio', { name: 'Ouvrir un challenge en cours' })).toBeChecked();
    expect(await readFile(join(fixture.worktrees.roof, 'ressources', 'distant.txt'), 'utf8')).toBe('Archive téléchargée');
    await dialog.getByLabel('Manifeste JSON').setInputFiles(fixture.manifest);
    await dialog.getByRole('button', { name: 'Ouvrir le challenge' }).click();
    await expect(page.getByRole('heading', { name: 'House Puzzle' })).toBeVisible();
  } finally {
    downloads.close();
    downloads.closeAllConnections();
  }
});

test('superpose les pièces et rafraîchit indépendamment les couches, y compris après reconnexion', async ({ page }) => {
  const url = await launch();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  const live = page.getByRole('region', { name: 'Live Workspace' });
  const integrated = page.getByRole('region', { name: 'Integrated Result' });
  const liveRoof = live.locator('.layer[data-piece="roof"] img');
  const integratedRoof = integrated.locator('.layer[data-piece="roof"] img');
  const integratedWall = integrated.locator('.layer[data-piece="walls"] img');
  const roofRow = live.locator('li[data-piece="roof"]');

  await expect(page.getByRole('heading', { name: 'House Puzzle' })).toBeVisible();
  await expect(page).toHaveTitle('House Puzzle · Agentic Challenges Live Viewer');
  await expect(page.getByRole('link', { name: 'Agentic Challenges Live Viewer' })).toBeVisible();
  await expect(live.getByLabel('5 pièces disponibles sur 5')).toBeVisible();
  await expect(integrated.getByLabel('3 pièces intégrées sur 5')).toBeVisible();
  await expect(page.locator('#revision')).toHaveAttribute('title', /^[a-f0-9]{40,64}$/);
  expect(await live.locator('.layer').evaluateAll(layers => layers.map(layer => (layer as HTMLElement).dataset.piece)))
    .toEqual(['terrain', 'sun', 'walls', 'roof', 'openings']);
  await expect.poll(() => liveRoof.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await expect.poll(() => integratedRoof.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  const workingImage = await liveRoof.getAttribute('src');
  const baselineImage = await integratedRoof.getAttribute('src');
  expect(workingImage).not.toBe(baselineImage);
  const unchangedWall = await integratedWall.elementHandle();
  const file = join(fixture.worktrees.roof, 'src', 'pieces', 'roof.svg');
  const roof = await readFile(file, 'utf8');

  await writeFile(file, roof.replace('#285752', '#111aaa'));
  await expect(liveRoof).not.toHaveAttribute('src', workingImage!);
  await expect(integratedRoof).toHaveAttribute('src', baselineImage!);
  expect(await integratedWall.evaluate((wall, before) => wall === before, unchangedWall)).toBe(true);

  await writeFile(file, '<svg');
  await expect(roofRow.getByText('Invalide')).toBeVisible();
  await expect(liveRoof).toHaveCount(0);
  await rm(file);
  await expect(roofRow.getByText('Manquante')).toBeVisible();
  await expect(roofRow.getByText('Version intégrée affichée')).toBeVisible();
  await expect(liveRoof).toHaveAttribute('src', baselineImage!);

  const committedFile = join(fixture.repo, 'src', 'pieces', 'roof.svg');
  const baseline = await readFile(committedFile, 'utf8');
  await writeFile(committedFile, baseline.replace('#7e6450', '#982d59'));
  fixtureGit(fixture, fixture.repo, 'add', 'src/pieces/roof.svg');
  fixtureGit(fixture, fixture.repo, 'commit', '-m', 'Integrate roof in browser test');
  const revision = fixtureGit(fixture, fixture.repo, 'rev-parse', 'HEAD').trim();
  await expect(page.locator('#revision')).toHaveAttribute('title', revision);
  await expect(integratedRoof).not.toHaveAttribute('src', baselineImage!);
  await expect(liveRoof).toHaveAttribute('src', (await integratedRoof.getAttribute('src'))!);

  await stop();
  await expect(page.getByText('Dernier état reçu.', { exact: false })).toBeVisible();
  await writeFile(file, roof);
  await launch(new URL(url).port);
  await expect(page.getByText('Connecté', { exact: true })).toBeVisible();
  await expect(liveRoof).toHaveAttribute('src', workingImage!);
  await expect(page.getByText('Dernier état reçu.', { exact: false })).toBeHidden();
  expect(errors).toEqual([]);
});

test('adapte les panneaux à un écran étroit et sert les SVG avec une politique restrictive', async ({ page, request }) => {
  const url = await launch();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  const live = page.getByRole('region', { name: 'Live Workspace' });
  const integrated = page.getByRole('region', { name: 'Integrated Result' });
  await expect(live.getByLabel('5 pièces disponibles sur 5')).toBeVisible();
  const first = (await live.boundingBox())!;
  const second = (await integrated.boundingBox())!;
  expect(second.y).toBeGreaterThan(first.y + first.height);
  expect(second.x).toBe(first.x);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  const img = await live.locator('.layer[data-piece="roof"] img').getAttribute('src');
  const svg = await request.get(url + img);
  expect(svg.headers()['content-security-policy']).toContain("default-src 'none'; sandbox");
  expect(svg.headers()['cross-origin-resource-policy']).toBe('same-origin');
  expect(await svg.text()).toContain('<svg');
  expect((await request.get(url + '/package.json')).status()).toBe(404);
  expect((await request.get(url, { headers: { Host: 'example.invalid' } })).status()).toBe(403);
});

test('charge 5 000 pièces et reçoit une mise à jour volumineuse sur la même connexion', async ({ page }) => {
  const manifest = JSON.parse(await readFile(fixture.manifest, 'utf8'));
  const manifestPath = join(fixture.root, 'large-challenge.json');
  manifest.pieces = Array.from({ length: 5_000 }, (_, index) => ({
    id: `piece-${index}`, name: `Pièce ${index}`, layer: index, branch: 'feature/roof',
    path: index < 2_500 ? `src/pieces/expected-layer-${index}.svg` : 'src/pieces/roof.svg'
  }));
  await writeFile(manifestPath, JSON.stringify(manifest));
  fixture.manifest = manifestPath;
  const url = await launch();
  let eventConnections = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/events') eventConnections++;
  });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const live = page.getByRole('region', { name: 'Live Workspace' });
  const integrated = page.getByRole('region', { name: 'Integrated Result' });
  await expect(live.getByLabel('2500 pièces disponibles sur 5000')).toBeVisible({ timeout: 15_000 });
  await expect(integrated.getByLabel('2500 pièces intégrées sur 5000')).toBeVisible();
  const selector = '.layer[data-piece="piece-4999"] img';
  const liveImage = live.locator(selector);
  const integratedImage = integrated.locator(selector);
  const previous = await liveImage.getAttribute('src');
  const baseline = await integratedImage.getAttribute('src');
  const file = join(fixture.worktrees.roof, 'src', 'pieces', 'roof.svg');
  const roof = await readFile(file, 'utf8');
  await writeFile(file, roof.replace('#285752', '#111aaa'));
  await expect(liveImage).not.toHaveAttribute('src', previous!, { timeout: 15_000 });
  await expect(integratedImage).toHaveAttribute('src', baseline!);
  expect(eventConnections).toBe(1);
});
