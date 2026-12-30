import { thrownCauses, withCauses } from "@tear/host/system";

/** A position in a source file, as Bun's build and transpiler errors carry it. */
interface ErrorPosition {
  file?: string;
  line?: number;
  column?: number;
}

/** One error's message, with its position (`file:line:column: message`) when it has one. */
function positioned(e: unknown): string {
  if (typeof e !== "object" || e === null) return String(e);
  const { message, position } = e as { message?: unknown; position?: ErrorPosition | null };
  const text = typeof message === "string" ? message : String(e);
  return position?.file ? `${position.file}:${position.line ?? 0}:${position.column ?? 0}: ${text}` : text;
}

/** One diagnostic or error, positioned, followed by its own `cause` chain. */
function withOwnCauses(e: unknown): string {
  return positioned(e) + thrownCauses(e);
}

/** Decodes valid `%XX` sequences while leaving stray `%` characters intact. */
function decodePercent(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
}

/** Extracts the file path from a JS/V8/JSC stack frame line, stripping line/column and query/fragment. */
function frameLocation(frame: string): string {
  const trimmed = frame.trim();
  const atParen = /^at\s+.*?\s+\((.+)\)$/.exec(trimmed);
  let loc = atParen ? atParen[1]! : trimmed.replace(/^at\s+/, "");
  if (!atParen && !trimmed.startsWith("at ")) {
    const atSign = loc.indexOf("@");
    if (atSign >= 0) loc = loc.slice(atSign + 1);
  }
  loc = loc.replace(/:\d+(?::\d+)?$/, "");
  loc = loc.startsWith("file://") ? loc.replace(/[?#].*$/, "") : loc.replace(/\?.*$/, "");
  return loc;
}

/** Normalizes a filesystem path or `file:` URL to forward slashes (and lowercase on Windows paths). */
function normalizePath(raw: string, caseInsensitive: boolean): string {
  let text = raw;
  if (text.startsWith("file://")) {
    text = decodePercent(text);
    if (/^file:\/\/\/[A-Za-z]:/.test(text)) text = text.slice("file:///".length);
    else if (text.startsWith("file:///")) text = text.slice("file://".length);
    else text = text.slice("file:".length); // file://server/share -> //server/share
  }
  text = text.replaceAll("\\", "/");
  return caseInsensitive ? text.toLowerCase() : text;
}

/**
 * The lines of `stack` that aren't in `dir` or below it. On Windows a frame can name one file as
 * `C:\app\a.ts`, `c:/app/a.ts` or `file:///C:/app/a.ts`, so both are normalized to `/` (and
 * compared case-insensitively for Windows drive and UNC paths).
 */
export function framesOutside(dir: string, stack: string): string[] {
  const dirSlashed = dir.replaceAll("\\", "/");
  const isWindows = /^[A-Za-z]:\//.test(dirSlashed) || dirSlashed.startsWith("//");
  const inside = normalizePath(dir, isWindows).replace(/\/+$/, "") + "/";
  return stack.split("\n").filter((frame) => frame !== "" && !normalizePath(frameLocation(frame), isWindows).startsWith(inside));
}

/**
 * What went wrong, in full: Bun's build and transpiler fail with an `AggregateError` ("Bundle
 * failed") whose message hides the diagnostics, so each one is listed with its position, a
 * build result's logs are read when it reports `success: false`, and each error, diagnostic and
 * log entry is followed by its `cause` chain.
 */
export function formatError(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const errors = (err as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) return errors.map(withOwnCauses).join("\n") + thrownCauses(err);
    const result = err as { success?: unknown; logs?: unknown };
    if (result.success === false && Array.isArray(result.logs)) return result.logs.map(withOwnCauses).join("\n");
    if (err instanceof Error) {
      const pos = positioned(err);
      return withCauses(pos === err.message ? err.message : pos, err);
    }
  }
  return String(err);
}
