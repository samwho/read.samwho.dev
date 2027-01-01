import { DEFAULT_MODEL, MODELS } from "../vendor/phonon/files.ts";
import { Tokenizer } from "../vendor/phonon/tokenizer.ts";
import { passages } from "./articles.ts";

import type { SplitResult } from "./types.ts";

declare const self: DedicatedWorkerGlobalScope;

// Run the real normalizer and tokenizer outside the UI thread. The service
// worker only serves the verified tokenizer already used by the speech model.
self.onmessage = async ({ data: text }: MessageEvent<string>) => {
  try {
    const name = MODELS[DEFAULT_MODEL].tokenizer.split("/").pop();
    const response = await fetch("./vendor/phonon/" + name);
    if (!response.ok) throw new Error("Couldn’t open the saved speech tokenizer.");
    const parts = passages(text, new Tokenizer(await response.json()));
    self.postMessage({ parts } satisfies SplitResult);
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
