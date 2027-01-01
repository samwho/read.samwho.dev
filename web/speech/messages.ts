import type { WorkerResult } from "../types.ts";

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
