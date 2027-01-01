import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

interface Crate {
  name: string;
  version: string;
  manifest_path: string;
  license: string;
  source: string | null;
}

// Run after wasm-pack so Cargo already has the exact sources it just built.
function extractorCrates(): Crate[] {
  const metadata = execFileSync(
    "cargo",
    [
      "metadata",
      "--format-version=1",
      "--offline",
      "--locked",
      "--manifest-path=extractor/Cargo.toml",
      "--filter-platform=wasm32-unknown-unknown",
    ],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  return JSON.parse(metadata).packages;
}

export function writeNotices() {
  const sections = [
    "Read aloud · read.samwho.dev\n\n" + readFileSync("LICENSE", "utf8"),
    readFileSync("THIRD_PARTY.md", "utf8"),
  ];
  // These notices and source links are tied to specific upstream releases.
  for (const [name, expected] of Object.entries({
    "@breezystack/lamejs": "1.2.7",
    "onnxruntime-web": "1.24.3",
  })) {
    const { version } = JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8"));
    if (version !== expected) throw new Error(`Update third-party notices for ${name} ${version}`);
  }
  // Many crates ship identical licence files. Print each text once, including
  // all the package names and any separate copyright or data notices.
  const texts = new Map<string, string[]>();
  function include(label: string, path: string) {
    const text = readFileSync(path, "utf8").trim();
    const names = texts.get(text) ?? [];
    names.push(label);
    texts.set(text, names);
  }

  for (const file of readdirSync("licenses").sort()) include(file, join("licenses", file));
  for (const name of [
    "lit",
    "lit-element",
    "lit-html",
    "@lit/reactive-element",
    "pdfjs-dist",
    "@breezystack/lamejs",
  ]) {
    const dir = join("node_modules", name);
    const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    include(`${name} ${version}`, join(dir, "LICENSE"));
  }
  include("Phonon", "vendor/phonon/NOTICE");
  include("Phonon · Apache-2.0", "vendor/phonon/LICENSE");

  const sources = ["HTML extractor dependencies and corresponding source"];
  const crates = extractorCrates();
  for (const crate of crates) {
    if (!crate.source) continue; // The reader's own extractor.
    const { name, version, license } = crate;
    const label = `${name} ${version}`;
    sources.push(
      `${label} (${license}) https://crates.io/api/v1/crates/${name}/${version}/download`,
    );
    const dir = dirname(crate.manifest_path);
    const files = readdirSync(dir).filter((file) =>
      /^(LICENSE|COPYRIGHT|NOTICE|COPYING)/.test(file),
    );
    // These two crates declare their licence but omit its text from the archive.
    if (name === "mac" && license === "MIT/Apache-2.0") include(label, "vendor/phonon/LICENSE");
    else if (name === "selectors" && license === "MPL-2.0") {
      const css = crates.find((pkg) => pkg.name === "cssparser")!;
      include(label, join(dirname(css.manifest_path), "LICENSE"));
    } else if (!files.length) throw new Error(`Check missing licence for ${label}`);
    for (const file of files.sort()) include(`${label} · ${file}`, join(dir, file));
  }
  sections.push(sources.join("\n"));
  for (const [text, names] of texts) sections.push(names.join("\n") + "\n\n" + text);
  writeFileSync("public/third-party.txt", sections.join("\n\n---\n\n") + "\n");
}
