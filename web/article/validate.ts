export const maxCharacters = 100_000;

export function checkLength(length: number) {
  if (length > maxCharacters) throw new Error("Please keep articles under 100,000 characters.");
}

export function articleUrl(url: string) {
  // Infer HTTPS only for a bare domain, not relative paths or other schemes.
  const address = url.replace(/^\/\//, "");
  if (/^[^/:?#\s]+\.[^/:?#\s]+/.test(address)) url = "https://" + address;
  if (!/^https?:\/\/\S+$/i.test(url) || !URL.canParse(url)) {
    throw new Error("Enter a valid URL, like samwho.dev/memory-allocation.");
  }
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password)
    throw new Error("Use a public HTTP or HTTPS link without credentials.");
  target.hash = "";
  return target;
}

export function publicLink(target: URL) {
  const name = target.hostname.replace(/\.+$/, "");
  const local = !name.includes(".") || /\.(localhost|local|internal)$|^[\d.]+$/.test(name);
  return !local && !target.port && target.href.length <= 4096;
}

// Unlike the editable URL field, a shared link can trigger a fetch without
// a click. Accept only one complete, public HTTP(S) article URL.
function validateSharedUrl(raw: string | null) {
  if (raw && /^https?:\/\/\S+$/i.test(raw) && URL.canParse(raw)) {
    const target = new URL(raw);
    target.hash = "";
    if (!target.username && !target.password && publicLink(target)) return target.href;
  }
  throw new Error("Share a single public HTTP or HTTPS article link.");
}

// Android often puts a shared URL in the text field. Only promote a
// standalone link; prose containing links must stay local like pasted text.
export function sharedInput(hash: string) {
  const params = new URLSearchParams(hash.slice(1));
  if (hash.startsWith("#url=")) {
    const url = validateSharedUrl(params.size === 1 ? params.get("url") : null);
    return { url, text: "" };
  }
  const text = params.get("text")?.trim();
  if (params.get("share-error") === "length" || (text?.length ?? 0) > maxCharacters)
    throw new Error("Please keep articles under 100,000 characters.");
  if (params.size !== 1 || !text) throw new Error("Share an article link or some text.");
  if (/^https?:\/\/\S+$/i.test(text)) return { url: validateSharedUrl(text), text: "" };
  return { url: "", text };
}
