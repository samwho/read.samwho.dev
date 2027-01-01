import { ReloadRequired } from "./packs.ts";

// Keep the operation with the failure. Several downloads can be saving different
// files at once, so the last progress update isn't necessarily the one that failed.
export class SetupError extends Error {
  constructor(
    message: string,
    readonly operation: string,
    cause?: unknown,
  ) {
    super(message, { cause });
  }
}

export async function attempt<T>(message: string, operation: string, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SetupError || error instanceof ReloadRequired) throw error;
    throw new SetupError(message, operation, error);
  }
}

// Only show a short browser error, never a stack or a signed download URL.
function reason(error: unknown) {
  if (!(error instanceof Error)) return "Unknown error";
  const message = error.message
    .replace(/\S*:\/\/\S+|\S*[?#]\S+/g, "[URL]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return message ? `${error.name}: ${message}` : error.name;
}

function browserVersion() {
  const ua = navigator.userAgent;
  const browser = ua.match(/(Edg|CriOS|FxiOS|Firefox|Chrome|Version)\/(\d+(?:\.\d+)?)/);
  if (!browser) return "";
  const name = browser[1] === "Version" && ua.includes("Safari/") ? "Safari" : browser[1];
  return `${name} ${browser[2]}`;
}

export function setupFailure(error: unknown, stage: string, elapsed: number, progress?: string) {
  const cause = error instanceof SetupError ? error.cause : error;
  const quota = cause instanceof Error && cause.name === "QuotaExceededError";
  const message = quota
    ? "Not enough space for offline files. Free some space and retry."
    : error instanceof SetupError || error instanceof ReloadRequired
      ? error.message
      : "Couldn’t finish setup. Retry, then refresh the page if it happens again.";
  const operation = error instanceof SetupError ? error.operation : stage.replace(/…$/, "");
  const detail = error instanceof ReloadRequired ? error.cause : cause;
  const build = new URL(import.meta.url).pathname.match(/\/app-([\w-]+)\.js$/)?.[1];
  const context = [
    progress,
    `${Math.round(elapsed / 1000)}s`,
    browserVersion(),
    build && `app ${build}`,
  ];
  const details = [
    operation,
    detail != null && reason(detail),
    context.filter(Boolean).join(" · "),
  ];
  return { message, details: details.filter(Boolean).join("\n") };
}
