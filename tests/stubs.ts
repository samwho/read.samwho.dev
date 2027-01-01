// Restore actual browser globals even when an assertion fails.
const originals = new Map<string, PropertyDescriptor | undefined>();
export function stub(name: "Worker" | "fetch" | "caches" | "location", value: unknown) {
  originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

export function restoreGlobals() {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  originals.clear();
}

export function recordFetch(
  respond: (url: string | URL, options: RequestInit) => Response | Promise<Response>,
) {
  const calls: [string | URL, RequestInit][] = [];
  stub("fetch", async (url: string | URL, options: RequestInit = {}) => {
    calls.push([url, options]);
    return respond(url, options);
  });
  return calls;
}
