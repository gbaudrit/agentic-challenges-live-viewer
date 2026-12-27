import './style.css';
import { MAX_ARCHIVE_BYTES, MAX_CONFIGURATION_BYTES } from '../shared/model.js';
import type { Manifest, PieceState, Snapshot, Update } from '../shared/model.js';

type DisplayPiece = Pick<Manifest['pieces'][number], 'id' | 'name' | 'branch'>;
type Initial = Pick<Manifest, 'name' | 'viewBox' | 'integrationRef'> & {
  repositoryPath: string;
  pieces: DisplayPiece[];
  snapshot: Snapshot;
};

const labels = {
  available: 'Disponible',
  integrated: 'Intégrée',
  missing: 'Manquante',
  invalid: 'Invalide',
  unavailable: 'Indisponible',
  'worktree-unavailable': 'Worktree indisponible'
};

const element = <T extends HTMLElement = HTMLElement>(selector: string, from: ParentNode = document) =>
  from.querySelector<T>(selector)!;

const template = element<HTMLTemplateElement>('#piece-row');
const connection = element('#connection');
const offline = element('.offline');
const updated = element<HTMLTimeElement>('#updated-at');
const revision = element('#revision');
const viewer = element('#viewer');
const configuration = element<HTMLDialogElement>('#configuration');
const form = element<HTMLFormElement>('#configuration-form');
const mode = element<HTMLFieldSetElement>('#challenge-mode');
const openMode = element<HTMLInputElement>('#mode-open');
const startMode = element<HTMLInputElement>('#mode-start');
const openFields = element<HTMLFieldSetElement>('#open-fields');
const startFields = element<HTMLFieldSetElement>('#start-fields');
const archiveFile = element<HTMLInputElement>('#archive-file');
const archiveUrl = element<HTMLInputElement>('#archive-url');
const repoInput = element<HTMLInputElement>('#repository');
const browseRepository = element<HTMLButtonElement>('#browse-repository');
const manifestInput = element<HTMLInputElement>('#manifest-file');
const formError = element('#configuration-error');
const formStatus = element('#configuration-status');
const openConfiguration = element<HTMLButtonElement>('#open-configuration');
const cancelConfiguration = element<HTMLButtonElement>('#cancel-configuration');
const applyConfiguration = element<HTMLButtonElement>('#apply-configuration');
let configured = false;
let repositoryPath = '';
let pickedDirectory: string | undefined;
let folderRequest: AbortController | undefined;

function panel(id: 'live' | 'integrated') {
  const root = element(`#${id}`);
  const list = element('ul', root);
  const scene = element('.scene', root);
  const empty = element('.empty', root);
  const count = element('.count', root);
  const issue = element('.panel-issue', root);
  const rows = new Map<string, {
    row: HTMLElement;
    layer: HTMLElement;
    status: HTMLElement;
    detail: HTMLElement;
    fallback: HTMLElement;
    state?: PieceState;
  }>();

  return {
    init(pieces: DisplayPiece[], viewBox: Manifest['viewBox']) {
      list.replaceChildren();
      scene.replaceChildren();
      rows.clear();
      scene.style.aspectRatio = `${viewBox[2]} / ${viewBox[3]}`;
      for (const piece of pieces) {
        const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
        row.dataset.piece = piece.id;
        element('.piece-name', row).textContent = piece.name;
        element('.branch', row).textContent = piece.branch;
        const layer = document.createElement('div');
        layer.className = 'layer';
        layer.dataset.piece = piece.id;
        list.append(row);
        scene.append(layer);
        rows.set(piece.id, {
          row, layer, status: element('.status', row),
          detail: element('.detail', row), fallback: element('.fallback', row)
        });
      }
    },
    update(pieces: PieceState[], message?: string | null) {
      if (message !== undefined) {
        issue.textContent = message;
        issue.hidden = !message;
      }
      if (!pieces.length) return;
      for (const piece of pieces) {
        const view = rows.get(piece.id)!;
        view.status.dataset.status = piece.status;
        view.status.textContent = labels[piece.status];
        view.fallback.hidden = !piece.fallback;
        view.detail.textContent = piece.detail ?? '';
        view.detail.hidden = !piece.detail;
        view.row.title = piece.head ? `HEAD · ${piece.head}` : '';
        if (view.state?.image !== piece.image || view.layer.querySelector('img[data-failed]')) {
          view.layer.replaceChildren();
          if (piece.image) {
            const image = new Image();
            image.alt = '';
            image.draggable = false;
            image.addEventListener('error', () => { image.dataset.failed = ''; });
            image.src = piece.image;
            view.layer.append(image);
          }
        }
        view.state = piece;
      }
      const states = [...rows.values()].map(view => view.state);
      const ready = states.filter(state => state?.status === 'available' || state?.status === 'integrated').length;
      count.textContent = `${ready} / ${rows.size}`;
      count.setAttribute('aria-label', `${ready} pièces ${id === 'live' ? 'disponibles' : 'intégrées'} sur ${rows.size}`);
      empty.hidden = states.some(state => state?.image);
    }
  };
}

const live = panel('live');
const integrated = panel('integrated');
const events = new EventSource('/events');

function apply(update: Snapshot | Update) {
  live.update(update.live, update.liveIssue);
  integrated.update(update.integrated, update.integrationIssue);
  if (update.revision !== undefined) {
    revision.textContent = update.revision ? `Commit ${update.revision.slice(0, 12)}` : 'Commit indisponible';
    revision.title = update.revision ?? '';
  }
  updated.dateTime = update.updatedAt;
  updated.title = new Date(update.updatedAt).toLocaleString('fr-FR');
  updated.textContent = new Date(update.updatedAt).toLocaleTimeString('fr-FR');
}

let definition = '';
function showMode() {
  openFields.hidden = openFields.disabled = startMode.checked;
  startFields.hidden = startFields.disabled = !startMode.checked;
  applyConfiguration.textContent = startMode.checked ? 'Démarrer le challenge' : 'Ouvrir le challenge';
}

function showConfiguration(message = '') {
  formError.textContent = message;
  formError.hidden = !message;
  formStatus.hidden = true;
  cancelConfiguration.hidden = !configured;
  if (!configuration.open) configuration.showModal();
}

function connected() {
  offline.hidden = true;
  connection.dataset.state = 'online';
  connection.lastChild!.textContent = 'Connecté';
}

openConfiguration.addEventListener('click', () => {
  repoInput.value = repositoryPath;
  openMode.checked = true;
  showMode();
  showConfiguration();
});
mode.addEventListener('change', () => {
  if (startMode.checked && (repoInput.value === '.' || repoInput.value === repositoryPath)) {
    repoInput.value = '';
  }
  formError.hidden = true;
  formStatus.hidden = true;
  showMode();
});
archiveFile.addEventListener('change', () => {
  if (archiveFile.files?.length) archiveUrl.value = '';
});
archiveUrl.addEventListener('input', () => {
  if (archiveUrl.value.trim()) archiveFile.value = '';
});
cancelConfiguration.addEventListener('click', () => configuration.close());
configuration.addEventListener('cancel', event => {
  if (!configured || (applyConfiguration.disabled && !folderRequest)) event.preventDefault();
});
configuration.addEventListener('close', () => folderRequest?.abort());
browseRepository.addEventListener('click', async () => {
  const request = new AbortController();
  folderRequest = request;
  formError.hidden = true;
  browseRepository.disabled = true;
  applyConfiguration.disabled = true;
  try {
    const response = await fetch('/configuration/browse', { method: 'POST', signal: request.signal });
    if (response.status === 204) return;
    const result = await response.json();
    if (!response.ok) throw new Error(result.message);
    pickedDirectory = result.directory;
    repoInput.value = result.directory;
    repoInput.focus();
  } catch (error) {
    if (!request.signal.aborted) {
      formError.textContent = (error as Error).message;
      formError.hidden = false;
    }
  } finally {
    folderRequest = undefined;
    browseRepository.disabled = false;
    applyConfiguration.disabled = false;
  }
});
function postSelection(path: string, data: unknown) {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
}

async function submitConfiguration(repo: string, importing: boolean) {
  if (importing) {
    const file = archiveFile.files?.[0];
    if (file) {
      if (file.size > MAX_ARCHIVE_BYTES) throw new Error('L’archive dépasse 256 Mio.');
      return fetch('/configuration/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip', 'X-Repository-Path': encodeURIComponent(repo) },
        body: file
      });
    }
    if (!archiveUrl.value.trim()) throw new Error('Choisis une archive ZIP locale ou indique son URL.');
    return postSelection('/configuration/import', { repo, url: archiveUrl.value.trim() });
  }
  const file = manifestInput.files?.[0];
  if (file && file.size > MAX_CONFIGURATION_BYTES) throw new Error('Le manifeste est trop volumineux.');
  return postSelection('/configuration', { repo, manifestText: file ? await file.text() : undefined });
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (applyConfiguration.disabled) return;
  const importing = startMode.checked;
  formError.hidden = true;
  formStatus.hidden = true;
  mode.disabled = true;
  applyConfiguration.disabled = true;
  browseRepository.disabled = true;
  applyConfiguration.textContent = importing ? 'Importation…' : 'Ouverture…';
  cancelConfiguration.disabled = true;
  try {
    const path = repoInput.value;
    const repo = path === pickedDirectory || path === repositoryPath ? path : path.trim().replace(/^(["'])(.*)\1$/, '$2');
    const response = await submitConfiguration(repo, importing);
    if (!response.ok) {
      const { message, manifestRequired } = await response.json();
      if (manifestRequired) manifestInput.focus();
      throw new Error(message);
    }
    archiveFile.value = '';
    archiveUrl.value = '';
    manifestInput.value = '';
    if (importing && response.status === 200) {
      const { repositoryPath: destination, manifestRequired } = await response.json();
      if (manifestRequired) {
        pickedDirectory = destination;
        repoInput.value = destination;
        openMode.checked = true;
        showMode();
        formStatus.textContent = 'Archive extraite. Choisis un manifeste JSON pour ouvrir le challenge.';
        formStatus.hidden = false;
        manifestInput.focus();
        return;
      }
    }
    configuration.close();
  } catch (error) {
    formError.textContent = (error as Error).message;
    formError.hidden = false;
  } finally {
    applyConfiguration.disabled = false;
    browseRepository.disabled = false;
    mode.disabled = false;
    cancelConfiguration.disabled = false;
    showMode();
  }
});

events.addEventListener('configuration-required', event => {
  const prompt: { repo?: string; message?: string } = JSON.parse(event.data);
  connected();
  configured = false;
  viewer.hidden = true;
  openConfiguration.hidden = true;
  if (!configuration.open && prompt.repo) repoInput.value = prompt.repo;
  showConfiguration(prompt.message);
});

events.addEventListener('snapshot', event => {
  const initial: Initial = JSON.parse(event.data);
  repositoryPath = initial.repositoryPath;
  const key = JSON.stringify([initial.name, initial.viewBox, initial.integrationRef, initial.pieces]);
  if (key !== definition) {
    definition = key;
    document.title = `${initial.name} · Agentic Challenges Live Viewer`;
    element('#challenge-name').textContent = initial.name;
    element('#integration-ref').textContent = initial.integrationRef;
    element('#integration-ref').title = initial.integrationRef;
    element('#live .coordinates').textContent = `viewBox ${initial.viewBox.join(' ')}`;
    live.init(initial.pieces, initial.viewBox);
    integrated.init(initial.pieces, initial.viewBox);
  }
  apply(initial.snapshot);
  if (!configured) configuration.close();
  configured = true;
  viewer.hidden = false;
  openConfiguration.hidden = false;
  connected();
});
events.addEventListener('update', event => apply(JSON.parse(event.data) as Update));
events.onerror = () => {
  connection.dataset.state = 'offline';
  connection.lastChild!.textContent = 'Reconnexion…';
  offline.hidden = !configured;
};

const fullscreen = element<HTMLButtonElement>('#fullscreen');
fullscreen.hidden = !document.fullscreenEnabled;
fullscreen.addEventListener('click', () => {
  const action = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  void action.catch(() => { fullscreen.setAttribute('title', 'Plein écran indisponible'); });
});
document.addEventListener('fullscreenchange', () => {
  fullscreen.setAttribute('aria-pressed', String(Boolean(document.fullscreenElement)));
  element('span', fullscreen).textContent = document.fullscreenElement ? 'Quitter le plein écran' : 'Plein écran';
});
