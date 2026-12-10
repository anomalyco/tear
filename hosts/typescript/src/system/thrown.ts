/**
 * What a host reports about an error the app threw: its message, prefixed with its type when
 * that says more than `Error` (`TypeError: boom`), and a few frames of its stack, so a failing
 * `start`, `act`, `observe` or `stop` shows where it threw without --host-stderr.
 *
 * Whatever was thrown, neither function throws: a value whose getters, `toString` or
 * `Symbol.toPrimitive` throw still gets a message.
 */

/** Frames kept: enough to find the line that threw, well within a reply's size limit. */
const MAX_FRAMES = 8;
/** Characters kept of one frame. */
const MAX_FRAME = 240;
/** Characters kept of a message: an app's megabyte message mustn't outgrow a frame. */
const MAX_MESSAGE = 4096;

/** What a thrown value that can't be read or turned into a string reports. */
const UNREADABLE = "[unstringifiable thrown value]";

/** The host packages' sources (`.../src/`): frames in them are tear's, not the app's. */
const OWN_DIRS = [
  "hosts/typescript/src/",
  "hosts/cloudflare/src/",
  "hosts/browser/src/",
  "@anomaly/tear-cloudflare/dist/",
  "@anomaly/tear-browser/dist/",
];
const OWN = safely(() => {
  const u = new URL("../", import.meta.url);
  const p = decodeURIComponent(u.pathname);
  return /^\/[A-Za-z]:\//.test(p) ? p.slice(1) : p;
}, "");
/** Runtimes' own frames: Bun's `(native:…)` and `(internal:…)`, Node's `(node:…)` and `node:internal`. */
export const RUNTIME = ["(native:", "(internal:", "(node:", "node:internal"];
/**
 * The module cache-buster of `cloudflare()` (`worker.ts?tear-isolate=<trial>.<isolate>.<gen>`) and
 * of Node `js()` hosts (`main.ts?v=1&tear-isolate=<trial>`): it counts the host process's trials,
 * so a frame keeping it would differ between hosts that ran different trials before (`--jobs`,
 * `--replay`, a respawned `--twice` host). First in a query with more after it, it leaves the `?`;
 * anywhere else it goes with its `?` or `&`. The app's own parameters and fragment stay.
 */
const CACHE_BUSTER_FIRST = /\?tear-isolate=[^&#:)\s]*&/g;
const CACHE_BUSTER = /[?&]tear-isolate=[^&#:)\s]*/g;

/** `text` (a stack frame, a URL) without tear's module cache-buster. */
export function withoutCacheBuster(text: string): string {
  return text.replace(CACHE_BUSTER_FIRST, "?").replace(CACHE_BUSTER, "");
}

function safely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * `text` in at most `max` UTF-16 code units, well-formed: a lone surrogate the app's text held
 * becomes U+FFFD, and a cut never splits a surrogate pair (the reply is JSON, and tear rejects a
 * lone surrogate there as a malformed frame).
 */
function cap(text: string, max: number): string {
  if (max <= 0) return "";
  const clean = (text as string & { toWellFormed(): string }).toWellFormed();
  if (clean.length <= max) return clean;
  let end = max - 1;
  const last = clean.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return clean.slice(0, end) + "…";
}

/** `v` as a string: `String(v)`, else its JSON, else a placeholder; never throws. */
function stringOf(v: unknown): string {
  if (typeof v === "string") return v;
  const s = safely(() => String(v), undefined);
  if (typeof s === "string") return s;
  const j = safely(() => JSON.stringify(v), undefined);
  return typeof j === "string" ? j : UNREADABLE;
}

/**
 * The message of what was thrown, at most `MAX_MESSAGE` characters: `TypeError: boom` (a plain
 * `Error`'s message alone, an `Error` with no message its name), or the value as a string.
 */
export function thrownMessage(err: unknown): string {
  if (!safely(() => err instanceof Error, false)) return cap(stringOf(err), MAX_MESSAGE);
  const e = err as Error;
  const rawName = safely(() => e.name as unknown, undefined);
  const name = typeof rawName === "string" ? rawName : "";
  const rawMessage = safely(() => e.message as unknown, undefined);
  const message = rawMessage === undefined || rawMessage === null ? "" : stringOf(rawMessage);
  let text: string;
  if (message === "") text = name === "" ? "Error" : name;
  else text = name === "" || name === "Error" ? message : `${name}: ${message}`;
  return cap(text, MAX_MESSAGE);
}

function own(frame: string): boolean {
  const f = frame.replace(/\\/g, "/");
  return (OWN !== "" && f.includes(OWN)) || OWN_DIRS.some((d) => f.includes(d)) || RUNTIME.some((r) => f.includes(r));
}

/**
 * A few frames of `err`'s stack, one per line
 * (`at start (/app/host.ts:12:11)`): the app's frames, or tear's when there are no others.
 * `undefined` when there's no stack.
 */
export function thrownStack(err: unknown): string | undefined {
  if (!safely(() => err instanceof Error, false)) return undefined;
  const raw = safely(() => (err as Error).stack as unknown, undefined);
  const stack = typeof raw === "string" ? raw : "";
  const frames = stack
    .split("\n")
    .map((l) => withoutCacheBuster(l.trim()))
    // Frames with no file (Bun's `at <parse> (:0)` on a SyntaxError) say nothing.
    .filter((l) => l.startsWith("at ") && !/\(:\d*\)$/.test(l));
  if (frames.length === 0) return undefined;
  const app = frames.filter((f) => !own(f));
  const kept = (app.length > 0 ? app : frames).slice(0, MAX_FRAMES);
  return kept.map((f) => cap(f, MAX_FRAME)).join("\n");
}
