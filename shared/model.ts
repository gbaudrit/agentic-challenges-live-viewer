export const MAX_CONFIGURATION_BYTES = 24 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MANIFEST_NAME = 'agentic-challenge.json';

export type ViewBox = [number, number, number, number];

export type Piece = {
  id: string;
  name: string;
  branch: string;
  path: string;
  layer: number;
};

export type Manifest = {
  name: string;
  viewBox: ViewBox;
  integrationRef: string;
  pieces: Piece[];
};

export type PieceStatus = 'available' | 'integrated' | 'missing' | 'invalid' | 'unavailable' | 'worktree-unavailable';

export type PieceState = {
  id: string;
  status: PieceStatus;
  detail?: string;
  image?: string;
  fallback?: true;
  head?: string;
};

export type Snapshot = {
  updatedAt: string;
  revision: string | null;
  liveIssue: string | null;
  integrationIssue: string | null;
  live: PieceState[];
  integrated: PieceState[];
};

export type Update = Omit<Snapshot, 'revision' | 'liveIssue' | 'integrationIssue'> &
  Partial<Pick<Snapshot, 'revision' | 'liveIssue' | 'integrationIssue'>>;
