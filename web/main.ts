import './style.css';
import type { Manifest, PieceState, Snapshot, Update } from '../shared/model.js';

type DisplayPiece = Pick<Manifest['pieces'][number], 'id' | 'name' | 'branch'>;
type Initial = Pick<Manifest, 'name' | 'viewBox' | 'integrationRef'> & {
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
let configured = false;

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
events.addEventListener('snapshot', event => {
  const initial: Initial = JSON.parse(event.data);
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
  configured = true;
  offline.hidden = true;
  connection.dataset.state = 'online';
  connection.lastChild!.textContent = 'Connecté';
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
