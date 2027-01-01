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

export type WorkerResult<T> = T | { error: string };
export type Report = (message: string) => void;

export const sampleRate = 24_000;
