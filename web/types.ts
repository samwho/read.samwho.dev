export interface Metadata {
  title: string;
  hostname?: string;
  author?: string;
  artwork?: Promise<string | undefined>;
}

export interface Article extends Metadata {
  icons?: { urls: string[]; relay: boolean };
  text: string;
}

export interface Passage {
  text: string;
  paragraph: number;
  words: { value: string; start: number; sentence: number }[];
}

// HTML extraction can return a null title. The importer normalises it before rendering.
export interface ExtractedArticle {
  title?: string | null;
  author?: string | null;
  icons?: string[];
  text: string;
}

export type ExtractRequest = { bytes: Uint8Array<ArrayBuffer>; url?: string };
export type WorkerResult<T> = T | { error: string };
export type ExtractResult = WorkerResult<ExtractedArticle>;
export type LayoutResult = WorkerResult<{ boxes: Float32Array }>;
export type SplitResult = WorkerResult<{ parts: Passage[] }>;

export type Report = (message: string) => void;
export type DownloadProgress = (
  label: string,
  bytes: number,
  total: number,
  phase?: string,
) => void;

export interface SpeechRequest {
  voiceId: string;
  text: string;
  cpuOnly: boolean;
  settings: { temperature?: number; seed?: number };
}

export interface SpeechClip {
  pcm: Float32Array;
  wordTimestamps: { text: string; start: number }[];
}

export type SpeechMessage =
  | SpeechClip
  | { generating: true; words: number }
  | { error: string; delegate?: string };

export interface EncodeRequest {
  blob: Blob;
  last: boolean;
}

export type EncodeResult = WorkerResult<{ bytes: ArrayBuffer; last: boolean }>;
