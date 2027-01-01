// Modified for read.samwho.dev: Keep only the multilingual 40M model.
import { hubFile, type ModelFiles as Checkpoint, type Align } from "./catalog";
export type { Align } from "./catalog";
export { CATALOG_URL, voiceUrl, MODEL_CACHE } from "./catalog";
export type ModelFiles = Checkpoint<Language>;
export const DEFAULT_MODEL = "phonon-40m-multilingual";
export type Language = "en" | "fr" | "de" | "es" | "pt";
export const DEFAULT_VOICE: Record<Language, string> = { en: "Delia", fr: "Augustin", de: "Mats", es: "Marcos", pt: "Davi" };

const FORTY_REPO = "blixt/phonon-40m-webgpu";
const FORTY_REVISION = "dde41aa27ed6bed7c874621d8b17e77dfece21bf";
const fortyM = (name: string, revision: string, languages: Language[], align: Align): ModelFiles => ({
  source: { repo: `gradium/${name}`, revision },
  weights: hubFile(FORTY_REPO, FORTY_REVISION, `${name}.int8.bin`),
  tokenizer: hubFile(FORTY_REPO, FORTY_REVISION, `${name}.tokenizer.5.0.0.json`),
  languages,
  license: "CC-BY-NC-4.0",
  align,
});

export const MODELS = {
  "phonon-40m-multilingual": fortyM("phonon-40m-multilingual", "1537ce46c64f42903e0d608b132ccb073dac46d2", ["en", "fr", "de", "es", "pt"], { layer: 4, head: 1, lag: 3 }),
} satisfies Record<string, ModelFiles>;
export type ModelId = keyof typeof MODELS;
