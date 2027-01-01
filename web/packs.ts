export type Chunk = [bytes: number, digest: string];

export interface Shell {
  key: string;
  files: [path: string, bytes: number, hash: string][];
}

export interface Pack extends Shell {
  chunks: Record<string, Chunk[]>;
  remote: Record<string, string>;
}

export interface Inventory {
  phonon: Pack;
  pdf: Pack;
  runtime: Pack;
}
