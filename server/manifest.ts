import type { Manifest, Piece, ViewBox } from '../shared/model.js';

const number = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const MAX_PIECES = 5_000;

export function parseViewBox(value: string): ViewBox {
  const coordinates = value.trim().split(/(?:\s*,\s*|\s+)/);
  const values = coordinates.map(Number);
  if (coordinates.length !== 4 || coordinates.some(part => !number.test(part)) ||
      !values.every(Number.isFinite) || values[2] <= 0 || values[3] <= 0) {
    throw new Error('viewBox doit contenir quatre nombres, avec une largeur et une hauteur positives.');
  }
  return values as ViewBox;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Un objet JSON est attendu.');
  }
  return value as Record<string, unknown>;
}

function field(value: unknown, name: string, limit = 160): string {
  if (typeof value !== 'string' || value.length > limit || value.trim() !== value ||
      value.length === 0 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${name} est invalide.`);
  }
  return value;
}

function isRef(value: string): boolean {
  return !/[\s~^:?*\[\\\u007f]|\.\.|@\{/u.test(value) && !value.endsWith('.') &&
    value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export function isPortablePathSegment(part: string): boolean {
  return Boolean(part) && !/[\\:<>"|?*~\u0000-\u001f\u007f]|[. ]$/u.test(part) &&
    !/^(?:\.git|con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu.test(part);
}

export function piecePath(value: string): string[] {
  const segments = value.split('/');
  if (!/\.svg$/i.test(value) || !segments.every(isPortablePathSegment)) {
    throw new Error('Le chemin doit être un fichier SVG relatif, avec des segments portables.');
  }
  return segments;
}

export function parseManifest(input: unknown): Manifest {
  const value = object(input);
  const name = field(value.name, 'name');
  const viewBox = parseViewBox(field(value.viewBox, 'viewBox'));
  const integrationRef = field(value.integrationRef, 'integrationRef');
  if (!/^refs\/(heads|remotes|tags)\//.test(integrationRef) || !isRef(integrationRef)) {
    throw new Error('integrationRef doit être une référence Git complète (refs/heads/, refs/remotes/ ou refs/tags/).');
  }
  if (!Array.isArray(value.pieces) || value.pieces.length < 1 || value.pieces.length > MAX_PIECES) {
    throw new Error('Le manifeste doit définir entre 1 et 5 000 pièces.');
  }
  const ids = new Set<string>();
  const pieces = value.pieces.map((entry: unknown): Piece => {
    const piece = object(entry);
    const id = field(piece.id, 'pieces[].id', 48);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) || ids.has(id)) {
      throw new Error(`Identifiant de pièce invalide ou dupliqué (${id}).`);
    }
    ids.add(id);
    const branch = field(piece.branch, `${id}.branch`);
    if (!isRef(branch) || branch.startsWith('refs/') || branch.startsWith('-') || branch === '@') {
      throw new Error(`Branche locale invalide pour ${id}.`);
    }
    const path = field(piece.path, `${id}.path`, 512);
    piecePath(path);
    const layer = piece.layer;
    if (typeof layer !== 'number' || !Number.isSafeInteger(layer)) {
      throw new Error(`Le niveau de superposition de ${id} doit être un entier.`);
    }
    return { id, name: field(piece.name, `${id}.name`), branch, path, layer };
  });
  return { name, viewBox, integrationRef, pieces: pieces.sort((a, b) => a.layer - b.layer) };
}
