/**
 * Virtual in-process `fs.watch`, `fs.watchFile`, `fs.unwatchFile`, and `fs.promises.watch` (T25).
 *
 * Gate-3 wall #4 (asynchronous kernel `inotify`/`FSEvents`/`ReadDirectoryChangesW` event coalescing
 * and warm `dataDir` wipe breaking OS watchers): fires deterministically on virtual `T` whenever
 * virtualized `fs` mutations touch a watched file or directory.
 */
import { EventEmitter } from "node:events";
import { basename, dirname, resolve as resolvePath, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { TearTimerHandle, TimeHandler } from "./hooks.ts";

interface VirtualWatcher {
  readonly targetPath: string;
  readonly recursive: boolean;
  readonly emitter: EventEmitter;
  readonly handler: TimeHandler;
  closed: boolean;
  detachAbort?: () => void;
}

interface VirtualStatWatcher {
  readonly targetPath: string;
  readonly handler: TimeHandler;
  readonly listeners: Set<(curr: unknown, prev: unknown) => void>;
  timer: TearTimerHandle | null;
  lastStat: unknown;
  closed: boolean;
}

const watchers = new Set<VirtualWatcher>();
const statWatchers = new Map<string, VirtualStatWatcher>();

function closeWatcher(w: VirtualWatcher): void {
  if (w.closed) return;
  w.closed = true;
  w.detachAbort?.();
  w.detachAbort = undefined;
  watchers.delete(w);
  w.emitter.removeAllListeners();
}

function closeStatWatcher(key: string, sw: VirtualStatWatcher): void {
  sw.closed = true;
  sw.timer?.close();
  sw.timer = null;
  sw.listeners.clear();
  statWatchers.delete(key);
}

/** Clears all virtual fs watchers (called when the last hook holder uninstalls). */
export function clearVirtualFsWatchers(): void {
  for (const w of [...watchers]) closeWatcher(w);
  for (const [k, sw] of [...statWatchers]) closeStatWatcher(k, sw);
}

/** Clears virtual fs watchers belonging to a specific `TimeHandler` (node purge). */
export function clearVirtualFsWatchersForHandler(handler: TimeHandler): void {
  for (const w of [...watchers]) if (w.handler === handler) closeWatcher(w);
  for (const [k, sw] of [...statWatchers]) if (sw.handler === handler) closeStatWatcher(k, sw);
}

/** Clears virtual fs watchers belonging to a specific runtime owner (trial reset / uninstall). */
export function clearVirtualFsWatchersForOwner(owner: object): void {
  for (const w of [...watchers]) if (w.handler.owner === owner) closeWatcher(w);
  for (const [k, sw] of [...statWatchers]) if (sw.handler.owner === owner) closeStatWatcher(k, sw);
}

function normalizePath(p: unknown): string | null {
  if (typeof p === "string") return resolvePath(p);
  if (p instanceof URL && p.protocol === "file:") return resolvePath(fileURLToPath(p));
  if (Buffer.isBuffer(p)) return resolvePath(p.toString("utf8"));
  return null;
}

/** Notifies matching virtual `fs.watch` watchers deterministically on virtual `T`. */
export function notifyVirtualFsMutation(pathArg: unknown, eventType: "change" | "rename" = "change"): void {
  if (watchers.size === 0) return;
  const full = normalizePath(pathArg);
  if (full === null) return;
  const name = basename(full);
  const parent = dirname(full);
  for (const w of watchers) {
    if (w.closed) continue;
    const exact = full === w.targetPath;
    const directChild = parent === w.targetPath;
    const descendant = w.recursive && full.startsWith(w.targetPath + sep);
    if (!exact && !directChild && !descendant) continue;
    const rel = exact ? name : full.slice(w.targetPath.length + 1);
    w.handler.timer(
      "immediate",
      () => {
        if (w.closed) return;
        w.emitter.emit("change", eventType, rel);
      },
      0,
      false,
      null,
    );
  }
}

export function createVirtualFsWatch(
  handler: TimeHandler,
  filename: unknown,
  options?: unknown,
  listener?: unknown,
): EventEmitter & { close(): void; ref(): unknown; unref(): unknown } {
  const opts = typeof options === "object" && options !== null ? (options as { recursive?: boolean; signal?: AbortSignal }) : {};
  const cb = typeof options === "function" ? (options as (...a: unknown[]) => void) : typeof listener === "function" ? (listener as (...a: unknown[]) => void) : undefined;
  const targetPath = normalizePath(filename) ?? resolvePath(String(filename));
  const emitter = new EventEmitter() as EventEmitter & { close(): void; ref(): unknown; unref(): unknown };
  const entry: VirtualWatcher = {
    targetPath,
    recursive: opts.recursive === true,
    emitter,
    handler,
    closed: false,
  };
  if (cb !== undefined) emitter.on("change", cb);
  watchers.add(entry);
  emitter.close = () => {
    if (entry.closed) return;
    entry.closed = true;
    entry.detachAbort?.();
    entry.detachAbort = undefined;
    watchers.delete(entry);
    emitter.emit("close");
  };
  emitter.ref = () => emitter;
  emitter.unref = () => emitter;
  if (opts.signal !== undefined) {
    const signal = opts.signal;
    if (signal.aborted) {
      emitter.close();
    } else {
      const onAbort = () => emitter.close();
      signal.addEventListener("abort", onAbort, { once: true });
      entry.detachAbort = () => signal.removeEventListener("abort", onAbort);
    }
  }
  return emitter;
}

export function createVirtualFsPromisesWatch(
  handler: TimeHandler,
  filename: unknown,
  options?: unknown,
): AsyncIterableIterator<{ eventType: string; filename: string | null }> {
  const opts = typeof options === "object" && options !== null ? (options as { signal?: AbortSignal }) : {};
  const queue: { eventType: string; filename: string | null }[] = [];
  const waiters: { resolve: (r: IteratorResult<{ eventType: string; filename: string | null }>) => void; reject: (e: unknown) => void }[] = [];
  let done = false;
  let abortError: unknown = null;
  let detachAbort: (() => void) | undefined;

  const watcher = createVirtualFsWatch(handler, filename, options, (eventType: unknown, fname: unknown) => {
    const item = { eventType: String(eventType), filename: fname == null ? null : String(fname) };
    const w = waiters.shift();
    if (w !== undefined) w.resolve({ value: item, done: false });
    else queue.push(item);
  });

  const finish = (err?: unknown) => {
    if (done) return;
    done = true;
    detachAbort?.();
    detachAbort = undefined;
    watcher.close();
    if (err !== undefined) abortError = err;
    for (const w of waiters.splice(0)) {
      if (err !== undefined) w.reject(err);
      else w.resolve({ value: undefined, done: true });
    }
  };

  if (opts.signal !== undefined) {
    const signal = opts.signal;
    const onAbort = () => finish(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
      detachAbort = () => signal.removeEventListener("abort", onAbort);
    }
  }

  const iter: AsyncIterableIterator<{ eventType: string; filename: string | null }> = {
    [Symbol.asyncIterator]() {
      return iter;
    },
    next() {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
      if (done) return abortError !== null ? Promise.reject(abortError) : Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
    return() {
      finish();
      return Promise.resolve({ value: undefined, done: true });
    },
  };
  return iter;
}

function safeStat(statSyncFn: (p: string) => unknown, p: string): { mtimeMs: number; size: number; exists: boolean; raw: unknown } {
  try {
    const st = statSyncFn(p) as { mtimeMs?: number; size?: number };
    return { mtimeMs: st.mtimeMs ?? 0, size: st.size ?? 0, exists: true, raw: st };
  } catch {
    return { mtimeMs: 0, size: 0, exists: false, raw: { mtimeMs: 0, size: 0, isFile: () => false, isDirectory: () => false } };
  }
}

export function createVirtualWatchFile(
  handler: TimeHandler,
  statSyncFn: (p: string) => unknown,
  filename: unknown,
  options?: unknown,
  listener?: unknown,
): void {
  const targetPath = normalizePath(filename) ?? resolvePath(String(filename));
  const opts = typeof options === "object" && options !== null ? (options as { interval?: number; persistent?: boolean }) : {};
  const cb = typeof options === "function" ? (options as (curr: unknown, prev: unknown) => void) : typeof listener === "function" ? (listener as (curr: unknown, prev: unknown) => void) : undefined;
  if (cb === undefined) throw new TypeError('The "listener" argument must be of type function');
  let entry = statWatchers.get(targetPath);
  if (entry === undefined) {
    const initial = safeStat(statSyncFn, targetPath);
    entry = {
      targetPath,
      handler,
      listeners: new Set(),
      timer: null,
      lastStat: initial,
      closed: false,
    };
    const interval = typeof opts.interval === "number" && Number.isFinite(opts.interval) ? Math.max(1, opts.interval) : 5007;
    const handle = handler.timer(
      "interval",
      () => {
        if (entry!.closed) return;
        const prev = entry!.lastStat as { mtimeMs: number; size: number; exists: boolean; raw: unknown };
        const curr = safeStat(statSyncFn, targetPath);
        if (curr.exists !== prev.exists || curr.size !== prev.size || curr.mtimeMs !== prev.mtimeMs) {
          entry!.lastStat = curr;
          for (const fn of [...entry!.listeners]) fn(curr.raw, prev.raw);
        }
      },
      interval,
      true,
    );
    if (opts.persistent === false) handle.unref?.();
    entry.timer = handle;
    statWatchers.set(targetPath, entry);
  }
  entry.listeners.add(cb);
}

export function removeVirtualUnwatchFile(filename: unknown, listener?: unknown): void {
  const targetPath = normalizePath(filename) ?? resolvePath(String(filename));
  const entry = statWatchers.get(targetPath);
  if (entry === undefined) return;
  if (typeof listener === "function") {
    entry.listeners.delete(listener as (curr: unknown, prev: unknown) => void);
    if (entry.listeners.size > 0) return;
  }
  closeStatWatcher(targetPath, entry);
}
