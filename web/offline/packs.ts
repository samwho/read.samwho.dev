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

export const packCache = (pack: Pack) => "read-pack-" + pack.key;

export async function digest(data: BufferSource) {
  const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(sum, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Retrying the same assets won't repair a mismatched or missing shell.
export class ReloadRequired extends Error {}
