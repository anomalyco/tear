/**
 * The one global hook table every adapter shares (plan §8). `builtins()`, `effect()` (pure or
 * `patchBuiltins`) and the `js()` platform all install the same wrappers over the same globals,
 * so they compose in any combination (`js({ runtime: effect() })`, `js({ runtime: builtins() })`,
 * `effectHost({ runtime: effect({ patchBuiltins: true }) })`) without fighting over
 * `globalThis.fetch`, `Date`, `setTimeout` or `WebSocket`.
 *
 * Each wrapper asks two questions when it's called:
 *
 * - **Who owns time?** The current {@link TimeHandler}, set by the runtime adapter whose node is
 *   running. A `watch` handler (pure `effect()`) makes a direct call an escape: it's recorded with
 *   its call site and throws `unhooked-time` / `unhooked-traffic`. A `patch` handler
 *   (`builtins()`, `effect({ patchBuiltins: true })`) serves the call from the node's virtual
 *   clock, timers and seeded streams.
 * - **Who owns the network?** The current {@link NetTarget}, set by the platform adapter whose
 *   node is running (`js()`): client traffic (`fetch`, `WebSocket`, `XMLHttpRequest`,
 *   `node:http(s)` requests) becomes switch messages, servers (`Bun.serve`,
 *   `http.createServer().listen()`) are captured as the node's inbound side, and every other way
 *   out (raw sockets, processes, workers, `Bun.$`) fails as `unhooked-traffic`.
 *
 * With neither set (between trials, or tear's own machinery) every wrapper is the original. While
 * a platform has a trial open but isn't running (between its node's turns), the network wrappers
 * refuse instead: traffic there fails as `unhooked-traffic`, never reaching the real network.
 *
 * The wrappers are installed when the first holder (a runtime or platform with a trial open)
 * takes the table, saving every descriptor they replace, and restored when the last one lets go.
 * Built-in modules (`node:crypto`, `node:http`, `node:fs`, …) are different: Bun freezes
 * a built-in's ESM namespace at its first import, so they're wrapped once per process before the
 * app loads ({@link wrapBuiltins}) and pass through while no handler is set.
 */
import { EventEmitter, getEventListeners } from "node:events";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { urlToHttpOptions } from "node:url";
import { types } from "node:util";
import { SystemFailure } from "./contract.ts";
import { libuvErrno } from "./errno.ts";
import { nodeLoader, setDeterministicRuntimeActive, syncBuiltinESMExports } from "./runtime-state.ts";
import { raw, stashInternal } from "./raw.ts";
import { installIntlWatchHooks, rawReflectApply, rawWeakMapDelete, rawWeakMapGet, rawWeakMapSet } from "./intl-watch.ts";
import { RUNTIME, withoutCacheBuster } from "./thrown.ts";
import { normalizeSignal } from "./signals.ts";
import { capturedDetLibPath, hideShmEnv, isRing1Active, restoreShmEnv, tearShm } from "./tear-shm.ts";
import { INSTANCE, type SocketArguments, TearBunClientWebSocket, TearClientWebSocket, WsSocket, socketArguments } from "../js/ws.ts";
import { captureContext, isGateBypassed, withoutGate } from "../builtins/async-boundary.ts";
import {
  clearVirtualFsWatchers,
  clearVirtualFsWatchersForHandler,
  clearVirtualFsWatchersForOwner,
  createVirtualFsPromisesWatch,
  createVirtualFsWatch,
  createVirtualWatchFile,
  notifyVirtualFsMutation,
  removeVirtualUnwatchFile,
} from "./fs-watch.ts";

export { withoutGate };

/** The async spawn APIs a platform may route through the switch (`js({ spawn })`). */
export type SpawnApi = "Bun.spawn" | "node:child_process spawn" | "node:child_process exec" | "node:child_process execFile";

export type UUID = `${string}-${string}-${string}-${string}-${string}`;

export type TimerKind = "timeout" | "interval" | "immediate" | "macrotask" | "sleep" | "abort-timeout";

export type EscapeKind = "unhooked-time" | "unhooked-traffic";

/** A direct call to a watched global while a watching node ran. */
export interface Escape {
  readonly kind: EscapeKind;
  /** The global, as called: `Date.now()`, `fetch(http://elsewhere.test/)`, … */
  readonly api: string;
  /** The first stack frame outside tear's hooks (`at handler (app/server.ts:12:5)`). */
  readonly site: string;
}

/** A virtual timer handle a handler returned: the clear functions close it. */
export interface TearTimerHandle {
  readonly tearTimer: true;
  close(): unknown;
  ref?(): unknown;
  unref?(): unknown;
}

/** What the time and randomness globals go to while a node runs. */
export interface TimeHandler {
  readonly mode: "watch" | "patch";
  /** The runtime that set the handler: its uninstall clears it. */
  readonly owner: object;
  /** Watch mode: records the escape (the wrapper then throws). */
  escape(escape: Escape): void;
  /** Watch mode: authorizes internal Ring-1 CLOCK_REALTIME reads (e.g. Intl init, SQLite open). */
  authorizedRealtimeClock?(delta: bigint): void;
  /** Watch mode: authorizes internal Ring-1 RNG draws (e.g. SQLite sqlite3Prng init on DB open). */
  authorizedRand?(delta: bigint): void;
  /** Records an uncaught synchronous error thrown inside a queueMicrotask callback. */
  onMicrotaskError?(err: unknown): void;
  // Patch mode: the node's clock, timers and seeded streams.
  /** Virtual now, Unix-epoch nanoseconds. */
  nowNs(): bigint;
  /** Where `performance.now()`, `process.hrtime` and `Bun.nanoseconds()` count from. */
  readonly originNs: bigint;
  /** Registers a virtual timer; `delayMs <= 0` is due now (drained within the turn). */
  timer(kind: TimerKind, fn: () => void, delayMs: number, repeat: boolean, queue?: object | null): TearTimerHandle;
  /** Clears a timer by numeric id; `false` if it isn't one of this handler's. */
  clear(handle: unknown): boolean;
  random(): number;
  fill(bytes: Uint8Array): void;
  uuid(): UUID;
  uuidV7(unixMs: number): Uint8Array;
  /** Where `fetch` goes when no platform routes it (an `effectHost` mixed host's switch). */
  fetch?(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /**
   * Local OS I/O in flight (`node:fs`, `node:fs/promises`, `Bun.file`, `Bun.write`,
   * `crypto.subtle`): drained before quiet.
   */
  localIo?(work: Promise<unknown>): void;
  /**
   * Pre-execution async boundary gate (`builtins()` only, when `--schedule` is active).
   * Never set by `effect()` so `EffectHostScheduler.drainLocalIo()` can never deadlock.
   */
  gateAsync?<T>(label: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** The node's name: its `process.pid` derives from it in a process that isn't a named host. */
  readonly node?: string;
  /**
   * `crypto.subtle` calls that draw OS entropy tear can't seed (`generateKey`, ECDSA signatures,
   * …) are escapes: recorded, and the call rejects (`effect()`, pure or mixed).
   */
  readonly refuseUnseeded?: boolean;
}

/** What the network globals go to while a platform's node runs. */
export interface NetTarget {
  /** The platform that set the target: its uninstall clears it. */
  readonly owner: object;
  /** The node the target runs, if it has one yet (for `process.pid` while it boots). */
  currentNode?(): string | null;
  fetch(input: Request | string | URL, init: RequestInit | undefined): Promise<Response>;
  /** `Bun.serve(options)`: registers the node's inbound side and returns a stand-in server. */
  captureServe(options: unknown): unknown;
  /** The engine whose `WebSocket` global the node has; without one, the runtime's. */
  engine?(): "bun" | "node";
  /** `new WebSocket()`, its arguments read: an in-band client socket, or throws an escape. */
  webSocket?(asked: SocketArguments): object;
  /** `node:http(s)` `request`/`get`: an in-band `ClientRequest`, or throws an escape. */
  httpRequest?(module: "node:http" | "node:https", get: boolean, args: unknown[], defaultAgent?: unknown): unknown;
  /** `node:http(s)` `createServer`: a stand-in server whose `listen` binds nothing. */
  httpServer?(module: "node:http" | "node:https", args: unknown[]): unknown;
  /** The `ws` package's `WebSocketServer`: a stand-in taking the node's `ws-open`s. */
  wsServer?(args: unknown[]): object;
  /** The `ws` package's `WebSocket` client: in-band, or throws an escape. */
  wsClient?(args: unknown[]): object;
  /**
   * An async subprocess (`Bun.spawn`, `node:child_process` `spawn`/`exec`/`execFile`) as a request
   * to the node's spawn service through the switch; absent when the platform has none (it escapes).
   */
  spawn?(api: SpawnApi, args: unknown[], destination: string): unknown;
  /**
   * `process.kill(pid, signal)` on one of the trial's subprocesses, by its PID or `-pid` (its
   * process group), with the signal's name: `true` once handled (`null`, signal 0, only checks
   * it's running), an `ESRCH` error
   * thrown for one that already exited, `false` for any other PID.
   */
  killProcess?(pid: number, signal: string | null): boolean;
  /** Records an escape on the running node (it fails the request) and returns the error to throw. */
  escape(api: string, destination: string): SystemFailure;
  /**
   * Records traffic its node's code started while none of its requests ran (a leaked callback, a
   * late `import()`), to fail its next request, and returns the error to throw.
   */
  outOfTurn?(api: string, destination: string): SystemFailure;
}

export interface HookOptions {
  /** "escape" (default, existing behavior) throws SystemFailure("unhooked-traffic"); "ring1" delegates network/child_process to Ring 0/1 natively. */
  trafficPolicy?: "escape" | "ring1";
  /** When true, allows node:vm Script/runInContext in patch mode (needed by Jest jest-runtime lazy module loading). Default false. */
  allowVmRealms?: boolean;
  /** When true, allows process.dlopen in patch mode (needed for .node N-API addons). Default false. */
  allowNativeAddons?: boolean;
  /** When true, performance.now/timeOrigin/process.hrtime/process.uptime/os.uptime use c.nowNs() - c.originNs even when Ring 1 is active (for 0-based per-test monotonic origin while Ring-1 mono_base_ns stays non-decreasing). Default false. */
  perTrialMonotonicOrigin?: boolean;
}

interface Saved {
  readonly target: object;
  readonly key: PropertyKey;
  readonly descriptor: PropertyDescriptor | undefined;
}

interface HookState {
  /** The handler of the node running (a runtime's `run`, or `builtins()`'s entered node). */
  active: TimeHandler | null;
  /** Patch mode outside any run: a mixed host's handler for plain callbacks between requests. */
  fallback: TimeHandler | null;
  net: NetTarget | null;
  readonly holders: Set<object>;
  /** Per-holder hook options registered via `installHooks(holder, opts)`. */
  readonly holderOptions: Map<object, HookOptions>;
  /** The platforms holding the table (each has a trial open), running or not. */
  readonly targets: Set<NetTarget>;
  /** What the installed wrappers replaced, in install order; `null` while not installed. */
  saved: Saved[] | null;
  builtinsWrapped: boolean;
  /**
   * Descriptors the app opened with `node:fs` while the table was installed: only operations on
   * these count as local I/O (another descriptor may be a pipe or tear's own channel).
   */
  readonly appFds: Set<number>;
}

function state(): HookState {
  return stashInternal<HookState>("system/hooks", () => ({
    active: null,
    fallback: null,
    net: null,
    holders: new Set(),
    holderOptions: new Map(),
    targets: new Set(),
    saved: null,
    builtinsWrapped: false,
    appFds: new Set(),
  }));
}

function hasRing1TrafficPolicy(): boolean {
  const s = state();
  if (s.net !== null || s.targets.size > 0) return false;
  for (const o of s.holderOptions.values()) if (o.trafficPolicy === "ring1") return true;
  return false;
}

function hasAllowVmRealms(): boolean {
  for (const o of state().holderOptions.values()) if (o.allowVmRealms === true) return true;
  return false;
}

function hasAllowNativeAddons(): boolean {
  for (const o of state().holderOptions.values()) if (o.allowNativeAddons === true) return true;
  return false;
}

function hasPerTrialMonotonicOrigin(): boolean {
  for (const o of state().holderOptions.values()) if (o.perTrialMonotonicOrigin === true) return true;
  return false;
}

// ---------------------------------------------------------------------------------------------
// Holders and handlers

/** Takes a hold on the table for `holder`, installing the wrappers if nobody held them. */
export function installHooks(holder: object, opts?: HookOptions): void {
  wrapBuiltins();
  const s = state();
  s.holders.add(holder);
  if (opts !== undefined) s.holderOptions.set(holder, opts);
  else s.holderOptions.delete(holder);
  if (s.saved === null) {
    hideShmEnv();
    s.saved = install(s);
  }
  setDeterministicRuntimeActive(true);
}

/**
 * Takes a hold on the table for platform `t` with a trial open. It's the network target only
 * while it runs (`withNetTarget`); between its requests, traffic fails as out of turn.
 */
export function installNetHooks(t: NetTarget): void {
  installHooks(t);
  state().targets.add(t);
}

/**
 * Lets go of `holder`'s hold and clears the handlers and target it set. The last holder restores
 * every replaced descriptor, in reverse install order.
 */
export function uninstallHooks(holder: object): void {
  const s = state();
  if (s.active?.owner === holder) s.active = null;
  if (s.fallback?.owner === holder) s.fallback = null;
  if (s.net?.owner === holder) s.net = null;
  s.targets.delete(holder as NetTarget);
  s.holderOptions.delete(holder);
  clearStateForOwner(holder);
  if (!s.holders.delete(holder) || s.holders.size > 0) return;
  s.active = null;
  s.fallback = null;
  s.net = null;
  const saved = s.saved ?? [];
  s.saved = null;
  try {
    restoreAll(saved);
  } finally {
    syncBuiltinESMExports();
    s.appFds.clear();
    clearVirtualFsWatchers();
    clearPinnedWeakRefs();
    clearVirtualAtomicsWaiters();
    restoreShmEnv();
    setDeterministicRuntimeActive(false);
  }
}

/** Whether any holder has the wrappers installed. */
export function hooksInstalled(): boolean {
  return state().saved !== null;
}

/** Whether `holder` holds the table. */
export function holdsHooks(holder: object): boolean {
  return state().holders.has(holder);
}

/** Makes `h` the current handler until another is set (`builtins()` entering a node). */
export function setTimeHandler(h: TimeHandler | null): void {
  state().active = h;
}

/** Runs `fn` with `h` as the current handler; the previous one comes back after. */
export async function withTimeHandler<A>(h: TimeHandler, fn: () => Promise<A>): Promise<A> {
  const s = state();
  const previous = s.active;
  s.active = h;
  try {
    return await fn();
  } finally {
    s.active = previous;
  }
}

/** The handler patched globals use outside any run (a mixed host's own node), or none. */
export function setFallbackTimeHandler(h: TimeHandler | null): void {
  state().fallback = h;
}

export function fallbackTimeHandler(): TimeHandler | null {
  return state().fallback;
}

/** The handler a hooked call goes to right now, if the table is installed. */
export function currentTimeHandler(): TimeHandler | null {
  const s = state();
  if (s.saved === null) return null;
  return s.active ?? s.fallback;
}

/** Temporarily suspends both active and fallback time handlers; call the returned function to restore them. */
export function suspendTimeHandler(): () => void {
  const s = state();
  const prevActive = s.active;
  const prevFallback = s.fallback;
  s.active = null;
  s.fallback = null;
  return () => {
    s.active = prevActive;
    s.fallback = prevFallback;
  };
}

/** Makes `t` the platform the network globals go to. */
export function setNetTarget(t: NetTarget | null): void {
  state().net = t;
}

/** Runs `fn` with `t` as the network target; the previous one comes back after. */
export async function withNetTarget<A>(t: NetTarget | null, fn: () => Promise<A>): Promise<A> {
  const s = state();
  const previous = s.net;
  s.net = t;
  try {
    return await fn();
  } finally {
    s.net = previous;
  }
}

/** The platform the network globals go to right now, if the table is installed. */
export function currentNetTarget(): NetTarget | null {
  const s = state();
  return s.saved === null ? null : s.net;
}

/** The requests made with a stream as their body, which no engine shows on the `Request`. */
const streamBodied = new WeakSet<Request>();

/** Whether `req`'s body came from a stream, so it can be sent only once. */
export function hasStreamBody(req: Request): boolean {
  return streamBodied.has(req);
}

/** Tracks local OS I/O on the node running, if its handler drains it. */
export function trackLocalIo<T>(work: Promise<T>): Promise<T> {
  const h = currentTimeHandler();
  h?.localIo?.(work);
  return work;
}

/**
 * Extracts `basename:line` from the first app stack frame for stable `AsyncBoundaryScheduler`
 * op labels (Spike-3 Rule 3: replay & shrinking match concurrent calls to the same path).
 */
function callerLineTag(): string {
  const site = callSite();
  const m = site.match(/([^/\\(\s]+):(\d+):\d+/);
  return m ? `@${m[1]}:${m[2]}` : "";
}

export function opLabel(op: string, target?: unknown): string {
  const short =
    typeof target === "string"
      ? basename(target)
      : target instanceof URL
        ? basename(target.pathname)
        : Buffer.isBuffer(target)
          ? basename(target.toString("utf8"))
          : target !== undefined && target !== null
            ? String(target)
            : "";
  return `${op}${short ? ":" + short : ""}${callerLineTag()}`;
}

/**
 * Runs `run` through `AsyncBoundaryScheduler` when `builtins()` has `--schedule` active
 * (and `withoutGate()` is not active), otherwise executes immediately and tracks via `trackLocalIo`.
 */
function signalFromArgs(args: readonly unknown[]): AbortSignal | undefined {
  for (let i = args.length - 1; i >= 0; i--) {
    const a = args[i];
    if (typeof a === "object" && a !== null && "signal" in a) {
      const sig = (a as { signal?: unknown }).signal;
      if (sig instanceof AbortSignal) return sig;
    }
  }
  return undefined;
}

function gateLocalIo<T>(label: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const h = currentTimeHandler();
  if (h?.gateAsync !== undefined && !isGateBypassed()) {
    return h.gateAsync(label, run, signal);
  }
  return trackLocalIo(run());
}

/**
 * The `process.pid` a node reads while the table is installed: derived from its host's name
 * (`TEAR_HOST`), else the name of the node running or booting, so it's the same in every run of
 * every trial and differs between hosts. With no node in charge it's the real one; tear's own code
 * reads `raw.pid`. Always below 60000, where `js({ spawn })`'s child PIDs start.
 */
export function virtualPid(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 10000 + (h % 50000);
}

const UNWRAPPED = Symbol.for("@tear/host/system/hooks/unwrapped");

/** The original behind a function the table wrapped (`crypto.subtle.digest`), or `fn` itself. */
export function unwrapped<T>(fn: T): T {
  return ((fn as { [UNWRAPPED]?: T } | null | undefined)?.[UNWRAPPED] ?? fn) as T;
}

// ---------------------------------------------------------------------------------------------
// Escapes

const HOOK_FILES = /(?:[\\/](?:src|dist[\\/]host)[\\/](?:system[\\/](?:hooks|intl-watch)|builtins[\\/](?:runtime|async-boundary|globals)|effect[\\/]system[\\/]escape-watch|js[\\/](?:ws|node-http|xhr|intercept|spawn))\.[cm]?[jt]s|(?:runners[\\/](?:jest|vitest)|@tear[\\/](?:jest-runner|vitest-pool))[\\/]src[\\/](?:environment|preload|setup|dst-bridge)\.[cm]?[jt]s|[\\/]dist[\\/]runners[\\/](?:bun|jest|vitest)[\\/](?:environment|preload|setup|dst-bridge|worker-preload|pool|index|runner)\.[cm]?[jt]s)/;

type CallSiteLike = {
  toString(): string;
  getFileName?(): string | null;
  getScriptNameOrSourceURL?(): string | null;
  isEval?(): boolean;
};
type PrepareStackTraceFn = (err: Error, sites: CallSiteLike[]) => unknown;

type CapturedStack = { readonly sites: CallSiteLike[] } | { readonly stack: string };
const rawCaptureStackTrace = typeof Error.captureStackTrace === "function" ? Error.captureStackTrace : null;

/**
 * Reads structured call sites without trusting the app's `Error.stackTraceLimit` or
 * `Error.prepareStackTrace`, restoring exact own property descriptors (or absence) in `finally`.
 * Passes `omit` to `Error.captureStackTrace` so neither this helper nor its caller consumes frames
 * when `Error.stackTraceLimit` is non-writable/non-configurable. Falls back to a safe stack string
 * (captured while `stackTraceLimit` is raised when mutable) if `Error.prepareStackTrace` cannot be
 * installed or does not fire (e.g. `Object.freeze(Error)` or an accessor descriptor on Bun).
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
function captureStack(limit = 10, omit: Function = captureStack): CapturedStack {
  const limitDesc = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
  const prepareDesc = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
  let sites: CallSiteLike[] | null = null;
  let limitChanged = false;
  let prepareChanged = false;
  try {
    if (limitDesc?.writable) {
      if (limitDesc.value !== limit) {
        Error.stackTraceLimit = limit;
        limitChanged = true;
      }
    } else if (limitDesc !== undefined ? limitDesc.configurable : Object.isExtensible(Error)) {
      Object.defineProperty(Error, "stackTraceLimit", {
        value: limit,
        writable: true,
        enumerable: limitDesc?.enumerable ?? false,
        configurable: true,
      });
      limitChanged = true;
    }
    const capture: PrepareStackTraceFn = (_err, raw) => {
      sites = raw;
      return "";
    };
    if (prepareDesc?.writable) {
      (Error as unknown as { prepareStackTrace?: PrepareStackTraceFn }).prepareStackTrace = capture;
      prepareChanged = true;
    } else if (!isBunRuntime && (prepareDesc !== undefined ? prepareDesc.configurable : Object.isExtensible(Error))) {
      Object.defineProperty(Error, "prepareStackTrace", {
        value: capture,
        writable: true,
        enumerable: prepareDesc?.enumerable ?? false,
        configurable: true,
      });
      prepareChanged = true;
    }
    let raw: unknown;
    if (rawCaptureStackTrace !== null) {
      const target: { stack?: unknown } = {};
      rawCaptureStackTrace.call(Error, target, omit);
      raw = target.stack;
    } else {
      raw = new Error().stack;
    }
    if (sites !== null) return { sites };
    return { stack: typeof raw === "string" ? raw : "" };
  } catch {
    return { stack: "" };
  } finally {
    if (prepareChanged) {
      try {
        if (prepareDesc === undefined) Reflect.deleteProperty(Error, "prepareStackTrace");
        else if (prepareDesc.writable) {
          (Error as unknown as { prepareStackTrace?: PrepareStackTraceFn }).prepareStackTrace =
            prepareDesc.value as PrepareStackTraceFn | undefined;
        } else if (prepareDesc.configurable) {
          Object.defineProperty(Error, "prepareStackTrace", prepareDesc);
        }
      } catch {
        // Best-effort restore.
      }
    }
    if (limitChanged) {
      try {
        if (limitDesc === undefined) Reflect.deleteProperty(Error, "stackTraceLimit");
        else if (limitDesc.writable) Error.stackTraceLimit = limitDesc.value as number;
        else if (limitDesc.configurable) Object.defineProperty(Error, "stackTraceLimit", limitDesc);
      } catch {
        // Best-effort restore.
      }
    }
  }
}

/** Whether Node or Bun's own runtime code made this call, not the app. */
function calledFromRuntimeInternal(): boolean {
  const captured = captureStack(10, calledFromRuntimeInternal);
  if ("sites" in captured) {
    for (const site of captured.sites) {
      const file = site.getFileName?.() ?? "";
      if (HOOK_FILES.test(file)) continue;
      if (site.isEval?.()) return false;
      return file.startsWith("node:") || file.startsWith("native:") || file.startsWith("internal:");
    }
    return false;
  }
  if (!captured.stack) return false;
  const frames = captured.stack.split("\n");
  for (let i = 1; i < frames.length; i++) {
    const frame = frames[i]!;
    if (HOOK_FILES.test(frame)) continue;
    return RUNTIME.some((r) => frame.includes(r));
  }
  return false;
}

/**
 * The first stack frame outside tear's hooks and the runtime's own code (Node's `node:internal`
 * and `new Promise (<anonymous>)` behind `util.promisify`, Bun's native frames): where the app
 * called the global. Without the
 * module cache-buster, so a warm host reports the same site in every trial.
 *
 * `stack` lets a test pass a fixed frame list instead of the live one. Live capture reads call
 * sites directly so an app's `Error.stackTraceLimit` or `Error.prepareStackTrace` cannot hide or
 * abort escape recording.
 */
export function callSite(stack?: string): string {
  let frames: string[];
  if (stack !== undefined) {
    frames = stack
      .split("\n")
      .slice(1)
      .map((l) => withoutCacheBuster(l.trim()))
      .filter((l) => l.startsWith("at "));
  } else {
    const captured = captureStack(16, callSite);
    if ("sites" in captured) {
      frames = [];
      for (const site of captured.sites) {
        try {
          frames.push(`at ${withoutCacheBuster(site.toString())}`);
        } catch {
          // Ignore an unreadable site.
        }
      }
    } else {
      frames = captured.stack
        .split("\n")
        .slice(1)
        .map((l) => withoutCacheBuster(l.trim()))
        .filter((l) => l.startsWith("at "));
    }
  }
  // A frame with no file (`new Promise (<anonymous>)`, under `util.promisify`) isn't a site either.
  const app = frames.find((f) => !HOOK_FILES.test(f) && !f.includes("native") && !f.endsWith("(<anonymous>)") && !RUNTIME.some((r) => f.includes(r)));
  return app ?? frames.find((f) => !HOOK_FILES.test(f)) ?? "at <unknown>";
}

export function describeEscape(e: Escape): string {
  // A patching runtime with no platform routing traffic: a `clock: "virtual"` host's own node.
  const noPlatform = currentTimeHandler()?.mode === "patch" && currentNetTarget() === null;
  const why =
    e.kind === "unhooked-time"
      ? "the app read the clock, randomness or a timer directly instead of through Effect's Clock, Random or Scheduler"
      : noPlatform
        ? "the app opened traffic directly under clock: 'virtual' (only fetch passes through; use *.system.ts for full network simulation)"
        : "the app opened traffic directly instead of through tear.httpClient";
  return `${e.api} called directly ${e.site}: ${why}`;
}

/** Records an escape on `h` and returns the failure to throw. */
export function escapeOn(h: TimeHandler, kind: EscapeKind, api: string): SystemFailure {
  const e: Escape = { kind, api, site: callSite() };
  h.escape(e);
  return new SystemFailure(kind, describeEscape(e));
}

function watched(h: TimeHandler | null, kind: EscapeKind, api: string): void {
  if (h !== null && h.mode === "watch") throw escapeOn(h, kind, api);
}

/**
 * A way out of tear's network (a raw socket, a process, a worker): fails as `unhooked-traffic`
 * whenever a platform or a runtime is in charge; the original otherwise.
 */
type BlockPolicy = "traffic" | "always" | "native-addon";

function blocked(api: string, destination: string, policy: BlockPolicy = "traffic"): void {
  const t = currentNetTarget();
  if (t !== null) throw t.escape(api, destination);
  const h = currentTimeHandler();
  refuseOffTurn(h, api, destination);
  if (policy === "traffic" && h !== null && h.mode !== "watch" && hasRing1TrafficPolicy()) return;
  if (policy === "native-addon" && h !== null && h.mode === "patch" && hasAllowNativeAddons()) return;
  if (h !== null) throw escapeOn(h, "unhooked-traffic", `${api} to ${destination}`);
}

/**
 * Traffic while platforms have a trial open but none of them runs: their node's code started it
 * between requests, where it would reach the real network. Each open platform records it (to
 * fail its next request); the error to throw, or `null` with no platform open. A mixed host's
 * own handler (one that routes `fetch`) keeps the traffic it owns, and so does a watching runtime's
 * node during its run.
 */
function offTurn(c: TimeHandler | null, api: string, destination: string): SystemFailure | null {
  const s = state();
  // A watching handler is set only inside its own node's run: that node's turn, not off-turn.
  if (s.saved === null || s.net !== null || s.targets.size === 0 || c?.mode === "watch" || c?.fetch !== undefined) return null;
  let first: SystemFailure | null = null;
  for (const t of s.targets) {
    const err = t.outOfTurn?.(api, destination) ?? t.escape(api, destination);
    first ??= err;
  }
  return first;
}

function refuseOffTurn(c: TimeHandler | null, api: string, destination: string): void {
  const err = offTurn(c, api, destination);
  if (err !== null) throw err;
}

/**
 * An async subprocess while a platform that routes them runs its node (a patching runtime): the
 * process, answered by the spawn service through the switch. `null` when nothing routes it, and
 * the call is a way out like any other.
 */
function routedSpawn(api: SpawnApi, args: unknown[]): { readonly value: unknown } | null {
  const t = currentNetTarget();
  if (t === null || t.spawn === undefined || currentTimeHandler()?.mode === "watch") return null;
  return { value: t.spawn(api, args, commandDestination(args)) };
}

// ---------------------------------------------------------------------------------------------
// Install and restore

function replace(saved: Saved[], target: object, key: PropertyKey, value: unknown): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  saved.push({ target, key, descriptor });
  // Bun's own properties (`Bun.serve`, `Bun.sleep`) are writable but not configurable.
  if (descriptor !== undefined && !descriptor.configurable) (target as Record<PropertyKey, unknown>)[key] = value;
  else Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: descriptor?.enumerable ?? false });
}

function replaceGetter(saved: Saved[], target: object, key: PropertyKey, get: () => unknown): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  saved.push({ target, key, descriptor });
  Object.defineProperty(target, key, { get, configurable: true, enumerable: descriptor?.enumerable ?? true });
}

function restore({ target, key, descriptor }: Saved): void {
  try {
    if (descriptor === undefined) delete (target as Record<PropertyKey, unknown>)[key];
    else if (!descriptor.configurable) (target as Record<PropertyKey, unknown>)[key] = descriptor.value;
    else Object.defineProperty(target, key, descriptor);
  } catch {
    (target as Record<PropertyKey, unknown>)[key] = descriptor?.value;
  }
}

/** Restores every entry, last first, then throws the first failure: what an app froze mustn't leave the rest hooked. */
function restoreAll(saved: readonly Saved[]): void {
  let failure: unknown;
  for (let i = saved.length - 1; i >= 0; i--) {
    try {
      restore(saved[i]!);
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure !== undefined) throw failure;
}

const msOf = (ns: bigint) => Number(ns / 1_000_000n);

const TIMEOUT_MAX_MS = 2_147_483_647;

/** Clamps delays > 2^31 - 1 ms (or +Infinity) to 1 ms per Node/Bun spec, preventing u64 overflow. */
function clampTimeoutMs(delay: unknown): number {
  const ms = Number(delay);
  if (!Number.isFinite(ms)) return ms > 0 ? 1 : 0;
  if (ms <= 0) return 0;
  // Like Node and Bun, a delay below 1 ms is 1 ms. 0 stays 0: it drains within the turn.
  if (ms < 1 || ms > TIMEOUT_MAX_MS) return 1;
  return ms;
}

/** The id a clear function was given: a number, or exactly its decimal string (`"5"`, never `" 5"` or `"5.0"`). */
function timerIdOf(handle: unknown): number | null {
  if (typeof handle === "number") return handle;
  return typeof handle === "string" && String(Number(handle)) === handle ? Number(handle) : null;
}

const authorizedNativeDepth = {
  clock: new WeakMap<object, { before: { realtimeClock: bigint; rand: bigint } }>(),
  rand: new WeakMap<object, { before: { realtimeClock: bigint; rand: bigint } }>(),
};

function withAuthorizedKind<T>(
  kind: "clock" | "rand",
  c: TimeHandler,
  shm: NonNullable<ReturnType<typeof tearShm>>,
  fn: () => T,
): T {
  const map = authorizedNativeDepth[kind];
  if (rawReflectApply(rawWeakMapGet, map, [c]) !== undefined) return fn();
  const state = { before: shm.readWatchCounters() };
  rawReflectApply(rawWeakMapSet, map, [c, state]);
  try {
    return fn();
  } finally {
    rawReflectApply(rawWeakMapDelete, map, [c]);
    const after = shm.readWatchCounters();
    if (kind === "clock" && after.realtimeClock > state.before.realtimeClock) {
      c.authorizedRealtimeClock!(after.realtimeClock - state.before.realtimeClock);
    }
    if (kind === "rand" && after.rand > state.before.rand) {
      c.authorizedRand!(after.rand - state.before.rand);
    }
  }
}

/** Authorizes internal Ring-1 CLOCK_REALTIME and/or RNG reads during clean operations (Intl init, SQLite open) in pure effect() watch mode. */
function withAuthorizedNative<T>(opts: { clock?: boolean; rand?: boolean }, fn: () => T): T {
  const c = currentTimeHandler();
  if (c === null || c.mode !== "watch") return fn();
  const wantClock = opts.clock === true && c.authorizedRealtimeClock !== undefined;
  const wantRand = opts.rand === true && c.authorizedRand !== undefined;
  if (!wantClock && !wantRand) return fn();
  const shm = tearShm();
  if (shm === null) return fn();
  if (wantClock && wantRand) {
    return withAuthorizedKind("clock", c, shm, () => withAuthorizedKind("rand", c, shm, fn));
  }
  return wantClock
    ? withAuthorizedKind("clock", c, shm, fn)
    : withAuthorizedKind("rand", c, shm, fn);
}

type AnyFn = (...args: unknown[]) => unknown;

function isTearTimer(handle: unknown): handle is TearTimerHandle {
  return typeof handle === "object" && handle !== null && (handle as { tearTimer?: unknown }).tearTimer === true;
}

function urlOf(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export const isBunRuntime = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

/** Cross-realm integer typed-array tags accepted by `crypto.getRandomValues`. */
const INTEGER_TYPED_ARRAY_TAGS = new Set([
  "[object Int8Array]",
  "[object Uint8Array]",
  "[object Uint8ClampedArray]",
  "[object Int16Array]",
  "[object Uint16Array]",
  "[object Int32Array]",
  "[object Uint32Array]",
  "[object BigInt64Array]",
  "[object BigUint64Array]",
]);

function isIntegerTypedArray(value: unknown): value is ArrayBufferView {
  return value !== null && ArrayBuffer.isView(value) && INTEGER_TYPED_ARRAY_TAGS.has(Object.prototype.toString.call(value));
}

let rawVmIsContext: ((sandbox: object) => boolean) | null = null;
let rawVmRunInContext: ((code: string, contextifiedObject: object) => unknown) | null = null;

function makePrepareStackTrace(prevPrepare: PrepareStackTraceFn | undefined): PrepareStackTraceFn {
  const scrubSite = (site: CallSiteLike): CallSiteLike =>
    new Proxy(site, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (typeof v !== "function") return v;
        if (prop === "getFileName" || prop === "getScriptNameOrSourceURL" || prop === "toString") {
          return (...a: unknown[]) => {
            const out = (v as AnyFn).apply(target, a);
            return typeof out === "string" ? withoutCacheBuster(out) : out;
          };
        }
        return (v as AnyFn).bind(target);
      },
    });
  return function prepareStackTrace(err: Error, sites: CallSiteLike[]) {
    const cleanSites = sites.map(scrubSite);
    if (typeof prevPrepare === "function") {
      const res = prevPrepare(err, cleanSites);
      return typeof res === "string" ? withoutCacheBuster(res) : res;
    }
    const name = err.name ?? "Error";
    const msg = err.message ?? "";
    const head = !name ? msg : !msg ? name : `${name}: ${msg}`;
    return cleanSites.length === 0 ? head : `${head}\n${cleanSites.map((s) => `    at ${s.toString()}`).join("\n")}`;
  };
}

// Per-trial WeakRef strong-pin table (Gate-3 wall #1, T56): prevents GC timing nondeterminism.
interface PinnedWeakRef {
  readonly target: object;
  readonly handler: TimeHandler;
}
const pinnedWeakRefs = new Map<object, PinnedWeakRef>();
function clearPinnedWeakRefs(): void {
  pinnedWeakRefs.clear();
}

// Per-trial virtual Atomics.waitAsync waiters (T37), keyed by SharedArrayBuffer.
interface VirtualWaiter {
  readonly byteOffset: number;
  readonly handler: TimeHandler;
  readonly resolve: (status: "ok" | "timed-out") => void;
  timer: TearTimerHandle | null;
  done: boolean;
}
const atomicsWaiters = new Map<ArrayBufferLike, VirtualWaiter[]>();
function clearVirtualAtomicsWaiters(): void {
  for (const list of atomicsWaiters.values()) {
    for (const w of list) {
      w.done = true;
      w.timer?.close();
      w.timer = null;
    }
  }
  atomicsWaiters.clear();
}

// Per-trial virtual child PID mapping (R4-49): deterministic ChildProcess.pid under trafficPolicy: "ring1".
const virtualChildPidsByHandler = new WeakMap<TimeHandler, number>();
let inChildProcessSpawn = 0;
interface VirtualChildPidEntry {
  realPid: number;
  handler: TimeHandler;
  exited: boolean;
}
const virtualToRealChildPid = new Map<number, VirtualChildPidEntry>();

function nextVirtualChildPid(handler: TimeHandler): number {
  const prev = virtualChildPidsByHandler.get(handler) ?? 0;
  const nextSeq = prev + 1;
  virtualChildPidsByHandler.set(handler, nextSeq);
  const base = Number.isSafeInteger(process.pid) && process.pid > 0 ? process.pid : 10_000;
  return base + nextSeq;
}

function makeEsrchError(): NodeJS.ErrnoException {
  const err = new Error("kill ESRCH") as NodeJS.ErrnoException;
  err.code = "ESRCH";
  err.errno = libuvErrno("ESRCH");
  err.syscall = "kill";
  return err;
}

function prepareSyncVirtualChildPid(handler: TimeHandler): number {
  const base = Number.isSafeInteger(process.pid) && process.pid > 0 ? process.pid : 10_000;
  let vpid = nextVirtualChildPid(handler);
  const shm = tearShm();
  if (shm !== null) {
    const cur = shm.readVpidAlloc();
    const want = BigInt(vpid);
    if (cur < want) {
      // Advance Ring-1 vpid_alloc past any prior async children that died before ensure_vpid().
      shm.writeVpidAlloc(want);
    } else if (cur > want) {
      // Ring-1 vpid_alloc was already advanced further (e.g. by grandchildren); align JS to it.
      const aligned = Number(cur);
      if (Number.isSafeInteger(aligned) && aligned > base) {
        vpid = aligned;
        virtualChildPidsByHandler.set(handler, aligned - base);
      }
    }
  }
  return vpid;
}

function attachVirtualChildPid(child: unknown, handler: TimeHandler, exited = false, preallocatedVpid?: number): void {
  if (child === null || typeof child !== "object") return;
  const rec = child as {
    pid?: unknown;
    once?: (ev: string, fn: () => void) => void;
    exited?: { then?: (onFulfilled: () => void, onRejected: () => void) => unknown };
  };
  if (typeof rec.pid !== "number" || !Number.isSafeInteger(rec.pid) || rec.pid <= 0) return;
  const realPid = rec.pid;
  const vpid = preallocatedVpid ?? nextVirtualChildPid(handler);
  const entry: VirtualChildPidEntry = { realPid, handler, exited };
  virtualToRealChildPid.set(vpid, entry);
  try {
    Object.defineProperty(child, "pid", {
      get: () => vpid,
      set: () => {},
      enumerable: true,
      configurable: true,
    });
  } catch {
    // Best-effort if object is frozen.
  }
  if (!exited) {
    if (typeof rec.once === "function") {
      rec.once("close", () => {
        entry.exited = true;
      });
    } else if (rec.exited !== undefined && typeof rec.exited.then === "function") {
      rec.exited.then(
        () => {
          entry.exited = true;
        },
        () => {
          entry.exited = true;
        },
      );
    }
  }
}

function resolveVirtualChildPid(pid: number): { targetPid: number; exited: boolean } {
  const abs = Math.abs(pid);
  const entry = virtualToRealChildPid.get(abs);
  if (entry === undefined) return { targetPid: pid, exited: false };
  return { targetPid: pid < 0 ? -entry.realPid : entry.realPid, exited: entry.exited };
}

// Bun BoringSSL CTR-DRBG guard (R4-01, R5-03):
// Bun statically links BoringSSL whose per-thread CTR-DRBG seeds once on first use and cannot be
// reseeded across warm trials. Guard uniformly on all trials (including trial 1) so single-trial
// `--replay` never silently passes when multi-trial runs fail with unhooked-time.
function guardBunDrbg(c: TimeHandler | null, api: string): SystemFailure | null {
  if (!isBunRuntime || c === null || c.mode !== "patch") return null;
  const failure = escapeOn(c, "unhooked-time", api);
  return new SystemFailure(
    "unhooked-time",
    `${failure.message} (Bun BoringSSL CTR-DRBG cannot be reseeded across warm trials)`,
  );
}

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

/** Whether Node's `fetch` and `Request` code made this call, not the app. */
function calledFromUndici(): boolean {
  const captured = captureStack(10, calledFromUndici);
  if ("sites" in captured) {
    for (const site of captured.sites) {
      const file = site.getFileName?.() ?? "";
      if (HOOK_FILES.test(file)) continue;
      if (site.isEval?.()) return false;
      return file.startsWith("node:internal/deps/undici/");
    }
    return false;
  }
  if (!captured.stack) return false;
  const frames = captured.stack.split("\n");
  for (let i = 1; i < frames.length; i++) {
    const frame = frames[i]!;
    if (HOOK_FILES.test(frame)) continue;
    if (/^\s*at eval \(/.test(frame)) return false;
    return frame.includes("node:internal/deps/undici/");
  }
  return false;
}

function createInertTimerHandle(): TearTimerHandle {
  const handle = {
    tearTimer: true as const,
    close() {},
    ref() {
      return handle;
    },
    unref() {
      return handle;
    },
    refresh() {
      return handle;
    },
    hasRef() {
      return false;
    },
    [Symbol.toPrimitive]() {
      return 0;
    },
  };
  return handle;
}

/** Clears fs watchers, pinned WeakRefs, and Atomics waiters owned by `handler` (node purge). */
export function clearStateForHandler(handler: TimeHandler): void {
  clearVirtualFsWatchersForHandler(handler);
  for (const [k, v] of pinnedWeakRefs) if (v.handler === handler) pinnedWeakRefs.delete(k);
  for (const [vpid, entry] of virtualToRealChildPid) {
    if (entry.handler === handler) virtualToRealChildPid.delete(vpid);
  }
  for (const [buf, list] of atomicsWaiters) {
    const keep: VirtualWaiter[] = [];
    for (const w of list) {
      if (w.handler === handler) {
        w.done = true;
        w.timer?.close();
        w.timer = null;
      } else {
        keep.push(w);
      }
    }
    if (keep.length === 0) atomicsWaiters.delete(buf);
    else atomicsWaiters.set(buf, keep);
  }
}

/** Clears fs watchers, pinned WeakRefs, and Atomics waiters owned by `owner` (trial reset/uninstall). */
export function clearStateForOwner(owner: object): void {
  clearVirtualFsWatchersForOwner(owner);
  for (const [k, v] of pinnedWeakRefs) if (v.handler.owner === owner) pinnedWeakRefs.delete(k);
  for (const [vpid, entry] of virtualToRealChildPid) {
    if (entry.handler.owner === owner) virtualToRealChildPid.delete(vpid);
  }
  for (const [buf, list] of atomicsWaiters) {
    const keep: VirtualWaiter[] = [];
    for (const w of list) {
      if (w.handler.owner === owner) {
        w.done = true;
        w.timer?.close();
        w.timer = null;
      } else {
        keep.push(w);
      }
    }
    if (keep.length === 0) atomicsWaiters.delete(buf);
    else atomicsWaiters.set(buf, keep);
  }
}

function install(s: HookState): Saved[] {
  const saved: Saved[] = [];
  const set = (target: object, key: PropertyKey, value: unknown) => replace(saved, target, key, value);
  const g = globalThis as unknown as Record<string, unknown>;
  const h = () => currentTimeHandler();

  // --- Time: Date, performance, hrtime.
  installIntlWatchHooks({
    saved,
    set,
    replaceGetter,
    h,
    watched,
    withAuthorizedNative,
    msOf,
  });

  set(performance, "now", function now(): number {
    const c = h();
    if (c === null) return raw.performanceNow();
    watched(c, "unhooked-time", "performance.now()");
    if (isRing1Active() && !hasPerTrialMonotonicOrigin()) return raw.performanceNow();
    return Number(c.nowNs() - c.originNs) / 1e6;
  });
  const rawOrigin = performance.timeOrigin;
  replaceGetter(saved, performance, "timeOrigin", () => {
    const c = h();
    if (c === null) return rawOrigin;
    watched(c, "unhooked-time", "performance.timeOrigin");
    return Number(c.originNs) / 1e6;
  });

  const sinceOrigin = (c: TimeHandler) => c.nowNs() - c.originNs;
  const hrtime = function hrtime(prev?: [number, number]): [number, number] {
    const c = h();
    if (c === null) return raw.hrtime(prev);
    watched(c, "unhooked-time", "process.hrtime()");
    if (isRing1Active() && !hasPerTrialMonotonicOrigin()) return raw.hrtime(prev);
    const ns = sinceOrigin(c);
    let sec = Number(ns / 1_000_000_000n);
    let nsec = Number(ns % 1_000_000_000n);
    if (prev !== undefined) {
      sec -= prev[0];
      nsec -= prev[1];
      if (nsec < 0) {
        sec -= 1;
        nsec += 1_000_000_000;
      }
    }
    return [sec, nsec];
  } as NodeJS.HRTime;
  hrtime.bigint = function bigint(): bigint {
    const c = h();
    if (c === null) return raw.hrtimeBigint();
    watched(c, "unhooked-time", "process.hrtime.bigint()");
    if (isRing1Active() && !hasPerTrialMonotonicOrigin()) return raw.hrtimeBigint();
    return sinceOrigin(c);
  };
  set(process, "hrtime", hrtime);
  if (typeof process.uptime === "function") {
    const rawUptime = process.uptime.bind(process);
    set(process, "uptime", function uptime(): number {
      const c = h();
      if (c !== null && c.mode === "patch" && (!isRing1Active() || hasPerTrialMonotonicOrigin())) {
        return Number(sinceOrigin(c)) / 1e9;
      }
      return rawUptime();
    });
  }
  if (typeof process.cpuUsage === "function") {
    const rawCpuUsage = process.cpuUsage.bind(process);
    set(process, "cpuUsage", function cpuUsage(previousValue?: NodeJS.CpuUsage): NodeJS.CpuUsage {
      const c = h();
      if (c !== null && c.mode === "patch" && (!isRing1Active() || hasPerTrialMonotonicOrigin())) {
        const user = Math.max(0, Number(sinceOrigin(c) / 1000n));
        if (previousValue !== undefined) {
          return { user: user - previousValue.user, system: 0 - previousValue.system };
        }
        return { user, system: 0 };
      }
      return rawCpuUsage(previousValue);
    });
  }
  if (typeof process.resourceUsage === "function") {
    const rawResourceUsage = process.resourceUsage.bind(process);
    set(process, "resourceUsage", function resourceUsage(): NodeJS.ResourceUsage {
      const c = h();
      if (c !== null && c.mode === "patch" && (!isRing1Active() || hasPerTrialMonotonicOrigin())) {
        const us = Math.max(0, Number(sinceOrigin(c) / 1000n));
        return {
          userCPUTime: us,
          systemCPUTime: 0,
          maxRSS: 0,
          sharedMemorySize: 0,
          unsharedDataSize: 0,
          unsharedStackSize: 0,
          minorPageFault: 0,
          majorPageFault: 0,
          swappedOut: 0,
          fsRead: 0,
          fsWrite: 0,
          ipcSent: 0,
          ipcReceived: 0,
          signalsCount: 0,
          voluntaryContextSwitches: 0,
          involuntaryContextSwitches: 0,
        };
      }
      return rawResourceUsage();
    });
  }

  // --- Timers.
  const schedule = (c: TimeHandler, kind: TimerKind, fn: unknown, delay: unknown, args: unknown[], repeat: boolean) => {
    if (typeof fn !== "function") throw new TypeError(`The "callback" argument must be of type function`);
    return appTimer(c, kind, fn as AnyFn, clampTimeoutMs(delay), args, repeat);
  };
  const timer = (name: string, kind: TimerKind, repeat: boolean, rawFn: AnyFn) =>
    function (fn: unknown, delay?: unknown, ...args: unknown[]): unknown {
      const c = h();
      if (c === null) return rawFn(fn, delay, ...args);
      if (c.mode === "patch" && calledFromUndici()) {
        return createInertTimerHandle();
      }
      watched(c, "unhooked-time", `${name}()`);
      return schedule(c, kind, fn, delay, args, repeat);
    };
  const clear = (rawClear: AnyFn | undefined) =>
    function (handle: unknown): void {
      if (handle === undefined || handle === null) return;
      if (isTearTimer(handle)) {
        handle.close();
        return;
      }
      const c = h();
      const id = timerIdOf(handle);
      if (c !== null && c.mode === "patch" && id !== null && c.clear(id)) return;
      rawClear?.(handle);
    };
  const globalSetTimeout = timer("setTimeout", "timeout", false, raw.setTimeout as unknown as AnyFn);
  Object.defineProperty(globalSetTimeout, PROMISIFY_CUSTOM, {
    value: (delay?: number, value?: unknown, options?: { signal?: AbortSignal; ref?: boolean }) => {
      const c = h();
      if (c === null) {
        const custom = (raw.setTimeout as unknown as Record<symbol, AnyFn | undefined>)[PROMISIFY_CUSTOM];
        return custom ? custom(delay, value, options) : new Promise((r) => raw.setTimeout(() => r(value), delay));
      }
      watched(c, "unhooked-time", "setTimeout()");
      return virtualTimeoutPromise(c, delay, value, options);
    },
    configurable: true,
    writable: true,
  });
  set(globalThis, "setTimeout", globalSetTimeout);
  set(globalThis, "setInterval", timer("setInterval", "interval", true, raw.setInterval as unknown as AnyFn));
  set(globalThis, "clearTimeout", clear(raw.clearTimeout as unknown as AnyFn));
  set(globalThis, "clearInterval", clear(raw.clearInterval as unknown as AnyFn));
  if (raw.setImmediate !== undefined) {
    const rawImmediate = raw.setImmediate;
    const globalSetImmediate = function setImmediate(fn: unknown, ...args: unknown[]): unknown {
      const c = h();
      if (c === null) return rawImmediate(() => (fn as AnyFn)(...args));
      watched(c, "unhooked-time", "setImmediate()");
      return schedule(c, "immediate", fn, 0, args, false);
    };
    Object.defineProperty(globalSetImmediate, PROMISIFY_CUSTOM, {
      value: (value?: unknown, options?: { signal?: AbortSignal; ref?: boolean }) => {
        const c = h();
        if (c === null) {
          const custom = (rawImmediate as unknown as Record<symbol, AnyFn | undefined>)[PROMISIFY_CUSTOM];
          return custom ? custom(value, options) : new Promise((r) => rawImmediate(() => r(value)));
        }
        watched(c, "unhooked-time", "setImmediate()");
        return virtualTimerPromise(c, "immediate", 0, value, options);
      },
      configurable: true,
      writable: true,
    });
    set(globalThis, "setImmediate", globalSetImmediate);
    set(globalThis, "clearImmediate", clear(raw.clearImmediate as AnyFn | undefined));
  }
  // Catch synchronous watch/escape errors thrown inside queueMicrotask so Node records the
  // escape cleanly on the turn instead of crashing the host process with exit status 1.
  const rawQueueMicrotask = raw.queueMicrotask;
  set(globalThis, "queueMicrotask", function queueMicrotask(callback: () => void): void {
    const c = h();
    if (c === null) return rawQueueMicrotask(callback);
    if (typeof callback !== "function") throw new TypeError('The "callback" argument must be of type function');
    return rawQueueMicrotask(() => {
      try {
        callback();
      } catch (err) {
        const active = h() ?? c;
        if (active.mode === "watch" && err instanceof SystemFailure && (err.kind === "unhooked-time" || err.kind === "unhooked-traffic")) {
          // Already recorded on the watch handler's escapes list; swallow so the turn's check() reports it without crashing Node.
          return;
        }
        if (active.onMicrotaskError !== undefined) {
          active.onMicrotaskError(err);
          return;
        }
        throw err;
      }
    });
  });
  set(globalThis, "MessageChannel", makeMessageChannel(h));
  set(AbortSignal, "timeout", function timeout(ms: number): AbortSignal {
    const c = h();
    if (c === null) return raw.abortSignalTimeout(ms);
    watched(c, "unhooked-time", "AbortSignal.timeout()");
    // T08: WebIDL [EnforceRange] unsigned long long validation.
    if (typeof ms === "symbol") throw new TypeError("Cannot convert a Symbol value to a number");
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER) {
      throw new TypeError(`AbortSignal.timeout: value ${String(ms)} is out of range`);
    }
    const delay = Math.trunc(n);
    const reason = isBunRuntime ? "The operation timed out." : "The operation was aborted due to timeout";
    const controller = new AbortController();
    const abort = () => controller.abort(new DOMException(reason, "TimeoutError"));
    // Listeners run in the context the signal was made in on Node, and in none on Bun.
    const inContext = isBunRuntime ? null : captureContext();
    const handle = c.timer("abort-timeout", inContext === null ? abort : () => inContext(abort), delay, false);
    // T08: AbortSignal.timeout is unref'd on Node and ref'd on Bun.
    if (!isBunRuntime) handle.unref?.();
    return controller.signal;
  });

  // --- Randomness.
  // TODO(warm-host-reset): Temporary per-trial warm-host RNG bridge (Option B while warm-host
  // DRBG/V8/JSC re-seeding is deferred). Delete once warm-host reset lands.
  set(Math, "random", function random(): number {
    const c = h();
    if (c === null) return raw.mathRandom();
    if (c.mode === "watch") throw escapeOn(c, "unhooked-time", "Math.random()");
    return c.random();
  });
  const wrappedGetRandomValues = function getRandomValues<T extends ArrayBufferView | null>(array: T): T {
    const c = h();
    if (c === null) return raw.getRandomValues(array);
    watched(c, "unhooked-time", "crypto.getRandomValues()");
    if (array === null || typeof array !== "object" || !ArrayBuffer.isView(array)) {
      throw new TypeError("The \"typedArray\" argument must be an instance of ArrayBufferView");
    }
    if (!isIntegerTypedArray(array)) {
      throw new DOMException("The ArrayBufferView's type is not supported", "TypeMismatchError");
    }
    if (array.byteLength > 65536) {
      throw new DOMException("The ArrayBufferView's byte length exceeds 65536", "QuotaExceededError");
    }
    c.fill(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    return array;
  };
  const wrappedRandomUUID = function randomUUID(): UUID {
    const c = h();
    if (c === null) return raw.randomUUID();
    watched(c, "unhooked-time", "crypto.randomUUID()");
    return c.uuid();
  };
  set(crypto, "getRandomValues", wrappedGetRandomValues);
  set(crypto, "randomUUID", wrappedRandomUUID);
  // Also patch Crypto.prototype so Crypto.prototype.randomUUID.call(crypto) / getRandomValues.call(...) cannot bypass.
  const cryptoProto = Object.getPrototypeOf(crypto) as Record<string, unknown> | null;
  if (cryptoProto !== null && cryptoProto !== Object.prototype) {
    if (typeof cryptoProto["getRandomValues"] === "function") set(cryptoProto, "getRandomValues", wrappedGetRandomValues);
    if (typeof cryptoProto["randomUUID"] === "function") set(cryptoProto, "randomUUID", wrappedRandomUUID);
  }
  // WebCrypto runs on a thread pool, like file I/O.
  const subtle = (globalThis.crypto as Crypto | undefined)?.subtle as unknown as Record<string, unknown> | undefined;
  const subtleProto = subtle !== undefined ? (Object.getPrototypeOf(subtle) as Record<string, unknown> | null) : null;
  if (subtle !== undefined) {
    const rawImportKey = typeof subtle["importKey"] === "function" ? (subtle["importKey"] as AnyFn) : null;
    for (const name of SUBTLE) {
      const original = subtle[name];
      if (typeof original !== "function") continue;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        const c = h();
        // When Ring 1 is active on Node, subtle entropy is seeded natively via libtear_ossl_rand;
        // on Bun (statically linked BoringSSL), watch mode, or without Ring 1, unseeded subtle ops
        // cannot be reseeded natively.
        const shouldRefuse = c?.refuseUnseeded === true && (!isRing1Active() || isBunRuntime || c.mode === "watch");
        const unseededApi = unseededSubtle(name, args);
        if (shouldRefuse && unseededApi !== null) {
          const failure = escapeOn(c!, "unhooked-time", unseededApi);
          return Promise.reject(new SystemFailure("unhooked-time", `${failure.message} (it draws OS entropy tear can't seed)`));
        }
        if (isBunRuntime && c !== null && c.mode === "patch" && name === "generateKey" && rawImportKey !== null) {
          const synth = synthesizeSubtleGenerateKey(c, rawImportKey, subtle, args);
          if (synth !== null) {
            if (c.gateAsync !== undefined && !isGateBypassed()) {
              return gateLocalIo(opLabel(`subtle.${name}`, algorithmName(args[0])), () => synth());
            }
            return trackLocalIo(synth());
          }
        }
        if (unseededApi !== null) {
          const drbgErr = guardBunDrbg(c, unseededApi);
          if (drbgErr !== null) return Promise.reject(drbgErr);
        }
        if (c?.gateAsync !== undefined && !isGateBypassed()) {
          return gateLocalIo(opLabel(`subtle.${name}`, algorithmName(args[0])), () =>
            Promise.resolve((original as AnyFn).apply(subtle, args)),
          );
        }
        const out = (original as AnyFn).apply(subtle, args);
        return out instanceof Promise ? trackLocalIo(out) : out;
      };
      Object.defineProperty(wrapped, "name", { value: name });
      Object.defineProperty(wrapped, UNWRAPPED, { value: original });
      set(subtle, name, wrapped);
      if (subtleProto !== null && subtleProto !== Object.prototype && typeof subtleProto[name] === "function") {
        set(subtleProto, name, wrapped);
      }
    }
  }

  // --- The process: Ring 1 virtualizes getpid() natively; keep fallback when Ring 1 is inactive.
  if (!isRing1Active()) {
    replaceGetter(saved, process, "pid", () => {
      const name = process.env["TEAR_HOST"] || s.active?.node || s.net?.currentNode?.() || s.fallback?.node;
      return name ? virtualPid(name) : raw.pid;
    });
  }

  // --- Bucket-2: process.memoryUsage() AND process.memoryUsage.rss() (Gate-3 wall #1, T14).
  const rawMemoryUsage = process.memoryUsage.bind(process);
  const rawMemoryUsageRss = typeof process.memoryUsage.rss === "function" ? process.memoryUsage.rss.bind(process) : () => rawMemoryUsage().rss;
  const virtualMemoryUsage = function memoryUsage(): NodeJS.MemoryUsage {
    const c = h();
    if (c === null) return rawMemoryUsage();
    watched(c, "unhooked-time", "process.memoryUsage()");
    return { rss: 67_108_864, heapTotal: 33_554_432, heapUsed: 16_777_216, external: 0, arrayBuffers: 0 };
  } as NodeJS.MemoryUsageFn;
  virtualMemoryUsage.rss = function rss(): number {
    const c = h();
    if (c === null) return rawMemoryUsageRss();
    watched(c, "unhooked-time", "process.memoryUsage.rss()");
    return 67_108_864;
  };
  set(process, "memoryUsage", virtualMemoryUsage);

  // --- Bucket-2: Buffer.allocUnsafe / allocUnsafeSlow (Gate-3 wall #1: uninitialized 8 KiB pool memory).
  if (typeof Buffer !== "undefined") {
    const rawAllocUnsafe = Buffer.allocUnsafe;
    const rawAllocUnsafeSlow = Buffer.allocUnsafeSlow;
    const rawAlloc = Buffer.alloc;
    set(Buffer, "allocUnsafe", function allocUnsafe(size: number): Buffer {
      const c = h();
      if (c === null) return rawAllocUnsafe(size);
      if (c.mode === "watch" && !calledFromRuntimeInternal()) {
        throw escapeOn(c, "unhooked-time", "Buffer.allocUnsafe()");
      }
      return rawAlloc(size);
    });
    set(Buffer, "allocUnsafeSlow", function allocUnsafeSlow(size: number): Buffer {
      const c = h();
      if (c === null) return rawAllocUnsafeSlow(size);
      if (c.mode === "watch" && !calledFromRuntimeInternal()) {
        throw escapeOn(c, "unhooked-time", "Buffer.allocUnsafeSlow()");
      }
      return rawAlloc(size);
    });
  }

  // --- Cluster #15: Scrub ?tear-isolate=<epoch> from Error.stack and CallSite file/URL getters on Node so stacks match across --jobs / --replay.
  if (!isBunRuntime) {
    const prevPrepare = (Error as unknown as { prepareStackTrace?: PrepareStackTraceFn }).prepareStackTrace;
    set(Error, "prepareStackTrace", makePrepareStackTrace(prevPrepare));
  }

  // --- Cluster #11: Track/gate WebAssembly.compile / compileStreaming / instantiate / instantiateStreaming.
  if (typeof WebAssembly !== "undefined") {
    const wasm = WebAssembly as unknown as Record<string, unknown>;
    for (const name of ["compile", "compileStreaming", "instantiate", "instantiateStreaming"] as const) {
      const orig = wasm[name];
      if (typeof orig !== "function") continue;
      set(WebAssembly, name, function (this: unknown, ...args: unknown[]) {
        const c = h();
        if (c === null) return (orig as AnyFn).apply(WebAssembly, args);
        return gateLocalIo(opLabel(`WebAssembly.${name}`), () => Promise.resolve((orig as AnyFn).apply(WebAssembly, args)));
      });
    }
  }

  // --- Cluster #11: Track CompressionStream / DecompressionStream reads & writes as local I/O (Node zlib threadpool).
  for (const csName of ["CompressionStream", "DecompressionStream"] as const) {
    const RawCS = g[csName] as (new (format: string) => { readable: ReadableStream<unknown>; writable: WritableStream<unknown> }) | undefined;
    if (typeof RawCS !== "function") continue;
    const WrappedCS = new Proxy(RawCS, {
      construct(target, args, newTarget) {
        const inst = Reflect.construct(target, args, newTarget) as { readable?: ReadableStream<unknown>; writable?: WritableStream<unknown> };
        const readable = inst.readable;
        if (readable !== undefined && readable !== null && typeof readable === "object") {
          const origGetReader = typeof readable.getReader === "function" ? readable.getReader.bind(readable) : undefined;
          if (origGetReader !== undefined) {
            readable.getReader = ((...rArgs: unknown[]) => {
              const reader = (origGetReader as AnyFn)(...rArgs) as ReadableStreamDefaultReader<unknown>;
              if (reader !== null && typeof reader === "object" && typeof reader.read === "function") {
                const origRead = reader.read.bind(reader);
                reader.read = (() => trackLocalIo(origRead())) as typeof reader.read;
              }
              return reader;
            }) as typeof readable.getReader;
          }
          const rec = readable as unknown as Record<PropertyKey, unknown>;
          const origAsyncIter = rec[Symbol.asyncIterator];
          if (typeof origAsyncIter === "function") {
            rec[Symbol.asyncIterator] = function (this: unknown, ...iArgs: unknown[]) {
              const iter = (origAsyncIter as AnyFn).apply(this, iArgs) as AsyncIterableIterator<unknown>;
              if (iter !== null && typeof iter === "object" && typeof iter.next === "function") {
                const origNext = iter.next.bind(iter);
                iter.next = (...nArgs: unknown[]) => trackLocalIo((origNext as AnyFn)(...nArgs) as Promise<IteratorResult<unknown>>);
              }
              return iter;
            };
          }
        }
        const writable = inst.writable;
        if (writable !== undefined && writable !== null && typeof writable === "object" && typeof writable.getWriter === "function") {
          const origGetWriter = writable.getWriter.bind(writable);
          writable.getWriter = () => {
            const writer = origGetWriter();
            const origWrite = writer.write.bind(writer);
            const origClose = writer.close.bind(writer);
            writer.write = (chunk?: unknown) => trackLocalIo(origWrite(chunk));
            writer.close = () => trackLocalIo(origClose());
            return writer;
          };
        }
        return inst;
      },
    });
    set(globalThis, csName, WrappedCS);
  }

  // --- Bucket-2: WeakRef & WeakRef.prototype.deref (Gate-3 wall #1, T56).
  // Do NOT setPrototypeOf(TearWeakRef, RawWeakRef) and replace RawWeakRef.prototype.constructor
  // so Object.getPrototypeOf(WeakRef) and WeakRef.prototype.constructor cannot bypass pinning.
  // Node's own `Request` holds its signal's controller in one, so the watch lets that through, pinned.
  const RawWeakRef = g["WeakRef"] as (new <T extends object>(target: T) => WeakRef<T>) | undefined;
  if (RawWeakRef !== undefined) {
    const rawDeref = RawWeakRef.prototype.deref;
    set(RawWeakRef.prototype, "deref", function deref<T extends object>(this: WeakRef<T>): T | undefined {
      const c = h();
      if (c !== null && c.mode === "watch" && (isBunRuntime || !calledFromUndici())) throw escapeOn(c, "unhooked-time", "WeakRef.prototype.deref()");
      const pinned = pinnedWeakRefs.get(this as object);
      if (pinned !== undefined) return pinned.target as T;
      return rawDeref.call(this) as T | undefined;
    });
    const TearWeakRef = function WeakRef<T extends object>(this: unknown, target: T): WeakRef<T> {
      if (new.target === undefined) throw new TypeError("Constructor WeakRef requires 'new'");
      const c = h();
      if (c !== null && c.mode === "watch" && (isBunRuntime || !calledFromUndici())) throw escapeOn(c, "unhooked-time", "new WeakRef()");
      const targetCtor = (new.target as unknown) === (TearWeakRef as unknown) ? RawWeakRef : new.target;
      const inst = Reflect.construct(RawWeakRef, [target], targetCtor) as WeakRef<T>;
      if (c !== null && target !== null && (typeof target === "object" || typeof target === "function")) {
        pinnedWeakRefs.set(inst as object, { target: target as object, handler: c });
      }
      return inst;
    } as unknown as typeof WeakRef;
    Object.defineProperty(TearWeakRef, "prototype", { value: RawWeakRef.prototype, writable: false });
    set(RawWeakRef.prototype, "constructor", TearWeakRef);
    set(globalThis, "WeakRef", TearWeakRef);
  }

  // --- Bucket-2: Atomics.wait (refused) & Atomics.waitAsync (virtual timer queue) (T37).
  if (typeof Atomics !== "undefined") {
    const rawWait = Atomics.wait.bind(Atomics);
    set(Atomics, "wait", function wait(typedArray: Int32Array | BigInt64Array, index: number, value: number | bigint, timeout?: number) {
      const c = h();
      if (c === null) return (rawWait as AnyFn)(typedArray, index, value, timeout);
      throw escapeOn(c, "unhooked-time", "Atomics.wait()");
    });
    const rawWaitAsync = (Atomics as unknown as { waitAsync?: AnyFn }).waitAsync;
    if (typeof rawWaitAsync === "function") {
      set(Atomics, "waitAsync", function waitAsync(typedArray: Int32Array | BigInt64Array, index: number, value: number | bigint, timeout?: number) {
        const c = h();
        if (c === null) return rawWaitAsync.call(Atomics, typedArray, index, value, timeout);
        watched(c, "unhooked-time", "Atomics.waitAsync()");
        // ECMA-262 ValidateIntegerTypedArray(typedArray, waitable=true) — cross-realm safe
        const tag = Object.prototype.toString.call(typedArray);
        const isI32 = tag === "[object Int32Array]";
        const isI64 = tag === "[object BigInt64Array]";
        const bufTag = typedArray !== null && typeof typedArray === "object" ? Object.prototype.toString.call(typedArray.buffer) : "";
        if ((!isI32 && !isI64) || bufTag !== "[object SharedArrayBuffer]") {
          throw new TypeError("Atomics.waitAsync requires an Int32Array or BigInt64Array backed by a SharedArrayBuffer");
        }
        const i = Number(index);
        if (!Number.isInteger(i) || i < 0 || i >= typedArray.length) {
          throw new RangeError(`Index ${String(index)} is out of bounds`);
        }
        const expected = isI64 ? BigInt.asIntN(64, BigInt(value)) : (Number(value) | 0);
        const q = timeout === undefined ? Infinity : Number(timeout);
        const ms = Number.isNaN(q) ? Infinity : Math.max(q, 0);
        const cur = isI64 ? Atomics.load(typedArray as BigInt64Array, i) : Atomics.load(typedArray as Int32Array, i);
        if (cur !== expected) return { async: false, value: "not-equal" };
        if (ms === 0) return { async: false, value: "timed-out" };
        let resolveP!: (v: "ok" | "timed-out") => void;
        const promise = new Promise<"ok" | "timed-out">((resolve) => (resolveP = resolve));
        const byteOffset = typedArray.byteOffset + i * typedArray.BYTES_PER_ELEMENT;
        const waiter: VirtualWaiter = { byteOffset, handler: c, resolve: resolveP, timer: null, done: false };
        let list = atomicsWaiters.get(typedArray.buffer);
        if (list === undefined) {
          list = [];
          atomicsWaiters.set(typedArray.buffer, list);
        }
        list.push(waiter);
        if (Number.isFinite(ms)) {
          waiter.timer = c.timer(
            "timeout",
            () => {
              if (waiter.done) return;
              waiter.done = true;
              const arr = atomicsWaiters.get(typedArray.buffer);
              if (arr !== undefined) {
                const idx = arr.indexOf(waiter);
                if (idx >= 0) arr.splice(idx, 1);
              }
              waiter.resolve("timed-out");
            },
            ms,
            false,
          );
          waiter.timer.unref?.();
        }
        return { async: true, value: promise };
      });
      const rawNotify = Atomics.notify.bind(Atomics);
      set(Atomics, "notify", function notify(typedArray: Int32Array | BigInt64Array, index: number, count?: number): number {
        const c = h();
        if (c === null) return rawNotify(typedArray as Int32Array, index, count);
        watched(c, "unhooked-time", "Atomics.notify()");
        const limit = count === undefined ? Infinity : Math.max(0, Math.trunc(count));
        const byteOffset = typedArray.byteOffset + index * typedArray.BYTES_PER_ELEMENT;
        const list = atomicsWaiters.get(typedArray.buffer);
        let woken = 0;
        if (list !== undefined && limit > 0) {
          for (let i = 0; i < list.length && woken < limit; ) {
            const w = list[i]!;
            if (w.byteOffset !== byteOffset || w.done) {
              i++;
              continue;
            }
            list.splice(i, 1);
            w.done = true;
            w.timer?.close();
            w.timer = null;
            woken++;
            c.timer("immediate", () => w.resolve("ok"), 0, false, null);
          }
        }
        return woken + rawNotify(typedArray as Int32Array, index, count);
      });
    }
  }

  // --- Bucket-2: Modelled process.exit (T41) & raw process internals guards (T39).
  const rawExit = process.exit.bind(process);
  set(process, "exit", function exit(code?: number | string | null): never {
    const c = h();
    const t = currentNetTarget();
    if (c === null && t === null && s.targets.size === 0) return rawExit(code as number | undefined);
    const exitCode = code === undefined || code === null ? (process.exitCode ?? 0) : Number(code);
    throw new SystemFailure("defect", `process.exit(${Number.isFinite(exitCode) ? exitCode : 0}) called`);
  });
  let inAuthorizedRing1Kill = false;
  const proc = process as unknown as Record<string, unknown>;
  for (const dangerous of ["_kill", "reallyExit", "abort", "dlopen"] as const) {
    const orig = proc[dangerous];
    if (typeof orig !== "function") continue;
    set(process, dangerous, function (this: unknown, ...args: unknown[]) {
      const c = h();
      const t = currentNetTarget();
      if (c === null && t === null && s.targets.size === 0) return (orig as AnyFn).apply(process, args);
      if (dangerous === "_kill" && inAuthorizedRing1Kill) {
        return (orig as AnyFn).apply(process, args);
      }
      if (dangerous === "dlopen" && c !== null && c.mode === "patch" && t === null && s.targets.size === 0 && hasAllowNativeAddons()) {
        return (orig as AnyFn).apply(process, args);
      }
      blocked(`process.${dangerous}`, `process.${dangerous}()`, "always");
      throw new SystemFailure("unhooked-traffic", `process.${dangerous}() is blocked while a trial is open`);
    });
  }
  const rawBinding = proc["binding"];
  if (typeof rawBinding === "function") {
    const BLOCKED_BINDINGS = new Set(["spawn_sync", "os", "fs", "tcp_wrap", "udp_wrap", "pipe_wrap", "cares_wrap", "process_wrap", "inspector"]);
    try {
      const bufBinding = (rawBinding as AnyFn).call(process, "buffer") as Record<string, unknown> | undefined;
      const rawCreateUnsafe = bufBinding?.["createUnsafeArrayBuffer"];
      if (bufBinding !== undefined && typeof rawCreateUnsafe === "function") {
        set(bufBinding, "createUnsafeArrayBuffer", function createUnsafeArrayBuffer(size: number): ArrayBuffer {
          const c = h();
          if (c === null) return (rawCreateUnsafe as AnyFn)(size) as ArrayBuffer;
          if (c.mode === "watch" && !calledFromRuntimeInternal()) {
            throw escapeOn(c, "unhooked-time", "process.binding('buffer').createUnsafeArrayBuffer()");
          }
          return new ArrayBuffer(size);
        });
      }
    } catch {
      // process.binding("buffer") unavailable (e.g. Bun).
    }
    set(process, "binding", function binding(this: unknown, name: string) {
      const c = h();
      const t = currentNetTarget();
      if ((c !== null || t !== null || s.targets.size > 0) && BLOCKED_BINDINGS.has(name)) {
        blocked(`process.binding(${JSON.stringify(name)})`, name, "always");
        throw new SystemFailure("unhooked-traffic", `process.binding(${JSON.stringify(name)}) is blocked while a trial is open`);
      }
      return (rawBinding as AnyFn).call(process, name);
    });
  }

  // --- Signals: only the trial's own subprocesses (`js({ spawn })`), never a real process.
  set(process, "kill", function kill(pid: number, signal?: string | number): true {
    const t = currentNetTarget();
    const c = h();
    if (t === null && c === null && s.targets.size === 0) return raw.kill(pid, signal);
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid > 0x7fffffff || pid < -0x80000000) {
      throw Object.assign(new TypeError(`The "pid" argument must be of type number. Received ${describeArg(pid)}`), { code: "ERR_INVALID_ARG_TYPE" });
    }
    const name = normalizeSignal(signal);
    const self = Math.abs(pid) === process.pid;
    if (self && pid > 0 && name === null) return true;
    if (!self && t !== null && c?.mode !== "watch" && t.killProcess?.(pid, name) === true) return true;
    if (!self && pid !== 0 && pid !== -1 && c !== null && c.mode === "patch" && t === null && s.targets.size === 0 && hasRing1TrafficPolicy()) {
      const { targetPid, exited } = resolveVirtualChildPid(pid);
      if (exited) {
        throw makeEsrchError();
      }
      if (Math.abs(targetPid) !== raw.pid) {
        inAuthorizedRing1Kill = true;
        try {
          return raw.kill(targetPid, signal);
        } finally {
          inAuthorizedRing1Kill = false;
        }
      }
    }
    const destination = killDestination(pid, name, self ? "the host itself" : t !== null ? "not a subprocess of this trial" : null);
    blocked("process.kill", destination);
    throw new SystemFailure("unhooked-traffic", `process.kill to ${destination} while a trial is open`);
  });

  // --- Bun's own clock, randomness and I/O.
  const bun = g["Bun"] as Record<string, unknown> | undefined;
  if (bun !== undefined) {
    if (raw.bunSleep !== undefined) {
      const rawSleep = raw.bunSleep;
      set(bun, "sleep", function sleep(ms: number | Date): Promise<void> {
        const c = h();
        if (c === null) return rawSleep(ms instanceof raw.Date ? ms.getTime() - raw.dateNow() : Number(ms));
        watched(c, "unhooked-time", "Bun.sleep()");
        const delay = ms instanceof raw.Date ? ms.getTime() - msOf(c.nowNs()) : Number(ms);
        return new Promise<void>((resolve) => {
          // Unlike setTimeout, Bun.sleep drops the fraction, so below 1 ms is 0; the runtime clamps the rest.
          c.timer("sleep", resolve, Math.trunc(delay), false);
        });
      });
    }
    if (raw.bunNanoseconds !== undefined) {
      const rawNs = raw.bunNanoseconds;
      set(bun, "nanoseconds", function nanoseconds(): number {
        const c = h();
        if (c === null) return rawNs();
        watched(c, "unhooked-time", "Bun.nanoseconds()");
        if (isRing1Active() && !hasPerTrialMonotonicOrigin()) return rawNs();
        return Number(sinceOrigin(c));
      });
    }
    if (typeof bun["gc"] === "function") {
      const rawGc = bun["gc"] as AnyFn;
      set(bun, "gc", function gc(this: unknown, ...args: unknown[]) {
        const c = h();
        if (c === null) return rawGc.apply(bun, args);
        // Only a request to free memory, and an app can't see one: WeakRef targets are pinned (T56)
        // and FinalizationRegistry never fires. The real one returns the heap's size, which varies.
        return 0;
      });
    }
    if (typeof bun["sleepSync"] === "function") {
      const rawSleepSync = bun["sleepSync"] as AnyFn;
      set(bun, "sleepSync", function sleepSync(this: unknown, ...args: unknown[]) {
        const c = h();
        if (c === null) return rawSleepSync.apply(bun, args);
        throw escapeOn(c, "unhooked-time", "Bun.sleepSync()");
      });
    }
    if (typeof bun["generateHeapSnapshot"] === "function") {
      const rawSnap = bun["generateHeapSnapshot"] as AnyFn;
      set(bun, "generateHeapSnapshot", function generateHeapSnapshot(this: unknown, ...args: unknown[]) {
        const c = h();
        if (c === null) return rawSnap.apply(bun, args);
        throw escapeOn(c, "unhooked-time", "Bun.generateHeapSnapshot()");
      });
    }
    if (typeof bun["allocUnsafe"] === "function") {
      const rawBunAllocUnsafe = bun["allocUnsafe"] as AnyFn;
      set(bun, "allocUnsafe", function allocUnsafe(size: number): Uint8Array {
        const c = h();
        if (c === null) return rawBunAllocUnsafe.call(bun, size) as Uint8Array;
        if (c.mode === "watch" && !calledFromRuntimeInternal()) {
          throw escapeOn(c, "unhooked-time", "Bun.allocUnsafe()");
        }
        return new Uint8Array(size);
      });
    }
    const bunFfi = bun["FFI"] as Record<string, unknown> | undefined;
    if (bunFfi !== undefined && typeof bunFfi === "object") {
      for (const ffiFn of ["dlopen", "cc", "linkSymbols", "cfunction"] as const) {
        const origFfi = bunFfi[ffiFn];
        if (typeof origFfi !== "function") continue;
        set(bunFfi, ffiFn, guardFn(`Bun.FFI.${ffiFn}`, origFfi, () => "native FFI", "native-addon"));
      }
    }
    for (const zstdName of ["zstdCompress", "zstdDecompress"] as const) {
      const origZstd = bun[zstdName];
      if (typeof origZstd !== "function") continue;
      set(bun, zstdName, function (this: unknown, ...args: unknown[]) {
        const c = h();
        if (c === null) return (origZstd as AnyFn).apply(bun, args);
        return gateLocalIo(opLabel(`Bun.${zstdName}`), () => Promise.resolve((origZstd as AnyFn).apply(bun, args)));
      });
    }
    const bunPassword = bun["password"] as Record<string, unknown> | undefined;
    if (bunPassword !== undefined && typeof bunPassword === "object") {
      for (const pwName of ["hash", "verify"] as const) {
        const origPw = bunPassword[pwName];
        if (typeof origPw !== "function") continue;
        set(bunPassword, pwName, function (this: unknown, ...args: unknown[]) {
          const c = h();
          if (pwName === "hash") watched(c, "unhooked-time", "Bun.password.hash()");
          if (c === null) return (origPw as AnyFn).apply(bunPassword, args);
          return gateLocalIo(opLabel(`Bun.password.${pwName}`), () => Promise.resolve((origPw as AnyFn).apply(bunPassword, args)));
        });
      }
      const origHashSync = bunPassword["hashSync"];
      if (typeof origHashSync === "function") {
        set(bunPassword, "hashSync", function (this: unknown, ...args: unknown[]) {
          watched(h(), "unhooked-time", "Bun.password.hashSync()");
          return (origHashSync as AnyFn).apply(bunPassword, args);
        });
      }
    }
    const BunGlob = bun["Glob"] as { prototype?: Record<string, unknown> } | undefined;
    if (BunGlob?.prototype !== undefined && typeof BunGlob.prototype["scan"] === "function") {
      const origScan = BunGlob.prototype["scan"] as AnyFn;
      set(BunGlob.prototype, "scan", function scan(this: unknown, ...args: unknown[]) {
        const iter = origScan.apply(this, args) as AsyncIterableIterator<unknown>;
        const c = h();
        if (c === null || iter === null || typeof iter !== "object" || typeof iter.next !== "function") return iter;
        const origNext = iter.next.bind(iter);
        const origReturn = typeof iter.return === "function" ? iter.return.bind(iter) : undefined;
        iter.next = (...nArgs: unknown[]) => trackLocalIo((origNext as AnyFn)(...nArgs) as Promise<IteratorResult<unknown>>);
        if (origReturn !== undefined) {
          iter.return = (...rArgs: unknown[]) => trackLocalIo((origReturn as AnyFn)(...rArgs) as Promise<IteratorResult<unknown>>);
        }
        return iter;
      });
    }
    if (raw.bunRandomUUIDv7 !== undefined) {
      const rawV7 = raw.bunRandomUUIDv7 as (e?: string, t?: number | Date) => string;
      set(bun, "randomUUIDv7", function randomUUIDv7(encoding?: string, timestamp?: number | Date): string | Buffer {
        const c = h();
        if (c === null) return rawV7(encoding, timestamp);
        watched(c, "unhooked-time", "Bun.randomUUIDv7()");
        const ms = timestamp === undefined ? msOf(c.nowNs()) : typeof timestamp === "number" ? timestamp : timestamp.getTime();
        const bytes = c.uuidV7(ms);
        if (encoding === "buffer") return Buffer.from(bytes);
        if (encoding === "base64" || encoding === "base64url") return Buffer.from(bytes).toString(encoding);
        return formatUuid(bytes);
      });
    }
    const rawWrite = bun["write"] as AnyFn;
    set(bun, "write", function write(this: unknown, ...args: unknown[]) {
      const dest = args[0];
      const destPath = typeof dest === "string" || dest instanceof URL ? dest : (dest as { name?: string } | null)?.name;
      return gateLocalIo(opLabel("Bun.write", destPath), () => {
        const p = rawWrite.apply(bun, args) as Promise<unknown>;
        if (destPath !== undefined) return p.then((res) => { notifyVirtualFsMutation(destPath, "change"); return res; });
        return p;
      });
    });
    const rawFile = bun["file"] as AnyFn;
    set(bun, "file", function file(this: unknown, ...args: unknown[]) {
      const f = rawFile.apply(bun, args) as object;
      // A file descriptor may be a pipe or a socket (tear's own channel): only paths are local I/O.
      return typeof args[0] === "number" ? f : trackBunFile(f, args[0]);
    });
  }

  // --- Blobs made from a file's blob.
  for (const name of ["Blob", "File"] as const) {
    const Raw = g[name] as BlobClass | undefined;
    if (Raw === undefined) continue;
    const Wrapped = blobClass(Raw);
    // Bun's `File` shares `Blob`'s prototype, whose constructor is `Blob`.
    if (Raw.prototype.constructor === Raw) set(Raw.prototype, "constructor", Wrapped);
    set(globalThis, name, Wrapped);
  }
  if (!isBunRuntime && typeof Blob === "function") hookBlobClones(set);

  // --- The network: clients.
  const RawRequest = g["Request"] as typeof Request;
  const rawClone = RawRequest.prototype.clone;
  const noted = (req: Request, streamed: boolean): Request => {
    if (streamed) streamBodied.add(req);
    return req;
  };
  set(RawRequest.prototype, "clone", function clone(this: Request): Request {
    return noted(rawClone.call(this), streamBodied.has(this));
  });
  const TearRequest: typeof Request = new Proxy(RawRequest, {
    construct(target, args: [Request | string | URL, RequestInit?], newTarget) {
      const req = Reflect.construct(target, args, newTarget === TearRequest ? target : newTarget) as Request;
      const [input, init] = args;
      const body = init?.body ?? null;
      return noted(req, body === null ? streamBodied.has(input as Request) : typeof body === "object" && Symbol.asyncIterator in body);
    },
  });
  set(RawRequest.prototype, "constructor", TearRequest);
  set(globalThis, "Request", TearRequest);
  const rawFetch = raw.fetch;
  const tearFetch = function fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const c = h();
    // Thrown, not rejected: the escape is recorded either way, and a throw can't go unhandled.
    if (c !== null && c.mode === "watch") throw escapeOn(c, "unhooked-traffic", `fetch(${urlOf(input)})`);
    const t = currentNetTarget();
    if (t !== null) return t.fetch(input, init);
    if (c?.fetch !== undefined) return c.fetch(input, init);
    const off = offTurn(c, "fetch", urlOf(input));
    if (off !== null) return Promise.reject(off);
    const res = rawFetch(input, init);
    return hasRing1TrafficPolicy() ? res : trackLocalIo(res);
  };
  set(globalThis, "fetch", Object.assign(tearFetch, { preconnect: (_url: string | URL) => {} }));

  const RawWebSocket = g["WebSocket"] as (new (url: string | URL, protocols?: string | string[]) => WebSocket) | undefined;
  if (RawWebSocket !== undefined) {
    const TearWebSocket = function WebSocket(this: unknown, url: string | URL, protocols?: string | string[] | Record<string, unknown>): unknown {
      const c = h();
      const t = currentNetTarget();
      // The real one reads its own arguments.
      if (t === null && (c === null ? state().targets.size === 0 : c.mode !== "watch" && hasRing1TrafficPolicy())) {
        return Reflect.construct(RawWebSocket, protocols === undefined ? [url] : [url, protocols], new.target ?? TearWebSocket);
      }
      // Bad arguments throw whatever the destination, and open nothing: they aren't an escape.
      const asked = socketArguments(t?.engine?.() ?? (isBunRuntime ? "bun" : "node"), url, protocols);
      watched(c, "unhooked-traffic", `new WebSocket(${asked.url})`);
      if (t !== null) {
        if (t.webSocket === undefined) throw t.escape("WebSocket", asked.url);
        const socket = t.webSocket(asked) as TearClientWebSocket;
        if (new.target === undefined || (new.target as unknown) === TearWebSocket) return socket;
        // An object apart, so the subclass's members never replace the socket's own.
        const instance = Reflect.construct(EventTarget, [], new.target) as EventTarget;
        socket[INSTANCE] = instance;
        inBandSockets.set(instance, socket);
        routeAccessors();
        return instance;
      }
      refuseOffTurn(c, "WebSocket", asked.url);
      throw escapeOn(c!, "unhooked-traffic", `new WebSocket(${asked.url})`);
    } as unknown as typeof WebSocket;
    const { proto, routeAccessors } = socketPrototype(RawWebSocket.prototype, SOCKET_KEYS, inBandSocket);
    // `proto` inherits its `constructor`, set on the native one below: an app may freeze `proto`, for good.
    // One the app gives it goes with the trial.
    saved.push({ target: proto, key: "constructor", descriptor: undefined });
    Object.defineProperty(TearWebSocket, "prototype", { value: proto, writable: false });
    // Node knows an EventTarget by a static of its class, which a subclass inherits through this one.
    Object.setPrototypeOf(TearWebSocket, EventTarget);
    Object.defineProperty(TearWebSocket, Symbol.hasInstance, {
      value(this: unknown, value: unknown): boolean {
        if (Function.prototype[Symbol.hasInstance].call(this, value)) return true;
        if (this !== TearWebSocket || typeof value !== "object" || value === null) return false;
        if (value === proto || value === TearBunClientWebSocket.prototype) return false;
        for (let p = Object.getPrototypeOf(value); p !== null; p = Object.getPrototypeOf(p)) {
          if (p === RawWebSocket.prototype || p === TearClientWebSocket.prototype) return true;
        }
        return false;
      },
    });
    set(RawWebSocket.prototype, "constructor", TearWebSocket);
    for (const [k, v] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) {
      Object.defineProperty(TearWebSocket, k, { value: v, enumerable: true });
    }
    set(globalThis, "WebSocket", TearWebSocket);
  }

  // One class for the process: a module kept across trials keeps `instanceof XMLHttpRequest`.
  set(globalThis, "XMLHttpRequest", (tearXhr ??= makeXhr()));

  // --- The network: servers and everything else that escapes.
  if (bun !== undefined) {
    const rawServe = bun["serve"] as AnyFn;
    set(bun, "serve", function serve(options: unknown): unknown {
      const t = currentNetTarget();
      if (t !== null) return t.captureServe(options);
      const c = h();
      refuseOffTurn(c, "Bun.serve", "a server");
      if (c !== null && (c.mode === "watch" || !hasRing1TrafficPolicy())) throw escapeOn(c, "unhooked-traffic", "Bun.serve()");
      return rawServe.call(bun, options);
    });
    const guard = (name: string, where: (args: unknown[]) => string) => {
      const original = bun[name] as AnyFn | undefined;
      if (typeof original !== "function") return;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        blocked(`Bun.${name}`, where(args));
        return original.apply(bun, args);
      };
      set(bun, name, Object.assign(wrapped, original));
    };
    guard("connect", socketDestination);
    guard("listen", listenDestination);
    const rawSpawn = bun["spawn"] as AnyFn | undefined;
    if (typeof rawSpawn === "function") {
      const spawn = function spawn(this: unknown, ...args: unknown[]) {
        const routed = routedSpawn("Bun.spawn", args);
        if (routed !== null) return routed.value;
        blocked("Bun.spawn", commandDestination(args));
        const child = rawSpawn.apply(bun, args);
        if (inChildProcessSpawn === 0) {
          const c = currentTimeHandler();
          if (c !== null && c.mode === "patch" && hasRing1TrafficPolicy()) {
            attachVirtualChildPid(child, c);
          }
        }
        return child;
      };
      set(bun, "spawn", Object.assign(spawn, rawSpawn));
    }
    const rawSpawnSync = bun["spawnSync"] as AnyFn | undefined;
    if (typeof rawSpawnSync === "function") {
      const spawnSync = function spawnSync(this: unknown, ...args: unknown[]) {
        blocked("Bun.spawnSync", commandDestination(args));
        const c = inChildProcessSpawn === 0 ? currentTimeHandler() : null;
        const preVpid =
          c !== null && c.mode === "patch" && hasRing1TrafficPolicy()
            ? prepareSyncVirtualChildPid(c)
            : undefined;
        const out = rawSpawnSync.apply(bun, args);
        if (preVpid !== undefined && c !== null) {
          attachVirtualChildPid(out, c, true, preVpid);
        }
        return out;
      };
      set(bun, "spawnSync", Object.assign(spawnSync, rawSpawnSync));
    }
    guard("udpSocket", () => "a UDP socket");
    // `Bun.dns` itself is read-only, but its methods are writable.
    const bunDns = bun["dns"] as Record<string, unknown> | undefined;
    if (bunDns !== undefined) {
      for (const name of [...DNS_LOOKUPS, "prefetch"]) {
        const original = bunDns[name];
        if (typeof original !== "function") continue;
        set(bunDns, name, function (this: unknown, ...args: unknown[]) {
          blocked(`Bun.dns.${name}`, dnsDestination(args));
          return (original as AnyFn).apply(bunDns, args);
        });
      }
    }
    // Bun's native clients open their own sockets, past `node:net` and `fetch`.
    for (const [name, what] of NATIVE_CLIENTS) {
      const original = bun[name];
      if ((typeof original === "function" || (typeof original === "object" && original !== null)) && Object.getOwnPropertyDescriptor(bun, name)?.writable) {
        set(bun, name, guardClient(`Bun.${name}`, original as object, what));
      }
    }
    const rawShell = bun["$"] as AnyFn | undefined;
    if (typeof rawShell === "function") {
      const shell = function $(this: unknown, ...args: unknown[]) {
        blocked("Bun.$", shellDestination(args));
        return rawShell.apply(this, args);
      };
      Object.setPrototypeOf(shell, rawShell);
      set(bun, "$", shell);
    }
  }
  const RawWorker = g["Worker"] as (new (...args: unknown[]) => object) | undefined;
  if (RawWorker !== undefined) set(globalThis, "Worker", guardClass("Worker", RawWorker, workerDestination, saved));
  const RawShadowRealm = g["ShadowRealm"] as (new (...args: unknown[]) => object) | undefined;
  if (typeof RawShadowRealm === "function") {
    set(globalThis, "ShadowRealm", guardClass("ShadowRealm", RawShadowRealm, () => "a ShadowRealm", saved, "always"));
  }
  return saved;
}

// ---------------------------------------------------------------------------------------------
// Pieces the wrappers use

export function formatUuid(b: Uint8Array): UUID {
  let hex = "";
  for (let i = 0; i < 16; i++) hex += b[i]!.toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A UUIDv4 from 16 bytes `fill` provides. */
export function uuidV4From(fill: (bytes: Uint8Array) => void): UUID {
  const b = new Uint8Array(16);
  fill(b);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  return formatUuid(b);
}

/** Bun's native network clients (`Bun.SQL`, `Bun.redis`, `Bun.s3`, …) and what each connects to. */
const NATIVE_CLIENTS = [
  ["SQL", "a SQL database"],
  ["sql", "a SQL database"],
  ["postgres", "a SQL database"],
  ["RedisClient", "a Redis server"],
  ["redis", "a Redis server"],
  ["S3Client", "an S3 endpoint"],
  ["s3", "an S3 endpoint"],
] as const;

/**
 * A native client (a class, a tagged-template function or a default instance) whose every use
 * (calling it, constructing it, calling one of its methods) fails as an escape while a platform or
 * runtime is in charge, and is the original otherwise.
 */
function guardClient(api: string, client: object, destination: string): object {
  return new Proxy(client, {
    apply(target, self, args) {
      blocked(api, destination);
      return Reflect.apply(target as AnyFn, self, args);
    },
    construct(target, args, newTarget) {
      blocked(api, destination);
      return Reflect.construct(target as new (...a: unknown[]) => object, args, newTarget as new (...a: unknown[]) => object);
    },
    get(target, key, receiver) {
      if (typeof key === "symbol") return Reflect.get(target, key, receiver);
      const v = Reflect.get(target, key, target) as unknown;
      if (typeof v !== "function" || key === "constructor" || key === "prototype") return v;
      return function (this: unknown, ...args: unknown[]) {
        blocked(`${api}.${String(key)}`, destination);
        return (v as AnyFn).apply(target, args);
      };
    },
  });
}

/**
 * A class that fails as an escape while a platform or runtime is in charge, and is itself otherwise.
 * T20: Uses a Proxy + fresh prototype whose `constructor` is `Guarded` so `Worker.prototype.constructor`
 * and `Object.getPrototypeOf(Worker)` never leak the raw unguarded constructor.
 */
function guardClass<C extends new (...args: unknown[]) => object>(
  api: string,
  Raw: C,
  where: (args: unknown[]) => string,
  saved?: Saved[],
  policy: BlockPolicy = "traffic",
): C {
  const rawProto = (Raw as unknown as { prototype?: object | null }).prototype ?? Object.prototype;
  const Guarded = function (this: unknown, ...args: unknown[]) {
    blocked(api, where(args), policy);
    return Reflect.construct(Raw, args, new.target ?? Raw);
  } as unknown as C;
  const proto = Object.create(rawProto);
  Object.defineProperty(Guarded, "prototype", { value: proto, writable: false });
  const proxy: C = new Proxy(Guarded, {
    apply(_target, _self, args) {
      blocked(api, where(args), policy);
      return Reflect.construct(Raw, args);
    },
    construct(_target, args, newTarget) {
      blocked(api, where(args), policy);
      return Reflect.construct(Raw, args, newTarget === proxy || newTarget === Guarded ? Raw : newTarget);
    },
  });
  Object.defineProperty(proto, "constructor", { value: proxy, writable: true, configurable: true });
  // Close Object.getPrototypeOf(Worker.prototype).constructor bypass by replacing Raw.prototype.constructor too.
  if (rawProto !== Object.prototype) {
    if (saved !== undefined) {
      replace(saved, rawProto, "constructor", proxy);
    } else {
      try {
        Object.defineProperty(rawProto, "constructor", { value: proxy, writable: true, configurable: true });
      } catch {
        // Non-configurable prototype constructor: leave as-is.
      }
    }
  }
  return proxy;
}

/** One item in `structuredClone`'s transfer list, derived from the active runtime's own types. */
type Transferable = NonNullable<NonNullable<Parameters<typeof structuredClone>[1]>["transfer"]>[number];

/** `postMessage`'s transfer list: its second argument is the list itself, or `{ transfer }`. */
function transferOf(options: unknown): Transferable[] | undefined {
  if (options === undefined || options === null || typeof options === "function") return undefined;
  const list = typeof options !== "object" || Symbol.iterator in options ? options : (options as { transfer?: unknown }).transfer;
  if (typeof list === "object" && list !== null && Symbol.iterator in list) return [...(list as Iterable<Transferable>)];
  // Anything else goes to structuredClone as it is, which throws as postMessage would.
  return list as Transferable[] | undefined;
}

/**
 * What a transferred `value` is when it would go on talking through a native port, whose messages
 * arrive in an order of their own. (Bun can't transfer a stream: structuredClone refuses it.)
 */
function nativeTransfer(value: unknown): string | null {
  for (const name of isBunRuntime ? ["MessagePort"] : ["MessagePort", "ReadableStream", "WritableStream", "TransformStream"]) {
    // Looked up by name: a test environment may lack some of them.
    const Class = (globalThis as Record<string, unknown>)[name];
    if (typeof Class === "function" && value instanceof Class) return name;
  }
  return null;
}

/** Runs a callback in no async context of the app's: this module loads outside any. */
const inNoContext = captureContext();

/**
 * A `MessageChannel` whose messages are zero-delay virtual tasks under a patching handler. As in
 * Node and Bun, a port delivers while it has a `message` listener and queues while it has none.
 * A message's task is made when it's posted. If nobody listens when it fires, the message waits
 * without a task, so it never keeps the node busy, and gets a new one with the next listener.
 */
function makeMessageChannel(h: () => TimeHandler | null): typeof MessageChannel {
  const RawChannel = raw.MessageChannel;
  class TearMessagePort extends EventTarget {
    onmessageerror: ((ev: MessageEvent) => unknown) | null = null;
    other: TearMessagePort | null = null;
    closed = false;
    private messageHandler: ((ev: MessageEvent) => unknown) | null = null;
    private refd = true;
    /** Messages not delivered yet, oldest first; each of `pendingTimers` delivers the first one then. */
    private readonly queue: unknown[] = [];
    private readonly pendingTimers = new Set<TearTimerHandle>();
    private readonly handler: TimeHandler;
    private readonly inContext: typeof inNoContext;

    constructor(handler: TimeHandler, inContext: typeof inNoContext) {
      super();
      this.handler = handler;
      this.inContext = inContext;
    }
    get onmessage(): ((ev: MessageEvent) => unknown) | null {
      return this.messageHandler;
    }
    set onmessage(fn: ((ev: MessageEvent) => unknown) | null) {
      this.messageHandler = typeof fn === "function" ? fn : null;
      this.pump();
    }
    override addEventListener(...args: Parameters<EventTarget["addEventListener"]>): void {
      super.addEventListener(...args);
      this.pump();
    }
    postMessage(data: unknown, options?: unknown): void {
      const transfer = transferOf(options);
      for (const item of Array.isArray(transfer) ? (transfer as unknown[]) : []) {
        const what = item instanceof TearMessagePort ? "MessagePort" : nativeTransfer(item);
        if (what !== null) blocked("MessagePort.postMessage()", `a transferred ${what} (not hooked)`, "always");
      }
      // Cloned first: a closed port still detaches what it's given, and still refuses what can't be cloned.
      const copy = structuredClone(data, { transfer });
      const target = this.other;
      if (this.closed || target === null || target.closed) return;
      target.queue.push(copy);
      target.schedule();
    }
    private get listening(): boolean {
      return this.messageHandler !== null || getEventListeners(this, "message").length > 0;
    }
    /** Once someone listens, schedules the messages whose task fired while nobody did. */
    private pump(): void {
      if (this.closed || !this.listening) return;
      while (this.pendingTimers.size < this.queue.length) this.schedule();
    }
    private schedule(): void {
      const handle = this.handler.timer(
        "macrotask",
        () => {
          this.pendingTimers.delete(handle);
          if (this.closed || !this.listening) return;
          const ev = new MessageEvent("message", { data: this.queue.shift() });
          this.inContext(() => {
            this.messageHandler?.(ev);
            this.dispatchEvent(ev);
          });
        },
        0,
        false,
        this,
      );
      this.pendingTimers.add(handle);
      if (!this.refd) handle.unref?.();
    }
    /** Nothing to do: a listener starts the port. (After `start()` with none, Node drops messages; Bun keeps them, as here.) */
    start(): void {}
    close(): void {
      this.closed = true;
      this.queue.length = 0;
      for (const handle of this.pendingTimers) handle.close();
      this.pendingTimers.clear();
    }
    ref(): void {
      this.refd = true;
      for (const handle of this.pendingTimers) handle.ref?.();
    }
    unref(): void {
      this.refd = false;
      for (const handle of this.pendingTimers) handle.unref?.();
    }
    hasRef(): boolean {
      return this.refd;
    }
  }
  const TearMessageChannel = function (this: unknown): unknown {
    const c = h();
    if (c === null) return new RawChannel();
    watched(c, "unhooked-time", "new MessageChannel()");
    // Listeners run in the context the channel was made in on Node, and in none on Bun.
    const inContext = isBunRuntime ? inNoContext : captureContext();
    const port1 = new TearMessagePort(c, inContext);
    const port2 = new TearMessagePort(c, inContext);
    port1.other = port2;
    port2.other = port1;
    return { port1, port2 };
  };
  Object.defineProperty(TearMessageChannel, "name", { value: "MessageChannel" });
  return TearMessageChannel as unknown as typeof MessageChannel;
}

const BUN_FILE_READS = ["text", "json", "arrayBuffer", "bytes", "exists", "write", "delete", "unlink", "formData", "blob"] as const;

/** A `Bun.file` whose reads and writes count as local I/O (and gate under `--schedule`). */
function trackBunFile(file: object, pathArg?: unknown): object {
  for (const name of BUN_FILE_READS) {
    const original = (file as Record<string, unknown>)[name];
    if (typeof original !== "function") continue;
    Object.defineProperty(file, name, {
      value: function (this: unknown, ...args: unknown[]) {
        const c = currentTimeHandler();
        if (c?.gateAsync !== undefined && !isGateBypassed()) {
          return gateLocalIo(opLabel(`Bun.file.${name}`, pathArg), () => {
            const out = (original as AnyFn).apply(file, args);
            if (out instanceof Promise && (name === "write" || name === "delete" || name === "unlink") && pathArg !== undefined) {
              return out.then((res) => { notifyVirtualFsMutation(pathArg, name === "write" ? "change" : "rename"); return res; });
            }
            return Promise.resolve(out);
          });
        }
        const out = (original as AnyFn).apply(file, args);
        if (out instanceof Promise && (name === "write" || name === "delete" || name === "unlink") && pathArg !== undefined) {
          return trackLocalIo(out.then((res) => { notifyVirtualFsMutation(pathArg, name === "write" ? "change" : "rename"); return res; }));
        }
        return out instanceof Promise ? trackLocalIo(out) : out;
      },
      configurable: true,
      writable: true,
    });
  }
  return file;
}

// --- XMLHttpRequest over the hooked fetch.

let tearXhr: unknown;

/** Response headers a script never reads through XMLHttpRequest (forbidden response-header names). */
const HIDDEN_RESPONSE_HEADERS = new Set(["set-cookie", "set-cookie2"]);

// The text of a body follows Chromium, as `browser()`'s XMLHttpRequest does (`hosts/browser/src/page/shim.js`).

const MIME_ESSENCE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+$/;
/** A type `overrideMimeType()` takes: every parameter needs a value, and only spaces and tabs can stand around it. */
const MEDIA_TYPE = /^[ \t]*[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+[ \t]*(;[ \t]*[\w!#$%&'*+.^`{|}~\x7f-]+[ \t]*=[ \t]*([\w!#$%&'*+.^`{|}~\x7f-]+|"(\\[^]|[^"\\])*")[ \t]*)*$/;
/** The encoding in an XML declaration. Only the first `encoding` counts, even if it has no value. */
const XML_ENCODING = /^<\?xml[^>]*?encoding(?:[^!-\x7f]*=[^!-\x7f]*(["'])([^\t\n\f\r >]*?)\1)?/;

/** Encodings browsers know but don't decode: a whole body becomes one U+FFFD. TextDecoder refuses the names. */
const REPLACEMENT = /^(csiso2022kr|hz-gb-2312|iso-2022-(cn(-ext)?|kr)|replacement)$/i;

/** Whether a response is XML, as one with no type or a broken one is, and the charset it names. */
function xhrMime(own: string | null, override: string | null): { xml: boolean; charset: string } {
  const essence = (override ?? own ?? "").split(";")[0]!.trim().toLowerCase();
  // Chromium finds no charset in an overriding type that starts with the word, and then keeps the response's own.
  let charset = (override !== null && !/^charset/i.test(override) && /[\0- ;]charset[\0- ]*=[\0- "']*([^\0- "';]*)/i.exec(override)?.[1]) || "";
  for (const p of (own ?? "").split(";").slice(1)) charset ||= /^\s*charset\s*=\s*"?([^"\s]+)/i.exec(p)?.[1] ?? "";
  return { xml: !MIME_ESSENCE.test(essence) || /^(text|application)\/xml$|[^/]\+xml$/.test(essence), charset };
}

/** Decodes a body by its byte order mark, then by its charset, then by its XML declaration if it's `xml`, then as UTF-8. */
function xhrText(body: ArrayBuffer, { xml, charset }: { xml: boolean; charset: string }): string {
  const bytes = new Uint8Array(body);
  const decode = (name: string, inText = false): string | null => {
    if (REPLACEMENT.test(name)) return bytes.length === 0 ? "" : "\ufffd";
    let d: TextDecoder;
    try {
      d = new TextDecoder(name as ConstructorParameters<typeof TextDecoder>[0]);
    } catch {
      return null;
    }
    const utf16 = d.encoding.startsWith("utf-16");
    // A declaration that could be read so far isn't in UTF-16, whatever it says.
    if (utf16 && inText) return decode("utf-8");
    // Half a UTF-16 character at the end is dropped, where a flushed TextDecoder gives U+FFFD.
    return d.decode(bytes, { stream: utf16 });
  };
  const [a, b, c] = bytes;
  const mark = a === 0xef && b === 0xbb && c === 0xbf ? "utf-8" : a === 0xff && b === 0xfe ? "utf-16le" : a === 0xfe && b === 0xff ? "utf-16be" : "";
  let text = decode(mark || charset);
  if (text === null && xml && bytes.length >= 8) {
    const latin1 = (end: number) => new TextDecoder("latin1").decode(bytes.subarray(0, end));
    const start = latin1(6);
    // UTF-16 shows in the first bytes, even if the declaration never ends.
    if (start === "<\0?\0x\0") text = decode("utf-16le");
    else if (start === "\0<\0?\0x") text = decode("utf-16be");
    else if (start.startsWith("<?xml")) {
      const declared = XML_ENCODING.exec(latin1(bytes.indexOf(0x3e) + 1))?.[2];
      if (declared !== undefined) text = decode(declared, true);
    }
  }
  return text ?? decode("utf-8")!;
}

function makeXhr(): unknown {
  const UNSENT = 0;
  const OPENED = 1;
  const HEADERS_RECEIVED = 2;
  const LOADING = 3;
  const DONE = 4;
  class TearXMLHttpRequest extends EventTarget {
    static readonly UNSENT = UNSENT;
    static readonly OPENED = OPENED;
    static readonly HEADERS_RECEIVED = HEADERS_RECEIVED;
    static readonly LOADING = LOADING;
    static readonly DONE = DONE;
    readonly UNSENT = UNSENT;
    readonly OPENED = OPENED;
    readonly HEADERS_RECEIVED = HEADERS_RECEIVED;
    readonly LOADING = LOADING;
    readonly DONE = DONE;
    readyState = UNSENT;
    status = 0;
    statusText = "";
    responseURL = "";
    responseType: "" | "text" | "json" | "arraybuffer" | "blob" = "";
    response: unknown = "";
    timeout = 0;
    withCredentials = false;
    readonly upload = new EventTarget();
    onreadystatechange: ((ev: Event) => unknown) | null = null;
    onload: ((ev: Event) => unknown) | null = null;
    onloadend: ((ev: Event) => unknown) | null = null;
    onloadstart: ((ev: Event) => unknown) | null = null;
    onerror: ((ev: Event) => unknown) | null = null;
    onabort: ((ev: Event) => unknown) | null = null;
    ontimeout: ((ev: Event) => unknown) | null = null;
    onprogress: ((ev: Event) => unknown) | null = null;
    private method = "GET";
    private url = "";
    private requestHeaders = new Headers();
    private responseHeaders: Headers | null = null;
    private text = "";
    private controller: AbortController | null = null;
    private override: string | null = null;

    constructor() {
      super();
      const c = currentTimeHandler();
      watched(c, "unhooked-traffic", "new XMLHttpRequest()");
    }

    get responseText(): string {
      if (this.responseType !== "" && this.responseType !== "text") {
        throw new DOMException(
          `The value is only accessible if the object's 'responseType' is '' or 'text' (was '${this.responseType}').`,
          "InvalidStateError",
        );
      }
      return this.text;
    }

    private clearResponse(): void {
      this.status = 0;
      this.statusText = "";
      this.responseURL = "";
      this.responseHeaders = null;
      this.text = "";
      this.response = this.responseType === "" || this.responseType === "text" ? "" : null;
    }

    open(method: string, url: string | URL, async = true): void {
      if (async === false) throw new DOMException("synchronous XMLHttpRequest isn't supported under tear", "InvalidAccessError");
      const prev = this.controller;
      this.controller = null;
      prev?.abort(new DOMException("The operation was aborted.", "AbortError"));
      this.clearResponse();
      this.requestHeaders = new Headers();
      this.method = method.toUpperCase();
      this.url = String(url);
      this.readyState = OPENED;
      this.fire("readystatechange");
    }

    setRequestHeader(name: string, value: string): void {
      if (this.readyState !== OPENED) throw new DOMException("setRequestHeader before open", "InvalidStateError");
      this.requestHeaders.append(name, value);
    }

    getResponseHeader(name: string): string | null {
      // Set-Cookie never reaches a script, as in a browser.
      if (HIDDEN_RESPONSE_HEADERS.has(String(name).toLowerCase())) return null;
      return this.responseHeaders?.get(name) ?? null;
    }

    getAllResponseHeaders(): string {
      if (this.responseHeaders === null) return "";
      let out = "";
      this.responseHeaders.forEach((v, k) => {
        if (!HIDDEN_RESPONSE_HEADERS.has(k)) out += `${k}: ${v}\r\n`;
      });
      return out;
    }

    overrideMimeType(mime: string): void {
      if (this.readyState >= LOADING) throw new DOMException("overrideMimeType once the response is loading", "InvalidStateError");
      const type = String(mime);
      this.override = MEDIA_TYPE.test(type) ? type : "application/octet-stream";
    }

    send(body?: RequestInit["body"]): void {
      if (this.readyState !== OPENED) throw new DOMException("send before open", "InvalidStateError");
      const controller = new AbortController();
      this.controller = controller;
      const init: RequestInit = { method: this.method, headers: this.requestHeaders, signal: controller.signal };
      if (body !== undefined && body !== null && this.method !== "GET" && this.method !== "HEAD") init.body = body;
      this.fire("loadstart");
      let url: string;
      try {
        url = new URL(this.url, (globalThis as { location?: { href: string } }).location?.href).href;
      } catch {
        url = this.url;
      }
      const onError = (err: unknown): void => {
        if (this.controller !== controller) return;
        this.controller = null;
        this.clearResponse();
        this.readyState = DONE;
        this.fire("readystatechange");
        this.fire(err instanceof DOMException && err.name === "AbortError" ? "abort" : "error");
        this.fire("loadend");
      };
      const sent = (globalThis.fetch as typeof fetch)(url, init);
      sent.then(async (res) => {
        if (this.controller !== controller) return;
        this.status = res.status;
        this.statusText = res.statusText;
        this.responseURL = url;
        this.responseHeaders = res.headers;
        this.readyState = HEADERS_RECEIVED;
        this.fire("readystatechange");
        if (this.controller !== controller) return;
        this.readyState = LOADING;
        this.fire("readystatechange");
        if (this.controller !== controller) return;
        let buf: ArrayBuffer;
        try {
          buf = await res.arrayBuffer();
        } catch (err) {
          onError(err);
          return;
        }
        if (this.controller !== controller) return;
        const isText = this.responseType === "" || this.responseType === "text";
        const mime = xhrMime(res.headers.get("content-type"), this.override);
        // JSON is always UTF-8, and `"text"` takes no notice of an XML declaration.
        const text = isText ? xhrText(buf, { ...mime, xml: mime.xml && this.responseType === "" }) : new TextDecoder().decode(buf);
        this.controller = null;
        this.text = isText ? text : "";
        this.response =
          this.responseType === "json"
            ? safeJson(text)
            : this.responseType === "arraybuffer"
              ? buf
              : this.responseType === "blob"
                ? new Blob([buf])
                : text;
        this.readyState = DONE;
        this.fire("readystatechange");
        this.fire("progress");
        this.fire("load");
        this.fire("loadend");
      }, onError);
    }

    abort(): void {
      const c = this.controller;
      if (c !== null) {
        this.controller = null;
        c.abort(new DOMException("The operation was aborted.", "AbortError"));
        this.clearResponse();
        this.readyState = DONE;
        this.fire("readystatechange");
        this.fire("abort");
        this.fire("loadend");
        this.readyState = UNSENT;
      } else if (this.readyState === DONE) {
        this.clearResponse();
        this.readyState = UNSENT;
      }
    }

    private fire(type: string): void {
      const ev = new Event(type);
      const prop = (this as unknown as Record<string, unknown>)[`on${type}`];
      if (typeof prop === "function") (prop as (e: Event) => void).call(this, ev);
      this.dispatchEvent(ev);
    }
  }
  return TearXMLHttpRequest;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// --- Destinations, for escape messages.

/** What `node:http` reads of its options to connect. */
export interface HttpOptions {
  protocol?: unknown;
  hostname?: unknown;
  host?: unknown;
  port?: unknown;
  defaultPort?: unknown;
  path?: unknown;
  socketPath?: unknown;
  agent?: { protocol?: unknown; defaultPort?: unknown } | null;
}

/** The options of a `node:http` call, over its URL's, as the engine merges them. */
export function httpOptions(args: unknown[]): HttpOptions {
  const [input, options] = args.map((a) => (typeof a === "function" ? undefined : a)); // a callback's properties aren't options
  const like = input as (URL & { auth?: unknown; path?: unknown }) | null | undefined;
  const url = typeof input === "string" ? new URL(input) : like?.href && like.protocol && like.auth === undefined && like.path === undefined ? like : null;
  return (url === null ? { ...(input as object) } : { ...urlToHttpOptions(url), ...(options as object) }) as HttpOptions;
}

/** The URL `node:http` connects to. A host that only reads as a peer's once parsed (`peer/x`, `x@peer`) gives one that's invalid, so no node's. */
export function httpAddress(o: HttpOptions, protocol = "http:"): string {
  if (o.socketPath) return `unix:${o.socketPath as string}`;
  const host = encodeURIComponent(String(o.hostname || o.host || "localhost")).replaceAll("%3A", ":");
  const path = String(o.path || "/");
  const scheme = (o.protocol || protocol) as string;
  const url = `${scheme}//${host.includes(":") ? `[${host}]` : host}:${Number(o.port || o.defaultPort || o.agent?.defaultPort || (scheme === "https:" ? 443 : 80))}${path.startsWith("/") ? "" : "/"}${path}`;
  return URL.canParse(url) ? new URL(url).href : url;
}

/** Where a `node:http`-style call was going, for the error. */
export function httpDestination(args: unknown[], protocol = "http:"): string {
  try {
    return httpAddress(httpOptions(args), protocol);
  } catch {
    return typeof args[0] === "string" ? args[0] : "(no destination)";
  }
}

function socketDestination(args: unknown[]): string {
  const [a, b] = args;
  if (typeof a === "number") return `${typeof b === "string" ? b : "localhost"}:${a}`;
  if (typeof a === "string") return /^\d+$/.test(a) ? `localhost:${a}` : a;
  if (Array.isArray(a)) return socketDestination(a);
  const o = a as { host?: string; hostname?: string; port?: number; path?: string; unix?: string } | undefined;
  if (o === undefined || typeof o !== "object") return "(no destination)";
  if (o.unix !== undefined) return `unix:${o.unix}`;
  if (o.path !== undefined) return `unix:${o.path}`;
  return `${o.hostname ?? o.host ?? "localhost"}:${o.port ?? "?"}`;
}

function listenDestination(args: unknown[]): string {
  const o = args[0] as { hostname?: string; port?: number; unix?: string } | undefined;
  if (o === undefined || typeof o !== "object") return "a server socket";
  if (o.unix !== undefined) return `unix:${o.unix}`;
  return `${o.hostname ?? "0.0.0.0"}:${o.port ?? 0}`;
}

function commandDestination(args: unknown[]): string {
  const [a, b] = args;
  if (typeof a === "string") return Array.isArray(b) ? [a, ...b].join(" ") : a;
  if (Array.isArray(a)) return a.join(" ");
  const o = a as { cmd?: string[] } | undefined;
  if (o !== undefined && Array.isArray(o.cmd)) return o.cmd.join(" ");
  return "(a process)";
}

function shellDestination(args: unknown[]): string {
  const [strings, ...values] = args as [TemplateStringsArray | string, ...unknown[]];
  if (typeof strings === "string") return strings;
  if (!Array.isArray(strings)) return "(a shell command)";
  let out = "";
  strings.forEach((s, i) => {
    out += s + (i < values.length ? String(values[i]) : "");
  });
  return out.trim();
}

function workerDestination(args: unknown[]): string {
  const [a] = args;
  return a instanceof URL ? a.href : typeof a === "string" ? a : "(a worker)";
}

// ---------------------------------------------------------------------------------------------
// Built-in modules, wrapped once per process

type Mod = Record<string, unknown>;

function setModuleProp(mod: Mod, key: string, value: unknown): void {
  const desc = Object.getOwnPropertyDescriptor(mod, key);
  if (desc === undefined || desc.configurable) {
    Object.defineProperty(mod, key, { value, writable: true, configurable: true, enumerable: desc?.enumerable ?? true });
  } else if (desc.writable) {
    mod[key] = value;
  }
}

/**
 * `original`, refused while tear's network is in charge. It keeps the original's properties, and
 * its `util.promisify.custom` is guarded the same way (`promisify(dns.lookup)` resolves to
 * `{ address, family }`, as the original's does). A call `local` gives arguments for never leaves
 * the process: while a platform runs its node, the original gets those instead.
 */
function guardFn(
  api: string,
  original: unknown,
  where: (args: unknown[]) => string,
  policy: BlockPolicy = "traffic",
  local?: (args: unknown[]) => unknown[] | null,
): AnyFn {
  const fn = original as AnyFn | undefined;
  const admit = (args: unknown[]): unknown[] => {
    const inside = local === undefined || currentNetTarget() === null ? null : local(args);
    if (inside === null) blocked(api, where(args), policy);
    return inside ?? args;
  };
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const admitted = admit(args);
    if (fn === undefined) throw new TypeError(`${api} is not available`);
    return fn.apply(this, admitted);
  };
  if (fn === undefined) return wrapped;
  keepProps(wrapped, fn);
  const custom = (fn as unknown as Record<symbol, unknown>)[PROMISIFY_CUSTOM];
  if (typeof custom === "function") {
    Object.defineProperty(wrapped, PROMISIFY_CUSTOM, {
      value: function (this: unknown, ...args: unknown[]) {
        return (custom as AnyFn).apply(this, admit(args));
      },
      configurable: true,
      writable: true,
    });
  }
  return wrapped;
}

/** `node:dns` (and `node:dns/promises`) lookups: tear's network resolves no name but `localhost` (`localhostLookup`), so any other is the real DNS. */
const DNS_LOOKUPS = [
  "lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCaa", "resolveCname", "resolveMx",
  "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse",
] as const;

/** `process.kill`'s target and signal; `why` is left out between turns, where any kill is refused. */
function killDestination(pid: number, signal: string | null, why: string | null): string {
  const target = pid < 0 ? `process group ${-pid}` : `PID ${pid}`;
  return `${target} (${signal ?? 0})${why === null ? "" : `, ${why}`}`;
}

function describeArg(v: unknown): string {
  if (typeof v === "string") return `type string ('${v}')`;
  if (typeof v === "number") return `type number (${v})`;
  return v === null || v === undefined ? String(v) : `type ${typeof v}`;
}

/**
 * `lookup("localhost")` asked for the loopback address itself: `127.0.0.1`, or `::1` for family 6.
 * The engine still checks the options, and answers an address on the next tick, resolving nothing.
 */
function localhostLookup(args: unknown[]): unknown[] | null {
  const [name, options] = args;
  if (typeof name !== "string" || name.toLowerCase() !== "localhost") return null;
  const family = typeof options === "object" && options !== null ? (options as { family?: unknown }).family : options;
  return [family === 6 || family === "IPv6" ? "::1" : "127.0.0.1", ...args.slice(1)];
}

function dnsDestination(args: unknown[]): string {
  return `DNS ${typeof args[0] === "string" ? args[0] : "(a lookup)"}`;
}

const ESCAPING: Record<string, Record<string, (args: unknown[]) => string>> = {
  "node:net": { connect: socketDestination, createConnection: socketDestination, createServer: () => "a server socket" },
  "node:tls": { connect: socketDestination, createServer: () => "a server socket" },
  "node:dgram": { createSocket: () => "a UDP socket" },
  // `spawn`, `exec` and `execFile` are wrapped by `wrapChildProcess`: a platform may route them.
  "node:child_process": {
    spawnSync: commandDestination,
    execSync: commandDestination,
    execFileSync: commandDestination,
    fork: commandDestination,
  },
};

/**
 * `node:child_process` `spawn`, `exec` and `execFile`: through the platform's spawn service when
 * it routes them (`js({ spawn })`), escapes otherwise. `util.promisify` of `exec` and `execFile`
 * resolves `{ stdout, stderr }` either way.
 */
function wrapChildProcess(m: Mod): void {
  for (const name of ["spawn", "exec", "execFile"] as const) {
    const api: SpawnApi = `node:child_process ${name}`;
    const original = m[name] as AnyFn | undefined;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      const routed = routedSpawn(api, args);
      if (routed !== null) return routed.value;
      blocked(api, commandDestination(args));
      if (original === undefined) throw new TypeError(`${api} is not available`);
      inChildProcessSpawn++;
      let child: unknown;
      try {
        child = original.apply(this, args);
      } finally {
        inChildProcessSpawn--;
      }
      const c = currentTimeHandler();
      if (c !== null && c.mode === "patch" && hasRing1TrafficPolicy()) {
        attachVirtualChildPid(child, c);
      }
      return child;
    };
    if (name !== "spawn") {
      Object.defineProperty(wrapped, PROMISIFY_CUSTOM, { value: promisifiedExec(wrapped), configurable: true, writable: true });
    }
    m[name] = wrapped;
  }
  for (const name of ["fork", "spawnSync", "execSync", "execFileSync"] as const) {
    const original = m[name] as AnyFn | undefined;
    if (typeof original !== "function") continue;
    const isSync = name !== "fork";
    const wrapped = keepProps(function (this: unknown, ...args: unknown[]) {
      const c = isSync && inChildProcessSpawn === 0 ? currentTimeHandler() : null;
      const preVpid =
        c !== null && c.mode === "patch" && hasRing1TrafficPolicy()
          ? prepareSyncVirtualChildPid(c)
          : undefined;
      inChildProcessSpawn++;
      let out: unknown;
      try {
        out = original.apply(this, args);
      } catch (err) {
        if (preVpid !== undefined && c !== null) {
          attachVirtualChildPid(err, c, true, preVpid);
        }
        throw err;
      } finally {
        inChildProcessSpawn--;
      }
      if (isSync) {
        if (preVpid !== undefined && c !== null && name === "spawnSync") {
          attachVirtualChildPid(out, c, true, preVpid);
        }
      } else {
        const asyncHandler = currentTimeHandler();
        if (asyncHandler !== null && asyncHandler.mode === "patch" && hasRing1TrafficPolicy()) {
          attachVirtualChildPid(out, asyncHandler, false);
        }
      }
      return out;
    }, original);
    m[name] = wrapped;
  }
}

/** `util.promisify(exec)`: `{ stdout, stderr }`, the error carrying them, the child on `.child`. */
function promisifiedExec(fn: AnyFn): AnyFn {
  return function (this: unknown, ...args: unknown[]) {
    let child: unknown;
    const promise = new Promise((resolve, reject) => {
      child = fn.call(this, ...args, (err: Error | null, stdout: unknown, stderr: unknown) => {
        if (err !== null) reject(Object.assign(err, { stdout, stderr }));
        else resolve({ stdout, stderr });
      });
    }) as Promise<unknown> & { child?: unknown };
    promise.child = child;
    return promise;
  };
}

const SUBTLE = [
  "digest", "encrypt", "decrypt", "sign", "verify", "importKey", "exportKey", "generateKey", "deriveBits", "deriveKey",
  "wrapKey", "unwrapKey", "getPublicKey", "encapsulateBits", "encapsulateKey", "decapsulateBits", "decapsulateKey",
] as const;

function synthesizeSubtleGenerateKey(
  c: TimeHandler,
  rawImportKey: AnyFn,
  subtle: Record<string, unknown>,
  args: readonly unknown[],
): (() => Promise<unknown>) | null {
  const algo = args[0];
  const extractable = Boolean(args[1]);
  const usages = args[2];
  const algoName = (typeof algo === "string" ? algo : (algo as { name?: string } | null)?.name ?? "").toUpperCase();
  if (algoName === "AES-GCM" || algoName === "AES-CBC" || algoName === "AES-CTR" || algoName === "AES-KW") {
    const length = (algo as { length?: unknown } | null)?.length;
    if (typeof length !== "number" || !Number.isInteger(length) || length <= 0 || length % 8 !== 0) return null;
    const rawKey = new Uint8Array(length / 8);
    c.fill(rawKey);
    return () => Promise.resolve(rawImportKey.call(subtle, "raw", rawKey, algo, extractable, usages));
  }
  if (algoName === "HMAC") {
    const spec = algo as { length?: unknown; hash?: unknown } | null;
    const hashName = (typeof spec?.hash === "string" ? spec.hash : (spec?.hash as { name?: string } | null)?.name ?? "").toUpperCase();
    const defaultBits = hashName === "SHA-1" ? 512 : hashName === "SHA-256" ? 512 : hashName === "SHA-384" ? 1024 : hashName === "SHA-512" ? 1024 : 0;
    const bits = typeof spec?.length === "number" && Number.isInteger(spec.length) && spec.length > 0 ? spec.length : defaultBits;
    if (bits <= 0 || bits % 8 !== 0) return null;
    const rawKey = new Uint8Array(bits / 8);
    c.fill(rawKey);
    return () => Promise.resolve(rawImportKey.call(subtle, "raw", rawKey, algo, extractable, usages));
  }
  if (algoName === "ED25519" || algoName === "X25519") {
    const prefix = algoName === "ED25519" ? ED25519_PKCS8_PREFIX : X25519_PKCS8_PREFIX;
    const seed = Buffer.alloc(32);
    c.fill(seed);
    const pkcs8 = Buffer.concat([prefix, seed]);
    const usageArr = Array.isArray(usages) ? (usages as string[]) : [];
    const privUsages = algoName === "ED25519" ? usageArr.filter((u) => u === "sign") : usageArr.filter((u) => u === "deriveKey" || u === "deriveBits");
    const pubUsages = algoName === "ED25519" ? usageArr.filter((u) => u === "verify") : [];
    return async () => {
      const nc = require("node:crypto") as {
        createPrivateKey: (o: unknown) => unknown;
        createPublicKey: (k: unknown) => { export: (o: unknown) => Buffer };
      };
      const privObj = nc.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
      const spki = nc.createPublicKey(privObj).export({ format: "der", type: "spki" });
      const privateKey = await rawImportKey.call(subtle, "pkcs8", pkcs8, algo, extractable, privUsages);
      const publicKey = await rawImportKey.call(subtle, "spki", spki, algo, true, pubUsages);
      return { publicKey, privateKey };
    };
  }
  return null;
}

type Algorithm = string | { name?: string; saltLength?: number };

function algorithmName(a: unknown): string {
  return (typeof a === "string" ? a : ((a as { name?: string } | null)?.name ?? "")).toUpperCase();
}

/**
 * Why a `subtle` call draws OS entropy tear can't seed, or `null` when it's deterministic:
 * `generateKey` and the KEM encapsulations (every algorithm), ECDSA and RSA-PSS signatures (a
 * random nonce or salt), and RSA-OAEP encryption and key wrapping (random padding). Digests, HMAC,
 * Ed25519, RSASSA-PKCS1-v1_5, key import/export and derivation, decapsulation, and AES with the
 * caller's IV stay.
 */
export function unseededSubtle(method: string, args: readonly unknown[]): string | null {
  if (method === "generateKey" || method === "encapsulateBits" || method === "encapsulateKey") {
    return `subtle.${method}(${algorithmName(args[0]) || "?"})`;
  }
  const alg = args[0] as Algorithm;
  const name = algorithmName(alg);
  if (method === "sign") {
    if (name === "ECDSA") return "subtle.sign(ECDSA)";
    if (name === "RSA-PSS" && (typeof alg !== "object" || (alg.saltLength ?? 1) > 0)) return "subtle.sign(RSA-PSS)";
  }
  if ((method === "encrypt" || method === "wrapKey") && (name === "RSA-OAEP" || algorithmName(args[3]) === "RSA-OAEP")) {
    return `subtle.${method}(RSA-OAEP)`;
  }
  return null;
}

/** Callback-style `node:fs`: the callback is the last argument (optional for `close`). */
const FS_CALLBACKS = [
  "access", "appendFile", "chmod", "chown", "close", "copyFile", "cp", "exists", "fchmod", "fchown", "fdatasync", "fstat",
  "fsync", "ftruncate", "futimes", "glob", "lchmod", "lchown", "link", "lstat", "lutimes", "mkdir", "mkdtemp", "open",
  "opendir", "read", "readdir", "readFile", "readlink", "readv", "realpath", "rename", "rm", "rmdir", "stat", "statfs",
  "symlink", "truncate", "unlink", "utimes", "write", "writeFile", "writev",
] as const;

/**
 * `node:fs/promises`, by path or descriptor (Bun's also has `close`, `read`, `write` and the other
 * descriptor calls): a call on a descriptor counts only when it's the app's, as in {@link wrapFs}.
 */
const FS_PROMISES = [
  "access", "appendFile", "chmod", "chown", "close", "copyFile", "cp", "exists", "fchmod", "fchown", "fdatasync", "fstat",
  "fsync", "ftruncate", "futimes", "lchown", "link", "lstat", "lutimes", "mkdir", "mkdtemp", "mkdtempDisposable", "open",
  "opendir", "read", "readdir", "readFile", "readlink", "readv", "realpath", "rename", "rm", "rmdir", "stat", "statfs",
  "symlink", "truncate", "unlink", "utimes", "write", "writeFile", "writev",
] as const;

/** A `node:fs/promises` `FileHandle`'s async methods: each returns a promise. */
const FILE_HANDLE = [
  "appendFile", "chmod", "chown", "close", "datasync", "read", "readFile", "readv", "stat", "sync", "truncate", "utimes",
  "write", "writeFile", "writev",
] as const;

const PROMISIFY_CUSTOM = Symbol.for("nodejs.util.promisify.custom");

/** A wrapper that keeps the original's own properties (`util.promisify.custom`, …). */
function keepProps(wrapped: AnyFn, original: AnyFn): AnyFn {
  const props = Object.getOwnPropertyDescriptors(original) as Record<PropertyKey, PropertyDescriptor>;
  for (const key of Reflect.ownKeys(props)) {
    if (key === "prototype") continue;
    // Node makes some originals' promise form (`fs.read`, `dns.lookup`) non-configurable; the
    // wrapper's copy stays configurable, so the wrapper can define its own tracked one.
    const desc = key === PROMISIFY_CUSTOM ? { ...props[key]!, configurable: true } : props[key as string]!;
    try {
      Object.defineProperty(wrapped, key, desc);
    } catch {
      // Not redefinable on the wrapper: leave it.
    }
  }
  return wrapped;
}

/** The descriptors the app opened with `node:fs` this trial (for tests and diagnostics). */
export function appOpenedFds(): number[] {
  return [...state().appFds];
}

/** Whether a call on `fd` is local I/O: only on descriptors the app opened (see {@link wrapFs}). */
function appFd(fd: number | null): boolean {
  return fd === null || state().appFds.has(fd);
}

/**
 * Set while a tracked call runs its original: one it makes synchronously (`dir.read(cb)` calling
 * `this.read()`) is the same operation, not another.
 */
let inTracked = false;

function untracked<A>(fn: () => A): A {
  const outer = inTracked;
  inTracked = true;
  try {
    return fn();
  } finally {
    inTracked = outer;
  }
}

/**
 * A promise-returning function whose promise counts as local I/O. With `byFd`, a leading number is
 * a descriptor, counted only when it's the app's; a `FileHandle`'s methods pass none (their
 * numbers are modes, lengths and owners).
 */
const FS_MUTATIONS = new Set(["writeFile", "appendFile", "rename", "unlink", "rm", "mkdir", "rmdir", "truncate", "copyFile", "cp"]);

const FH_MUTATIONS = new Set(["write", "writeFile", "writev", "appendFile", "truncate"]);
const FH_PATH = Symbol.for("@tear/host/system/hooks/fh-path");

function notifyMutation(name: string, args: unknown[]): void {
  if (isGateBypassed() || !FS_MUTATIONS.has(name)) return;
  const ev = name === "rename" || name === "unlink" || name === "rm" || name === "mkdir" || name === "rmdir" ? "rename" : "change";
  notifyVirtualFsMutation(args[0], ev);
  if ((name === "rename" || name === "copyFile" || name === "cp") && args[1] !== undefined) {
    notifyVirtualFsMutation(args[1], ev);
  }
}

function trackPromised(original: AnyFn, byFd = true, opName = "fs.promise"): AnyFn {
  return keepProps(function (this: unknown, ...args: unknown[]) {
    if (inTracked) return original.apply(this, args);
    const fd = byFd && typeof args[0] === "number" ? args[0] : null;
    if (!appFd(fd)) return untracked(() => original.apply(this, args));
    const c = currentTimeHandler();
    if (c?.gateAsync !== undefined && !isGateBypassed()) {
      const target = byFd ? args[0] : (this as { fd?: number } | null)?.fd;
      return gateLocalIo(opLabel(opName, target), () => Promise.resolve(untracked(() => original.apply(this, args))));
    }
    const out = untracked(() => original.apply(this, args));
    return out instanceof Promise ? trackLocalIo(out) : out;
  }, original);
}

/**
 * A callback-style function whose call counts as local I/O on the node running until its callback
 * runs; called without a callback, it's tracked by the promise it returns, if any (`dir.read()`).
 * `name` is the `node:fs` function (`open` and `close` keep the app's descriptors).
 */
function trackCallback(name: string, original: AnyFn): AnyFn {
  const s = state();
  const wrapped = keepProps(function (this: unknown, ...args: unknown[]) {
    const fd = typeof args[0] === "number" ? args[0] : null;
    // Before anything else: a closed number is free for the OS to reuse for a pipe or a socket.
    const ours = name === "close" && fd !== null ? s.appFds.delete(fd) : appFd(fd);
    const c = currentTimeHandler();
    if (c?.localIo === undefined || !ours || inTracked) return original.apply(this, args);
    // `fs.close(fd, undefined)`: an explicit `undefined` is no callback.
    if (name === "close") while (args.length > 0 && args[args.length - 1] === undefined) args.pop();
    let last = args.length - 1;
    if (typeof args[last] !== "function") {
      if (name !== "close") {
        const out = untracked(() => original.apply(this, args));
        return out instanceof Promise ? trackLocalIo(out) : out;
      }
      // `fs.close(fd)`: the close still runs on the thread pool, so it settles within the turn.
      args.push(() => {});
      last = args.length - 1;
    }
    const cb = args[last] as AnyFn;
    // Pre-execution AsyncBoundaryScheduler gating when builtins() has --schedule active.
    if (c.gateAsync !== undefined && !isGateBypassed()) {
      const callArgs = args.slice(0, last);
      const self = this;
      void c
        .gateAsync(opLabel(`fs.${name}`, callArgs[0]), () =>
          new Promise<unknown[]>((resolve, reject) => {
            try {
              untracked(() =>
                original.apply(self, [
                  ...callArgs,
                  (...result: unknown[]) => {
                    if (name === "open" && result[0] == null && typeof result[1] === "number" && s.saved !== null) s.appFds.add(result[1]);
                    if (result[0] == null) notifyMutation(name, callArgs);
                    resolve(result);
                  },
                ]),
              );
            } catch (err) {
              reject(err);
            }
          }),
        )
        .then(
          (result) => cb.apply(self, result),
          (err) => cb.call(self, err),
        );
      return undefined;
    }
    let finish!: () => void;
    c.localIo(new Promise<void>((resolve) => (finish = resolve)));
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      finish();
    };
    args[last] = function (this: unknown, ...result: unknown[]) {
      settle();
      if (name === "open" && result[0] == null && typeof result[1] === "number" && s.saved !== null) s.appFds.add(result[1]);
      if (result[0] == null) notifyMutation(name, args);
      return cb.apply(this, result);
    };
    try {
      return untracked(() => original.apply(this, args));
    } catch (err) {
      settle();
      throw err;
    }
  }, original);
  Object.defineProperty(wrapped, UNWRAPPED, { value: original });
  // `util.promisify(fs.exists)` and friends use the original's promise form: track it too.
  const custom = (original as unknown as Record<symbol, unknown>)[PROMISIFY_CUSTOM];
  if (typeof custom === "function") {
    Object.defineProperty(wrapped, PROMISIFY_CUSTOM, { value: trackPromised(custom as AnyFn), configurable: true, writable: true });
  }
  return wrapped;
}

const WRAPPED_PROTO = Symbol.for("@tear/host/system/hooks/wrapped-proto");

/** Wraps `methods` on `proto` once with `wrap`; later calls see the mark and skip it. */
function wrapProto(proto: Record<string, unknown> | null | undefined, methods: readonly string[], wrap: (name: string, fn: AnyFn) => AnyFn): void {
  if (proto === null || proto === undefined || Object.prototype.hasOwnProperty.call(proto, WRAPPED_PROTO)) return;
  Object.defineProperty(proto, WRAPPED_PROTO, { value: true });
  for (const name of methods) {
    const original = proto[name];
    if (typeof original === "function") proto[name] = wrap(name, original as AnyFn);
  }
}

/**
 * A `FileHandle` from `node:fs/promises` `open`: its methods count as local I/O (its prototype,
 * once), and its `fd` is the app's until `close`.
 */
function trackFileHandle(handle: unknown, byApp: boolean, pathArg?: unknown): unknown {
  if (typeof handle === "object" && handle !== null) {
    const s = state();
    if (pathArg !== undefined) {
      try {
        Object.defineProperty(handle, FH_PATH, { value: pathArg, configurable: true });
      } catch {
        // Frozen handle.
      }
    }
    wrapProto(Object.getPrototypeOf(handle) as Record<string, unknown>, FILE_HANDLE, (name, fn) => {
      const tracked = trackPromised(fn, false, `fh.${name}`);
      if (name === "close") {
        return keepProps(function (this: unknown, ...args: unknown[]) {
          // Before anything else: a closed number is free for the OS to reuse for a pipe or a socket.
          const fd = (this as { fd?: unknown } | null)?.fd;
          if (typeof fd === "number") s.appFds.delete(fd);
          return tracked.apply(this, args);
        }, fn);
      }
      if (FH_MUTATIONS.has(name)) {
        return keepProps(function (this: unknown, ...args: unknown[]) {
          const out = tracked.apply(this, args);
          const fhPath = (this as Record<symbol, unknown> | null)?.[FH_PATH];
          if (out instanceof Promise && fhPath !== undefined) {
            return out.then((res) => {
              if (!isGateBypassed()) notifyVirtualFsMutation(fhPath, "change");
              return res;
            });
          }
          return out;
        }, fn);
      }
      return tracked;
    });
    // Node's FileHandle defines `close` as an own property on each instance (not on the prototype),
    // so wrapProto above misses it; wrap the own method here so fh.close() is tracked as local I/O.
    const handleRec = handle as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(handleRec, "close") && typeof handleRec["close"] === "function") {
      const origOwnClose = handleRec["close"] as AnyFn;
      const trackedClose = trackPromised(origOwnClose, false, "fh.close");
      handleRec["close"] = keepProps(function (this: unknown, ...args: unknown[]) {
        const fd = ((this ?? handle) as { fd?: unknown }).fd;
        if (typeof fd === "number") s.appFds.delete(fd);
        return trackedClose.apply(this, args);
      }, origOwnClose);
    }
    // Cluster #11: track FileHandle.readableWebStream() reads as local I/O.
    const proto = Object.getPrototypeOf(handle) as Record<string, unknown> | null;
    if (proto !== null && typeof proto["readableWebStream"] === "function" && !Object.prototype.hasOwnProperty.call(proto, "__tearRws")) {
      const origRws = proto["readableWebStream"] as AnyFn;
      Object.defineProperty(proto, "__tearRws", { value: true });
      proto["readableWebStream"] = keepProps(function (this: unknown, ...args: unknown[]) {
        const stream = origRws.apply(this, args) as ReadableStream<unknown> & Record<symbol | string, unknown>;
        if (stream !== null && typeof stream === "object") {
          const origGetReader = typeof stream.getReader === "function" ? stream.getReader.bind(stream) : undefined;
          if (origGetReader !== undefined) {
            stream.getReader = ((...rArgs: unknown[]) => {
              const reader = (origGetReader as AnyFn)(...rArgs) as ReadableStreamDefaultReader<unknown>;
              if (reader !== null && typeof reader === "object" && typeof reader.read === "function") {
                const origRead = reader.read.bind(reader);
                reader.read = (() => trackLocalIo(origRead())) as typeof reader.read;
              }
              return reader;
            }) as typeof stream.getReader;
          }
          const streamRec = stream as unknown as Record<PropertyKey, unknown>;
          const origAsyncIter = streamRec[Symbol.asyncIterator];
          if (typeof origAsyncIter === "function") {
            streamRec[Symbol.asyncIterator] = function (this: unknown, ...iArgs: unknown[]) {
              const iter = (origAsyncIter as AnyFn).apply(this, iArgs) as AsyncIterableIterator<unknown>;
              if (iter !== null && typeof iter === "object" && typeof iter.next === "function") {
                const origNext = iter.next.bind(iter);
                iter.next = (...nArgs: unknown[]) => trackLocalIo((origNext as AnyFn)(...nArgs) as Promise<IteratorResult<unknown>>);
              }
              return iter;
            };
          }
        }
        return stream;
      }, origRws);
    }
    const fd = (handle as { fd?: unknown }).fd;
    if (typeof fd === "number" && fd >= 0 && byApp) s.appFds.add(fd);
  }
  return handle;
}

/** The blobs that read a file, `fs.openAsBlob`'s and those made from one, with the file's path. */
const fileBlobs = new WeakMap<object, string>();

/**
 * A blob that reads the file at `path`: its reads count as local I/O, however its stream is
 * consumed. Under `--schedule` its direct reads are held too, but not its stream's.
 */
function trackBlob<T extends Blob>(blob: T, path: string): T {
  fileBlobs.set(blob, path);
  // Node gives some blobs their own `constructor`, the raw `Blob`: let them inherit the hooked one.
  Reflect.deleteProperty(blob, "constructor");
  const own = (name: string, value: unknown) => Object.defineProperty(blob, name, { value, configurable: true, writable: true });
  for (const name of ["arrayBuffer", "bytes", "text"] as const) {
    const read = blob[name] as AnyFn | undefined;
    if (typeof read === "function") own(name, () => gateLocalIo(opLabel(`fs.openAsBlob.${name}`, path), () => read.call(blob) as Promise<unknown>));
  }
  const { slice, stream } = blob;
  own("slice", (...args: Parameters<Blob["slice"]>) => trackBlob(slice.apply(blob, args), path));
  own("stream", () => {
    const reader = stream.call(blob).getReader();
    return new ReadableStream({
      type: "bytes",
      async pull(controller) {
        const { done, value } = await trackLocalIo(reader.read());
        if (!done) return controller.enqueue(value);
        controller.close();
        controller.byobRequest?.respond(0);
      },
      cancel: (reason) => reader.cancel(reason),
    });
  });
  return blob;
}

/** The in-band socket behind each instance of an app's own subclass of the `WebSocket` global. */
const inBandSockets = new WeakMap<object, TearClientWebSocket>();
const inBandSocket = (self: object) => rawReflectApply(rawWeakMapGet, inBandSockets, [self]) as TearClientWebSocket | undefined;
/** What a node's socket has. The rest, like Bun's `pause`, stays native. */
const SOCKET_KEYS = ["url", "readyState", "bufferedAmount", "protocol", "extensions", "binaryType", "onopen", "onmessage", "onerror", "onclose", "send", "close", "ping", "pong", "terminate"];

interface SocketPrototype {
  readonly proto: object;
  /** Called for each in-band instance of a subclass. Until the first, the accessors only run the native ones, which is much faster for real sockets. */
  readonly routeAccessors: () => void;
}

const socketPrototypes = new WeakMap<object, SocketPrototype>();

/**
 * The prototype of a hooked `WebSocket`, the global or `ws`'s, and so of the real sockets it makes.
 * Its `keys` are those of the instance's `inBand` socket, `super` calls included, or native without
 * one. One per native prototype, so an app's classes and patches carry over between trials. For the
 * global it's an object over native, which uninstalling leaves as it was. For `ws`, which stays
 * wrapped, `proto` is native itself.
 */
function socketPrototype(native: object, keys: readonly string[], inBand: (self: object) => object | undefined, proto = Object.create(native) as object): SocketPrototype {
  const known = socketPrototypes.get(native);
  if (known !== undefined) return known;
  // Whether to run what a route replaced, as reading the key again would find the route, or an app's
  // patch a second time. In-band sockets are on `native` too without the `ws` package.
  const replaced = (socket: object | undefined) => proto === native && (socket === undefined || Object.prototype.isPrototypeOf.call(native, socket));
  const routes: (() => void)[] = [];
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(native, key);
    if (descriptor === undefined) continue;
    const { get, set, value } = descriptor;
    if (typeof value === "function") {
      // Routed from the start: an app's patch may keep the method it replaces, and call it on any instance.
      const method = {
        [key](this: object, ...args: unknown[]): unknown {
          let socket = inBand(this);
          if (socket !== undefined && !(key in socket)) socket = undefined;
          // Read on each call: `native` may be patched after this, as `cloudflare()` patches `close`.
          const run = replaced(socket) ? value : Reflect.get(socket ?? native, key);
          return rawReflectApply(run as AnyFn, socket ?? this, args);
        },
      };
      descriptor.value = Object.defineProperty(method[key]!, "length", { value: value.length });
      Object.defineProperty(proto, key, descriptor);
    } else if (get !== undefined) {
      const accessor = (getter: AnyFn, setter: AnyFn): PropertyDescriptor => ({
        ...descriptor,
        get: Object.defineProperty(getter, "name", { value: get.name }),
        set: set && Object.defineProperty(setter, "name", { value: set.name }),
      });
      // In place at once, as an app may wrap it or freeze `proto`: from then on, only `slot` can change.
      // It's a property of a constant object because a variable is slow on Node, and a flag on Bun.
      const slot = { get, set };
      const forward = accessor(
        function (this: object) {
          return slot.get.call(this);
        },
        function (this: object, value: unknown) {
          slot.set!.call(this, value);
        },
      );
      const routed = accessor(
        function (this: object) {
          const socket = inBand(this);
          if (socket === undefined) return get.call(this);
          return replaced(socket) ? get.call(socket) : Reflect.get(socket, key);
        },
        function (this: object, value: unknown) {
          const socket = inBand(this);
          if (socket === undefined || replaced(socket)) set!.call(socket ?? this, value);
          else Reflect.set(socket, key, value);
        },
      );
      Object.defineProperty(proto, key, forward);
      routes.push(() => {
        slot.get = routed.get!;
        slot.set = routed.set;
        // Without the forwarder, which is slow on Node once `slot` has changed. Not over what an app or a
        // spy put there, and a frozen `proto` keeps the forwarder. Only `get` and `set`: an app may have
        // changed `enumerable`.
        const now = Object.getOwnPropertyDescriptor(proto, key);
        if (now?.get === forward.get && now?.set === forward.set) Reflect.defineProperty(proto, key, { get: routed.get, set: routed.set });
      });
    }
  }
  const made = { proto, routeAccessors: () => routes.forEach((route) => route()) };
  socketPrototypes.set(native, made);
  return made;
}

type BlobClass = new (parts?: Iterable<unknown>, ...rest: unknown[]) => Blob;
const blobClasses = new WeakMap<BlobClass, BlobClass>();

/** `Blob` or `File`, whose instances made from a file's blob read that file too. One wrapper per class. */
function blobClass(Raw: BlobClass): BlobClass {
  const known = blobClasses.get(Raw);
  if (known !== undefined) return known;
  const Wrapped: BlobClass = new Proxy(Raw, {
    construct(target, args: unknown[], newTarget) {
      const [parts, ...rest] = args;
      // Read once: the parts may be a generator.
      const list = typeof parts === "object" && parts !== null && Symbol.iterator in parts ? [...(parts as Iterable<unknown>)] : null;
      const blob = Reflect.construct(target, list === null ? args : [list, ...rest], newTarget === Wrapped ? target : newTarget) as Blob;
      const file = list?.find((part) => fileBlobs.has(part as object));
      return file === undefined ? blob : trackBlob(blob, fileBlobs.get(file as object)!);
    },
    get(target, prop, receiver) {
      // On Bun only the class itself can tell a `File` from a `Blob`: they share a prototype.
      if (prop === Symbol.hasInstance && receiver === Wrapped) return (value: unknown) => value instanceof target;
      return Reflect.get(target, prop, receiver);
    },
  });
  blobClasses.set(Raw, Wrapped);
  blobClasses.set(Wrapped, Wrapped);
  return Wrapped;
}

/**
 * Tracks Node's clones of a file's blob. `structuredClone` and `postMessage` copy a blob, however
 * deep in the value, with these two methods of its prototype, so its path goes along in the data.
 */
function hookBlobClones(set: (target: object, key: PropertyKey, value: unknown) => void): void {
  const proto = Blob.prototype as unknown as Record<symbol, AnyFn>;
  const method = (name: string) => Object.getOwnPropertySymbols(proto).find((s) => s.description === name);
  const [clone, revive] = [method("messaging_clone_symbol"), method("messaging_deserialize_symbol")];
  if (clone === undefined || revive === undefined) return;
  const [rawClone, rawRevive] = [proto[clone]!, proto[revive]!];
  set(proto, clone, function (this: Blob) {
    const cloned = rawClone.call(this) as { data: object };
    const path = fileBlobs.get(this);
    return path === undefined ? cloned : { ...cloned, data: { ...cloned.data, path } };
  });
  set(proto, revive, function (this: Blob, data: { path?: string }) {
    rawRevive.call(this, data);
    if (data.path !== undefined) trackBlob(this, data.path);
  });
}

/**
 * Callback-style `node:fs`: each call counts as local I/O on the node running until its callback
 * runs. A call on a descriptor counts only when the app opened it (`fs.open`, `fs.openSync`)
 * while the table was installed: any other may be a pipe or tear's own channel, which would never
 * settle. `openSync` and `closeSync` only keep that set. `fs.realpath.native` and an `fs.Dir`'s
 * `read` and `close` (callback or promise) count too.
 */
function wrapFs(fs: Mod): void {
  const openAsBlob = fs["openAsBlob"];
  if (typeof openAsBlob === "function") {
    fs["openAsBlob"] = keepProps(function (this: unknown, ...args: unknown[]) {
      // Node checks the file in the call itself, and throws there: only the promise is held.
      const opened = (openAsBlob as AnyFn).apply(this, args) as Promise<Blob>;
      return gateLocalIo(opLabel("fs.openAsBlob", args[0]), () => opened).then((blob) => trackBlob(blob, String(args[0])));
    }, openAsBlob as AnyFn);
  }
  const s = state();
  for (const name of FS_CALLBACKS) {
    const original = fs[name];
    if (typeof original !== "function") continue;
    const wrapped = trackCallback(name, original as AnyFn);
    const native = (original as unknown as Record<string, unknown>)["native"];
    if (typeof native === "function") {
      Object.defineProperty(wrapped, "native", { value: trackCallback(`${name}.native`, native as AnyFn), configurable: true, writable: true, enumerable: true });
    }
    fs[name] = wrapped;
  }
  const Dir = fs["Dir"] as { prototype?: Record<string, unknown> } | undefined;
  wrapProto(Dir?.prototype, ["read", "close"], (name, fn) => trackCallback(`Dir.${name}`, fn));
  // Cluster #11: Track Dir[Symbol.asyncIterator] (for await over fsp.opendir(dir)).
  const dirProto = Dir?.prototype as Record<PropertyKey, unknown> | undefined;
  if (dirProto !== undefined && typeof dirProto[Symbol.asyncIterator] === "function") {
    const origDirIter = dirProto[Symbol.asyncIterator] as AnyFn;
    dirProto[Symbol.asyncIterator] = function (this: unknown, ...args: unknown[]) {
      const iter = origDirIter.apply(this, args) as AsyncIterableIterator<unknown>;
      if (iter !== null && typeof iter === "object" && typeof iter.next === "function") {
        const origNext = iter.next.bind(iter);
        const origReturn = typeof iter.return === "function" ? iter.return.bind(iter) : undefined;
        iter.next = (...nArgs: unknown[]) => trackLocalIo((origNext as AnyFn)(...nArgs) as Promise<IteratorResult<unknown>>);
        if (origReturn !== undefined) {
          iter.return = (...rArgs: unknown[]) => trackLocalIo((origReturn as AnyFn)(...rArgs) as Promise<IteratorResult<unknown>>);
        }
      }
      return iter;
    };
  }
  const openSync = fs["openSync"];
  if (typeof openSync === "function") {
    const wrapped = keepProps(function (this: unknown, ...args: unknown[]) {
      const fd = (openSync as AnyFn).apply(this, args);
      if (typeof fd === "number" && s.saved !== null && currentTimeHandler() !== null) s.appFds.add(fd);
      return fd;
    }, openSync as AnyFn);
    Object.defineProperty(wrapped, UNWRAPPED, { value: openSync });
    fs["openSync"] = wrapped;
  }
  const closeSync = fs["closeSync"];
  if (typeof closeSync === "function") {
    fs["closeSync"] = keepProps(function (this: unknown, ...args: unknown[]) {
      if (typeof args[0] === "number") s.appFds.delete(args[0]);
      return (closeSync as AnyFn).apply(this, args);
    }, closeSync as AnyFn);
  }
  // T25: Notify virtual fs.watch watchers on sync fs mutations too.
  for (const baseName of FS_MUTATIONS) {
    const syncName = `${baseName}Sync`;
    const origSync = fs[syncName];
    if (typeof origSync !== "function") continue;
    fs[syncName] = keepProps(function (this: unknown, ...args: unknown[]) {
      const res = (origSync as AnyFn).apply(this, args);
      if (s.saved !== null && currentTimeHandler() !== null) notifyMutation(baseName, args);
      return res;
    }, origSync as AnyFn);
  }
  // T25: Virtual in-process fs.watch, fs.watchFile, fs.unwatchFile.
  const origWatch = fs["watch"] as AnyFn | undefined;
  if (typeof origWatch === "function") {
    fs["watch"] = keepProps(function (this: unknown, filename: unknown, options?: unknown, listener?: unknown) {
      const c = currentTimeHandler();
      if (c === null) return origWatch.call(this, filename, options, listener);
      watched(c, "unhooked-time", "fs.watch()");
      return createVirtualFsWatch(c, filename, options, listener);
    }, origWatch);
  }
  const origWatchFile = fs["watchFile"] as AnyFn | undefined;
  const rawStatSync = fs["statSync"] as AnyFn | undefined;
  if (typeof origWatchFile === "function" && typeof rawStatSync === "function") {
    fs["watchFile"] = keepProps(function (this: unknown, filename: unknown, options?: unknown, listener?: unknown) {
      const c = currentTimeHandler();
      if (c === null) return origWatchFile.call(this, filename, options, listener);
      watched(c, "unhooked-time", "fs.watchFile()");
      createVirtualWatchFile(c, (fp) => rawStatSync.call(fs, fp), filename, options, listener);
      return undefined;
    }, origWatchFile);
  }
  const origUnwatchFile = fs["unwatchFile"] as AnyFn | undefined;
  if (typeof origUnwatchFile === "function") {
    fs["unwatchFile"] = keepProps(function (this: unknown, filename: unknown, listener?: unknown) {
      const c = currentTimeHandler();
      if (c === null) return origUnwatchFile.call(this, filename, listener);
      removeVirtualUnwatchFile(filename, listener);
      return undefined;
    }, origUnwatchFile);
  }
}

/** `node:crypto`'s randomness: watched or served from the node's stream. */
function wrapCrypto(nodeCrypto: Mod): void {
  const h = () => currentTimeHandler();
  const later = (c: TimeHandler, fn: () => void) => c.timer("immediate", fn, 0, false, null);
  const serve = (api: string): TimeHandler | null => {
    const c = h();
    watched(c, "unhooked-time", `node:crypto ${api}()`);
    return c;
  };
  const wrapped: Mod = {
    randomBytes(size: number, cb?: (err: Error | null, buf: Buffer) => void) {
      const c = serve("randomBytes");
      if (c === null) return (raw.randomBytes as AnyFn)(...arguments);
      const out = Buffer.alloc(size);
      c.fill(out);
      if (cb === undefined) return out;
      later(c, () => cb(null, out));
      return undefined;
    },
    pseudoRandomBytes(size: number, cb?: (err: Error | null, buf: Buffer) => void) {
      const c = serve("pseudoRandomBytes");
      if (c === null) return (raw.randomBytes as AnyFn)(...arguments);
      const out = Buffer.alloc(size);
      c.fill(out);
      if (cb === undefined) return out;
      later(c, () => cb(null, out));
      return undefined;
    },
    randomUUID(options?: unknown) {
      const c = serve("randomUUID");
      if (c === null) return (raw.randomUUID as AnyFn)(...arguments);
      if (options !== undefined) {
        if (options === null || typeof options !== "object" || Array.isArray(options)) {
          throw Object.assign(
            new TypeError(`The "options" argument must be of type object. Received ${options === null ? "null" : Array.isArray(options) ? "an instance of Array" : `type ${typeof options}`}`),
            { code: "ERR_INVALID_ARG_TYPE" },
          );
        }
        const disableCache = (options as Record<string, unknown>)["disableEntropyCache"];
        if (disableCache !== undefined && typeof disableCache !== "boolean") {
          throw Object.assign(
            new TypeError(`The "options.disableEntropyCache" property must be of type boolean. Received type ${typeof disableCache}`),
            { code: "ERR_INVALID_ARG_TYPE" },
          );
        }
      }
      return c.uuid();
    },
    randomInt(a: number, b?: unknown, cb3?: unknown) {
      const c = serve("randomInt");
      if (c === null) return (raw.randomInt as AnyFn)(...arguments);
      let min = 0;
      let max = a;
      let cb: unknown = b;
      if (typeof b === "number") {
        min = a;
        max = b;
        cb = cb3;
      }
      const MAX_RANDOM_INT_RANGE = 0xffff_ffff_ffff; // 2^48 - 1 (Node limit)
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || max <= min || max - min > MAX_RANDOM_INT_RANGE) {
        throw Object.assign(
          new RangeError(`randomInt: need safe integers with 0 < max - min <= ${MAX_RANDOM_INT_RANGE}, got ${min}, ${max}`),
          { code: "ERR_OUT_OF_RANGE" },
        );
      }
      const n = min + Math.floor(c.random() * (max - min));
      if (typeof cb !== "function") return n;
      later(c, () => (cb as (e: null, n: number) => void)(null, n));
      return undefined;
    },
    randomFillSync<T extends ArrayBufferView>(buf: T, offset = 0, size?: number): T {
      const c = serve("randomFillSync");
      if (c === null) return (raw.randomFillSync as (...a: unknown[]) => T)(...arguments);
      if (!ArrayBuffer.isView(buf)) {
        throw Object.assign(new TypeError('The "buffer" argument must be an instance of ArrayBufferView'), { code: "ERR_INVALID_ARG_TYPE" });
      }
      const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > view.length) {
        throw Object.assign(
          new RangeError(`The value of "offset" is out of range. It must be >= 0 && <= ${view.length}. Received ${String(offset)}`),
          { code: "ERR_OUT_OF_RANGE" },
        );
      }
      const fillSize = size === undefined ? view.length - offset : size;
      if (typeof fillSize !== "number" || !Number.isInteger(fillSize) || fillSize < 0 || offset + fillSize > view.length) {
        throw Object.assign(
          new RangeError(`The value of "size" is out of range. It must be >= 0 && <= ${view.length - offset}. Received ${String(size)}`),
          { code: "ERR_OUT_OF_RANGE" },
        );
      }
      c.fill(view.subarray(offset, offset + fillSize));
      return buf;
    },
    randomFill(buf: ArrayBufferView, ...rest: unknown[]) {
      const c = serve("randomFill");
      if (c === null) return (raw.randomFill as AnyFn)(buf, ...rest);
      const cb = rest.pop();
      if (typeof cb !== "function") {
        throw Object.assign(new TypeError('The "callback" argument must be of type function'), { code: "ERR_INVALID_ARG_TYPE" });
      }
      if (!ArrayBuffer.isView(buf)) {
        throw Object.assign(new TypeError('The "buffer" argument must be an instance of ArrayBufferView'), { code: "ERR_INVALID_ARG_TYPE" });
      }
      const [offset, size] = rest as [number | undefined, number | undefined];
      const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      const start = offset === undefined ? 0 : offset;
      if (typeof start !== "number" || !Number.isInteger(start) || start < 0 || start > view.length) {
        throw Object.assign(
          new RangeError(`The value of "offset" is out of range. It must be >= 0 && <= ${view.length}. Received ${String(offset)}`),
          { code: "ERR_OUT_OF_RANGE" },
        );
      }
      const fillSize = size === undefined ? view.length - start : size;
      if (typeof fillSize !== "number" || !Number.isInteger(fillSize) || fillSize < 0 || start + fillSize > view.length) {
        throw Object.assign(
          new RangeError(`The value of "size" is out of range. It must be >= 0 && <= ${view.length - start}. Received ${String(size)}`),
          { code: "ERR_OUT_OF_RANGE" },
        );
      }
      c.fill(view.subarray(start, start + fillSize));
      later(c, () => cb(null, buf));
      return undefined;
    },
  };
  for (const [k, v] of Object.entries(wrapped)) setModuleProp(nodeCrypto, k, v);
  // Sync keygen/prime ops draw entropy: watch in pure effect() mode.
  const rawCreatePrivateKey = typeof nodeCrypto["createPrivateKey"] === "function" ? (nodeCrypto["createPrivateKey"] as AnyFn) : null;
  const rawCreatePublicKey = typeof nodeCrypto["createPublicKey"] === "function" ? (nodeCrypto["createPublicKey"] as AnyFn) : null;
  const rawCreateSecretKey = typeof nodeCrypto["createSecretKey"] === "function" ? (nodeCrypto["createSecretKey"] as AnyFn) : null;

  const trySynthKeyPair = (c: TimeHandler, type: unknown, options: unknown): { publicKey: unknown; privateKey: unknown } | null => {
    if (rawCreatePrivateKey === null || rawCreatePublicKey === null) return null;
    if (type !== "ed25519" && type !== "x25519") return null;
    const prefix = type === "ed25519" ? ED25519_PKCS8_PREFIX : X25519_PKCS8_PREFIX;
    const seed = Buffer.alloc(32);
    c.fill(seed);
    const pkcs8 = Buffer.concat([prefix, seed]);
    const privObj = rawCreatePrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }) as { export: (o: unknown) => unknown };
    const pubObj = rawCreatePublicKey(privObj) as { export: (o: unknown) => unknown };
    const opts = options !== null && typeof options === "object" ? (options as Record<string, unknown>) : undefined;
    const publicKey = opts?.["publicKeyEncoding"] !== undefined ? pubObj.export(opts["publicKeyEncoding"]) : pubObj;
    const privateKey = opts?.["privateKeyEncoding"] !== undefined ? privObj.export(opts["privateKeyEncoding"]) : privObj;
    return { publicKey, privateKey };
  };

  const trySynthSecretKey = (c: TimeHandler, type: unknown, options: unknown): unknown | null => {
    if (rawCreateSecretKey === null) return null;
    if (type !== "hmac" && type !== "aes") return null;
    const length = (options as { length?: unknown } | undefined)?.length;
    if (typeof length !== "number" || !Number.isInteger(length) || length <= 0 || length % 8 !== 0) return null;
    const buf = Buffer.alloc(length / 8);
    c.fill(buf);
    return rawCreateSecretKey(buf);
  };

  for (const syncName of ["generateKeySync", "generateKeyPairSync", "generatePrimeSync"] as const) {
    const origSync = nodeCrypto[syncName];
    if (typeof origSync !== "function") continue;
    nodeCrypto[syncName] = keepProps(function (this: unknown, ...args: unknown[]) {
      const c = currentTimeHandler();
      watched(c, "unhooked-time", `node:crypto ${syncName}()`);
      if (isBunRuntime && c !== null && c.mode === "patch") {
        if (syncName === "generateKeyPairSync") {
          const kp = trySynthKeyPair(c, args[0], args[1]);
          if (kp !== null) return kp;
        } else if (syncName === "generateKeySync") {
          const k = trySynthSecretKey(c, args[0], args[1]);
          if (k !== null) return k;
        }
        const drbgErr = guardBunDrbg(c, `node:crypto ${syncName}()`);
        if (drbgErr !== null) throw drbgErr;
      }
      return (origSync as AnyFn).apply(this, args);
    }, origSync as AnyFn);
  }
  // Async node:crypto threadpool ops: watch keygen/prime in pure effect(), track local I/O and gate under AsyncBoundaryScheduler.
  for (const name of ["scrypt", "pbkdf2", "generateKey", "generateKeyPair", "generatePrime", "hkdf"] as const) {
    const original = nodeCrypto[name];
    if (typeof original !== "function") continue;
    const origFn = original as AnyFn;
    nodeCrypto[name] = keepProps(function (this: unknown, ...args: unknown[]) {
      const c = currentTimeHandler();
      if (name === "generateKey" || name === "generateKeyPair" || name === "generatePrime") {
        watched(c, "unhooked-time", `node:crypto ${name}()`);
        if (isBunRuntime && c !== null && c.mode === "patch") {
          const last = args.length - 1;
          const cb = typeof args[last] === "function" ? (args[last] as AnyFn) : null;
          if (name === "generateKeyPair" && cb !== null) {
            const kp = trySynthKeyPair(c, args[0], args.length >= 3 ? args[1] : undefined);
            if (kp !== null) {
              const self = this;
              c.timer("immediate", () => cb.call(self, null, kp.publicKey, kp.privateKey), 0, false, null);
              return undefined;
            }
          } else if (name === "generateKey" && cb !== null) {
            const k = trySynthSecretKey(c, args[0], args[1]);
            if (k !== null) {
              const self = this;
              c.timer("immediate", () => cb.call(self, null, k), 0, false, null);
              return undefined;
            }
          }
          const drbgErr = guardBunDrbg(c, `node:crypto ${name}()`);
          if (drbgErr !== null) {
            if (cb !== null) {
              const self = this;
              c.timer("immediate", () => cb.call(self, drbgErr), 0, false, null);
              return undefined;
            }
            throw drbgErr;
          }
        }
      }
      const last = args.length - 1;
      if (c === null || typeof args[last] !== "function") return origFn.apply(this, args);
      const cb = args[last] as AnyFn;
      const callArgs = args.slice(0, last);
      const self = this;
      if (c.gateAsync !== undefined && !isGateBypassed()) {
        void c
          .gateAsync(opLabel(`crypto.${name}`, typeof callArgs[0] === "string" ? callArgs[0] : undefined), () =>
            new Promise<unknown[]>((resolve, reject) => {
              try {
                origFn.apply(self, [...callArgs, (...res: unknown[]) => resolve(res)]);
              } catch (err) {
                reject(err);
              }
            }),
          )
          .then(
            (res) => cb.apply(self, res),
            (err) => cb.call(self, err),
          );
        return undefined;
      }
      if (c.localIo !== undefined) {
        let finish!: () => void;
        c.localIo(new Promise<void>((resolve) => (finish = resolve)));
        args[last] = function (this: unknown, ...res: unknown[]) {
          try {
            return cb.apply(this, res);
          } finally {
            finish();
          }
        };
      }
      return origFn.apply(this, args);
    }, origFn);
  }
}

/** Async `node:zlib` ops: track local I/O and gate under `AsyncBoundaryScheduler`. */
const ZLIB_ASYNC = [
  "deflate", "inflate", "gzip", "gunzip", "brotliCompress", "brotliDecompress", "deflateRaw", "inflateRaw", "unzip",
  "zstdCompress", "zstdDecompress",
] as const;

const ZLIB_STREAMS = [
  "createDeflate", "createInflate", "createGzip", "createGunzip", "createBrotliCompress", "createBrotliDecompress",
  "createDeflateRaw", "createInflateRaw", "createUnzip", "createZstdCompress", "createZstdDecompress",
] as const;

function wrapZlib(zlib: Mod): void {
  for (const name of ZLIB_ASYNC) {
    const original = zlib[name];
    if (typeof original !== "function") continue;
    const origFn = original as AnyFn;
    zlib[name] = keepProps(function (this: unknown, ...args: unknown[]) {
      const c = currentTimeHandler();
      const last = args.length - 1;
      if (c === null || typeof args[last] !== "function") return origFn.apply(this, args);
      const cb = args[last] as AnyFn;
      const callArgs = args.slice(0, last);
      const self = this;
      if (c.gateAsync !== undefined && !isGateBypassed()) {
        const len = (callArgs[0] as { length?: number; byteLength?: number } | null)?.byteLength ?? (callArgs[0] as { length?: number } | null)?.length;
        void c
          .gateAsync(opLabel(`zlib.${name}`, len), () =>
            new Promise<unknown[]>((resolve, reject) => {
              try {
                origFn.apply(self, [...callArgs, (...res: unknown[]) => resolve(res)]);
              } catch (err) {
                reject(err);
              }
            }),
          )
          .then(
            (res) => cb.apply(self, res),
            (err) => cb.call(self, err),
          );
        return undefined;
      }
      if (c.localIo !== undefined) {
        let finish!: () => void;
        c.localIo(new Promise<void>((resolve) => (finish = resolve)));
        args[last] = function (this: unknown, ...res: unknown[]) {
          try {
            return cb.apply(this, res);
          } finally {
            finish();
          }
        };
      }
      return origFn.apply(this, args);
    }, origFn);
  }
  // Cluster #11: Track zlib.create* streams as local I/O while data is being written/ended.
  for (const sName of ZLIB_STREAMS) {
    const origCreate = zlib[sName];
    if (typeof origCreate !== "function") continue;
    setModuleProp(zlib, sName, keepProps(function (this: unknown, ...args: unknown[]) {
      const stream = (origCreate as AnyFn).apply(this, args) as {
        write?: AnyFn;
        end?: AnyFn;
        once?: (ev: string, fn: () => void) => unknown;
        off?: (ev: string, fn: () => void) => unknown;
        listenerCount?: (ev: string) => number;
        readableFlowing?: boolean | null;
      };
      if (stream !== null && typeof stream === "object" && typeof stream.once === "function") {
        let endTracked = false;
        let termAttached = false;
        const pendingWrites = new Set<() => void>();
        const flushWrites = () => {
          for (const done of [...pendingWrites]) done();
          pendingWrites.clear();
          if (termAttached) {
            termAttached = false;
            stream.off?.("error", flushWrites);
            stream.off?.("close", flushWrites);
          }
        };
        const origEnd = typeof stream.end === "function" ? stream.end.bind(stream) : undefined;
        if (origEnd !== undefined) {
          stream.end = function (this: unknown, ...eArgs: unknown[]) {
            const c = currentTimeHandler();
            if (!endTracked && c?.localIo !== undefined) {
              endTracked = true;
              let finish!: () => void;
              c.localIo(new Promise<void>((resolve) => (finish = resolve)));
              let done = false;
              const settle = () => {
                if (done) return;
                done = true;
                stream.off?.("end", settle);
                stream.off?.("finish", onFinish);
                stream.off?.("close", settle);
                stream.off?.("error", settle);
                finish();
              };
              // Transform streams emit "finish" when the writable side flushes, BEFORE the readable
              // side emits "data"/"end" (e.g. Node Brotli decompression). Only settle on "finish" if
              // nobody is consuming the readable side; otherwise wait for "end"/"close"/"error".
              const onFinish = () => {
                const hasConsumer =
                  stream.readableFlowing === true ||
                  (stream.listenerCount?.("data") ?? 0) > 0 ||
                  (stream.listenerCount?.("readable") ?? 0) > 0 ||
                  (stream.listenerCount?.("end") ?? 0) > 1;
                if (!hasConsumer) settle();
              };
              stream.once!("end", settle);
              stream.once!("finish", onFinish);
              stream.once!("close", settle);
              stream.once!("error", settle);
            }
            return origEnd(...eArgs);
          };
        }
        const origWrite = typeof stream.write === "function" ? stream.write.bind(stream) : undefined;
        if (origWrite !== undefined) {
          stream.write = function (this: unknown, ...wArgs: unknown[]) {
            const c = currentTimeHandler();
            if (c?.localIo !== undefined) {
              while (wArgs.length > 0 && wArgs[wArgs.length - 1] === undefined) wArgs.pop();
              let finish!: () => void;
              c.localIo(new Promise<void>((resolve) => (finish = resolve)));
              let done = false;
              const settle = () => {
                if (done) return;
                done = true;
                pendingWrites.delete(settle);
                if (pendingWrites.size === 0 && termAttached) {
                  termAttached = false;
                  stream.off?.("error", flushWrites);
                  stream.off?.("close", flushWrites);
                }
                finish();
              };
              pendingWrites.add(settle);
              if (!termAttached) {
                termAttached = true;
                stream.once!("error", flushWrites);
                stream.once!("close", flushWrites);
              }
              const last = wArgs.length - 1;
              if (last >= 0 && typeof wArgs[last] === "function") {
                const origCb = wArgs[last] as AnyFn;
                wArgs[last] = function (this: unknown, ...cbArgs: unknown[]) {
                  settle();
                  return origCb.apply(this, cbArgs);
                };
              } else {
                wArgs.push(settle);
              }
            }
            return origWrite(...wArgs);
          };
        }
      }
      return stream;
    }, origCreate as AnyFn));
  }
}

function makeTimerAbortError(signal: AbortSignal): Error {
  const err = new Error("The operation was aborted", signal.reason !== undefined ? { cause: signal.reason } : undefined);
  err.name = "AbortError";
  (err as Error & { code: string }).code = "ABORT_ERR";
  return err;
}

/** Promise timeouts reject invalid input rather than coercing it like the callback timers. */
function virtualTimeoutPromise(
  c: TimeHandler,
  delay: unknown,
  value: unknown,
  options?: { signal?: AbortSignal; ref?: boolean },
): Promise<unknown> {
  if (delay !== undefined && typeof delay !== "number") {
    return Promise.reject(Object.assign(
      new TypeError(`The "delay" argument must be of type number. Received ${describeArg(delay)}`),
      { code: "ERR_INVALID_ARG_TYPE" },
    ));
  }
  return virtualTimerPromise(c, "timeout", clampTimeoutMs(delay ?? 0), value, options);
}

/** Validate before a timer can enter the virtual queue. Bun intervals read both properties eagerly. */
function promiseTimerOptions(options: { signal?: AbortSignal; ref?: boolean } = {}, bunInterval = false) {
  const invalid = (what: string, value: unknown) => {
    return { error: Object.assign(new TypeError(`The ${what}. Received ${describeArg(value)}`), { code: "ERR_INVALID_ARG_TYPE" }) };
  };
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    return invalid('"options" argument must be of type object', options);
  }
  const signal = options.signal;
  let ref = bunInterval ? options.ref : undefined;
  if (signal !== undefined) {
    let valid: boolean;
    try {
      // Validation may invoke a Proxy's has trap. Bun captures that error in the rejected
      // iterator, unlike errors reading options.signal/ref, which escape the call itself.
      valid = signal !== null && typeof signal === "object" && "aborted" in signal;
    } catch (error) {
      return { error };
    }
    if (!valid) return invalid(bunInterval
      ? '"options.signal" property must be of type AbortSignal'
      : '"options.signal" property must be an instance of AbortSignal', signal);
  }
  if (!bunInterval) ref = options.ref;
  if (ref !== undefined && typeof ref !== "boolean") return invalid('"options.ref" property must be of type boolean', ref);
  return { signal, ref };
}

/** Bun's failed promise intervals have next(), but no return() or throw(); each next rejects. */
function rejectedPromiseInterval(error: () => unknown) {
  return {
    [Symbol.asyncIterator]() { return this; },
    // Evaluate the error before Promise.reject: Bun's pre-aborted iterator throws directly
    // from next() if reading signal.reason throws.
    next() { return Promise.reject(error()); },
  };
}

/** Helper for `node:timers/promises` `setTimeout` / `setImmediate` / `scheduler.wait`. */
function virtualTimerPromise(
  c: TimeHandler,
  kind: TimerKind,
  delayMs: number,
  value: unknown,
  options?: { signal?: AbortSignal; ref?: boolean },
): Promise<unknown> {
  let validated: ReturnType<typeof promiseTimerOptions>;
  try {
    validated = promiseTimerOptions(options);
  } catch (error) {
    return Promise.reject(error);
  }
  if ("error" in validated) return Promise.reject(validated.error);
  const { signal, ref } = validated;
  // Reading the abort state can throw synchronously, before the timer promise exists.
  if (signal?.aborted) return Promise.reject(makeTimerAbortError(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      handle.close();
      reject(makeTimerAbortError(signal!));
    };
    const handle = c.timer(
      kind,
      () => {
        if (settled) return;
        settled = true;
        try {
          signal?.removeEventListener("abort", onAbort);
        } catch (error) {
          reject(error);
          return;
        }
        resolve(value);
      },
      delayMs,
      false,
    );
    if (ref === false) handle.unref?.();
    try {
      signal?.addEventListener("abort", onAbort, { once: true });
    } catch (error) {
      settled = true;
      handle.close();
      throw error;
    }
  });
}

/**
 * An app's `setTimeout`, `setInterval` or `setImmediate`. As in Node and Bun, the callback gets the
 * handle as `this` and runs in the async context the timer was set in, not in tear's turn.
 */
function appTimer(c: TimeHandler, kind: TimerKind, fn: AnyFn, delayMs: number, args: unknown[], repeat: boolean): TearTimerHandle {
  const inContext = captureContext();
  const handle: TearTimerHandle = c.timer(kind, () => inContext(() => fn.apply(handle, args)), delayMs, repeat);
  return handle;
}

/** T01: Wraps `node:timers` exports onto the node's virtual timer queue. */
function wrapTimers(timers: Mod): void {
  const h = () => currentTimeHandler();
  const clear = (rawClear: AnyFn | undefined) =>
    function (handle: unknown): void {
      if (handle === undefined || handle === null) return;
      if (isTearTimer(handle)) {
        handle.close();
        return;
      }
      const c = h();
      const id = timerIdOf(handle);
      if (c !== null && c.mode === "patch" && id !== null && c.clear(id)) return;
      rawClear?.(handle);
    };
  const origSetTimeout = timers["setTimeout"] as AnyFn | undefined;
  if (typeof origSetTimeout === "function") {
    const wrapped = keepProps(function (fn: unknown, delay?: unknown, ...args: unknown[]) {
      const c = h();
      if (c === null) return origSetTimeout(fn, delay, ...args);
      watched(c, "unhooked-time", "node:timers setTimeout()");
      if (typeof fn !== "function") throw new TypeError('The "callback" argument must be of type function');
      return appTimer(c, "timeout", fn as AnyFn, clampTimeoutMs(delay), args, false);
    }, origSetTimeout);
    Object.defineProperty(wrapped, PROMISIFY_CUSTOM, {
      value: (delay?: number, value?: unknown, options?: { signal?: AbortSignal; ref?: boolean }) => {
        const c = h();
        if (c === null) {
          const custom = (origSetTimeout as unknown as Record<symbol, AnyFn | undefined>)[PROMISIFY_CUSTOM];
          return custom ? custom(delay, value, options) : new Promise((r) => origSetTimeout(() => r(value), delay));
        }
        watched(c, "unhooked-time", "node:timers setTimeout()");
        return virtualTimeoutPromise(c, delay, value, options);
      },
      configurable: true,
      writable: true,
    });
    timers["setTimeout"] = wrapped;
  }
  const origSetInterval = timers["setInterval"] as AnyFn | undefined;
  if (typeof origSetInterval === "function") {
    timers["setInterval"] = keepProps(function (fn: unknown, delay?: unknown, ...args: unknown[]) {
      const c = h();
      if (c === null) return origSetInterval(fn, delay, ...args);
      watched(c, "unhooked-time", "node:timers setInterval()");
      if (typeof fn !== "function") throw new TypeError('The "callback" argument must be of type function');
      return appTimer(c, "interval", fn as AnyFn, clampTimeoutMs(delay), args, true);
    }, origSetInterval);
  }
  const origSetImmediate = timers["setImmediate"] as AnyFn | undefined;
  if (typeof origSetImmediate === "function") {
    const wrapped = keepProps(function (fn: unknown, ...args: unknown[]) {
      const c = h();
      if (c === null) return origSetImmediate(fn, ...args);
      watched(c, "unhooked-time", "node:timers setImmediate()");
      if (typeof fn !== "function") throw new TypeError('The "callback" argument must be of type function');
      return appTimer(c, "immediate", fn as AnyFn, 0, args, false);
    }, origSetImmediate);
    Object.defineProperty(wrapped, PROMISIFY_CUSTOM, {
      value: (value?: unknown, options?: { signal?: AbortSignal; ref?: boolean }) => {
        const c = h();
        if (c === null) {
          const custom = (origSetImmediate as unknown as Record<symbol, AnyFn | undefined>)[PROMISIFY_CUSTOM];
          return custom ? custom(value, options) : new Promise((r) => origSetImmediate(() => r(value)));
        }
        watched(c, "unhooked-time", "node:timers setImmediate()");
        return virtualTimerPromise(c, "immediate", 0, value, options);
      },
      configurable: true,
      writable: true,
    });
    timers["setImmediate"] = wrapped;
  }
  if (typeof timers["clearTimeout"] === "function") timers["clearTimeout"] = clear(timers["clearTimeout"] as AnyFn);
  if (typeof timers["clearInterval"] === "function") timers["clearInterval"] = clear(timers["clearInterval"] as AnyFn);
  if (typeof timers["clearImmediate"] === "function") timers["clearImmediate"] = clear(timers["clearImmediate"] as AnyFn);
}

/** T02: Wraps `node:timers/promises` (`setTimeout`, `setInterval`, `setImmediate`, `scheduler`). */
function wrapTimersPromises(tp: Mod): void {
  const h = () => currentTimeHandler();
  const origTimeout = tp["setTimeout"] as AnyFn | undefined;
  if (typeof origTimeout === "function") {
    tp["setTimeout"] = function setTimeout(delay?: number, value?: unknown, options?: { signal?: AbortSignal; ref?: boolean }) {
      const c = h();
      if (c === null) return origTimeout(delay, value, options);
      watched(c, "unhooked-time", "node:timers/promises setTimeout()");
      return virtualTimeoutPromise(c, delay, value, options);
    };
  }
  const origImmediate = tp["setImmediate"] as AnyFn | undefined;
  if (typeof origImmediate === "function") {
    tp["setImmediate"] = function setImmediate(value?: unknown, options?: { signal?: AbortSignal; ref?: boolean }) {
      const c = h();
      if (c === null) return origImmediate(value, options);
      watched(c, "unhooked-time", "node:timers/promises setImmediate()");
      return virtualTimerPromise(c, "immediate", 0, value, options);
    };
  }
  const origInterval = tp["setInterval"] as AnyFn | undefined;
  if (typeof origInterval === "function") {
    tp["setInterval"] = function setInterval(delay?: number, value?: unknown, options?: { signal?: AbortSignal; ref?: boolean }) {
      const c = h();
      if (c === null) return origInterval(delay, value, options);
      watched(c, "unhooked-time", "node:timers/promises setInterval()");
      // Invalid delays never arm a native timer. Node and Bun return different rejecting iterators.
      if (delay !== undefined && typeof delay !== "number") return origInterval(delay, value, options);
      const ms = delay ?? 1;
      const period = Number.isFinite(ms) && ms >= 1 ? ms : 1;
      // Bun validates eagerly (and can throw from an option getter); Node validates on next().
      const eager = isBunRuntime ? promiseTimerOptions(options, true) : undefined;
      if (eager !== undefined && "error" in eager) {
        const { error } = eager;
        return rejectedPromiseInterval(() => error);
      }
      if (eager?.signal?.aborted) {
        const { signal } = eager;
        return rejectedPromiseInterval(() => makeTimerAbortError(signal));
      }
      return (async function* () {
        const validated = eager ?? promiseTimerOptions(options);
        if ("error" in validated) throw validated.error;
        const { signal, ref } = validated;
        // Still check at the first next(): a signal can abort before the virtual timer is armed.
        if (signal?.aborted) throw makeTimerAbortError(signal);
        let ticks = 0;
        let waiter: { resolve: () => void; reject: (e: unknown) => void } | null = null;
        let aborted = false;
        let abortErr: unknown = null;
        const onAbort = () => {
          if (aborted) return;
          aborted = true;
          handle.close();
          // A signal's reason getter can throw; still reject a waiting next() and release its timer.
          try {
            abortErr = makeTimerAbortError(signal!);
          } catch (error) {
            abortErr = error;
          }
          if (waiter !== null) {
            const w = waiter;
            waiter = null;
            w.reject(abortErr);
          }
        };
        const handle = c.timer(
          "interval",
          () => {
            if (waiter !== null) {
              const w = waiter;
              waiter = null;
              w.resolve();
            } else {
              ticks++;
            }
          },
          period,
          true,
        );
        try {
          if (ref === false) handle.unref?.();
          signal?.addEventListener("abort", onAbort, { once: true });
          for (;;) {
            if (aborted) throw abortErr;
            if (ticks > 0) {
              ticks--;
            } else {
              await new Promise<void>((resolve, reject) => {
                waiter = { resolve, reject };
              });
            }
            yield value;
          }
        } finally {
          // Cleanup must close the timer even if registration or removal throws.
          handle.close();
          signal?.removeEventListener("abort", onAbort);
        }
      })();
    };
  }
  const sched = tp["scheduler"] as Mod | undefined;
  if (sched !== undefined) {
    const origWait = sched["wait"] as AnyFn | undefined;
    if (typeof origWait === "function") {
      sched["wait"] = function wait(delay?: number, options?: { signal?: AbortSignal }) {
        const c = h();
        if (c === null) return origWait.call(sched, delay, options);
        watched(c, "unhooked-time", "node:timers/promises scheduler.wait()");
        return virtualTimeoutPromise(c, delay, undefined, options);
      };
    }
    const origYield = sched["yield"] as AnyFn | undefined;
    if (typeof origYield === "function") {
      sched["yield"] = function yield_() {
        const c = h();
        if (c === null) return origYield.call(sched);
        watched(c, "unhooked-time", "node:timers/promises scheduler.yield()");
        return virtualTimerPromise(c, "immediate", 0, undefined);
      };
    }
  }
}

/** `node:http(s)`: clients and servers in-band through the platform; escapes otherwise. */
function wrapHttp(name: "node:http" | "node:https", m: Mod): void {
  const protocol = name === "node:https" ? "https:" : "http:";
  for (const get of [false, true]) {
    const key = get ? "get" : "request";
    const original = m[key] as AnyFn;
    m[key] = function (this: unknown, ...args: unknown[]) {
      const api = `${name} ${key}`;
      const c = currentTimeHandler();
      watched(c, "unhooked-traffic", `${api}(${httpDestination(args, protocol)})`);
      const t = currentNetTarget();
      if (t !== null) {
        if (t.httpRequest === undefined) throw t.escape(api, httpDestination(args, protocol));
        return t.httpRequest(name, get, args, m["globalAgent"]);
      }
      refuseOffTurn(c, api, httpDestination(args, protocol));
      if (c !== null && !hasRing1TrafficPolicy()) throw escapeOn(c, "unhooked-traffic", `${api} to ${httpDestination(args, protocol)}`);
      return original.apply(this, args);
    };
  }
  const createServer = m["createServer"] as AnyFn;
  m["createServer"] = function (this: unknown, ...args: unknown[]) {
    const t = currentNetTarget();
    if (t !== null) {
      if (t.httpServer === undefined) throw t.escape(`${name} createServer`, "a server (createServer)");
      return t.httpServer(name, args);
    }
    const c = currentTimeHandler();
    refuseOffTurn(c, `${name} createServer`, "a server (createServer)");
    if (c !== null && (c.mode === "watch" || !hasRing1TrafficPolicy())) throw escapeOn(c, "unhooked-traffic", `${name} createServer()`);
    return createServer.apply(this, args);
  };
}

const WRAPPED_WS = new WeakSet<object>();
/** On each instance of an app's own subclass of `ws`'s `WebSocket`: its in-band socket. A property, so it's there through a `Proxy` too. */
const WS_SOCKET: unique symbol = Symbol("tear.ws.socket");

/**
 * Bun's built-in `ws` (its `WebSocketServer` and `WebSocket` exports): in-band through the
 * platform while a node runs. (A default import, `import WebSocket from "ws"`, is the module
 * itself and can't be wrapped; use the named `WebSocket` export or the global.)
 */
export function wrapWs(m: Mod): void {
  if (WRAPPED_WS.has(m)) return;
  WRAPPED_WS.add(m);
  const wrap = (key: string, make: (t: NetTarget) => ((args: unknown[], target: Function | undefined) => object) | undefined, api: string, checks: readonly string[] = []) => {
    const Raw = m[key] as (new (...args: unknown[]) => object) | undefined;
    if (typeof Raw !== "function") return;
    const Wrapped = function (this: unknown, ...args: unknown[]) {
      const c = currentTimeHandler();
      watched(c, "unhooked-traffic", `new ${api}()`);
      const t = currentNetTarget();
      if (t !== null) {
        const f = make(t);
        if (f === undefined) throw t.escape(api, String(args[0] ?? "a server"));
        // The stand-in isn't an instance of the app's subclass, so it would skip a check made there.
        const own = checks.find((name) => new.target !== undefined && (new.target.prototype as Mod)[name] !== (Raw.prototype as Mod)[name]);
        if (own !== undefined) throw t.escape(api, `a subclass's ${own}() (not hooked: it would never check a client)`);
        return f(args, new.target);
      }
      refuseOffTurn(c, api, String(args[0] ?? "a server"));
      if (c !== null && !hasRing1TrafficPolicy()) throw escapeOn(c, "unhooked-traffic", `new ${api}()`);
      return Reflect.construct(Raw, args, new.target === Wrapped || new.target === undefined ? Raw : new.target);
    };
    Object.defineProperty(Wrapped, "prototype", { value: Raw.prototype, writable: false });
    try {
      Object.defineProperty(Raw.prototype, "constructor", { value: Wrapped, writable: true, configurable: true });
    } catch {
      // Non-configurable prototype constructor.
    }
    m[key] = Wrapped;
  };
  // On Bun, require("ws") IS the BunWebSocket class (extends EventEmitter) that `import WebSocket from "ws"`
  // receives as its default export. Guard its superclass constructor (EventEmitter) so calling
  // `new DefaultWebSocket(...)` from ESM default import cannot bypass hooks and open a real socket.
  if (typeof m === "function") {
    const RawBase = Object.getPrototypeOf(m) as (new (...args: unknown[]) => object) | null;
    if (typeof RawBase === "function" && RawBase !== Function.prototype) {
      const GuardedBase = function (this: unknown, ...args: unknown[]) {
        blocked("ws WebSocket (default import)", "a WebSocket (use named { WebSocket } or globalThis.WebSocket)");
        return Reflect.construct(RawBase, args, new.target ?? RawBase);
      };
      GuardedBase.prototype = RawBase.prototype;
      Object.setPrototypeOf(GuardedBase, RawBase);
      Object.setPrototypeOf(m, GuardedBase);
    }
  }
  wrap("WebSocketServer", (t) => t.wsServer?.bind(t), "ws WebSocketServer", ["shouldHandle", "handleUpgrade"]);
  wrap("Server", (t) => t.wsServer?.bind(t), "ws WebSocketServer", ["shouldHandle", "handleUpgrade"]);
  const native = (m["WebSocket"] as Mod | undefined)?.["prototype"] as Mod | undefined;
  if (native !== undefined) {
    const keys = Object.getOwnPropertyNames(native).filter((key) => key !== "constructor");
    const inBand = (self: object) => {
      const socket = (self as { [WS_SOCKET]?: unknown })[WS_SOCKET];
      // An app's `Proxy` may answer for any key. `undefined` first: on Node, `instanceof` alone makes a real socket's reads five times slower.
      return socket !== undefined && socket instanceof WsSocket ? socket : undefined;
    };
    const { routeAccessors } = socketPrototype(native, keys, inBand, native);
    const client = (t: NetTarget) =>
      t.wsClient &&
      ((args: unknown[], target: Function | undefined) => {
        const socket = t.wsClient!(args) as WsSocket;
        if (target === undefined || target.prototype === native) return socket;
        // An object apart, so the app's members never replace the socket's own.
        const instance = Reflect.construct(EventEmitter, [], target) as EventEmitter & Mod;
        Object.defineProperty(instance, WS_SOCKET, { value: socket, configurable: true });
        // The socket has neither, and `ws`'s own would throw here: `s.pause?.()` skips them, as on the socket.
        for (const key of ["pause", "resume"]) {
          if (instance[key] === native[key]) Object.defineProperty(instance, key, { value: undefined, writable: true, configurable: true });
        }
        socket[INSTANCE] = instance;
        routeAccessors();
        return instance;
      });
    wrap("WebSocket", client, "ws WebSocket");
    Object.defineProperty(m["WebSocket"], Symbol.hasInstance, {
      value(this: Function, value: unknown): boolean {
        // A node's plain socket too, which isn't on the package's prototype.
        return Function.prototype[Symbol.hasInstance].call(this, value) || (this.prototype === native && value instanceof WsSocket);
      },
    });
  }
  const wsCtor = m["WebSocket"] as Mod | undefined;
  if (typeof wsCtor === "function") {
    for (const k of [
      "CONNECTING",
      "OPEN",
      "CLOSING",
      "CLOSED",
      "WebSocket",
      "WebSocketServer",
      "Server",
      "createWebSocketStream",
      "Receiver",
      "Sender",
      "PerMessageDeflate",
      "extension",
      "subprotocol",
    ]) {
      if (k in m && !(k in wsCtor)) {
        try {
          Object.defineProperty(wsCtor, k, { value: m[k], writable: true, configurable: true, enumerable: true });
        } catch {
          // Leave as-is if non-configurable.
        }
      }
    }
  }
}

/**
 * Finding #5: Auto-loads `sqlite3_tearsqlite_init` from `libtear_det` on `bun:sqlite` and
 * `node:sqlite` DBs when Ring 1 is active so SQLite `random()` / `randomblob()` read `TEAR_SHM`
 * per call (and bump `cnt_main_rand` in pure `effect()` watch mode).
 * Cluster #9: Authorizes internal CLOCK_REALTIME reads during DB open/init so pure `effect()`
 * has zero false positives on `new Database(":memory:")` + `SELECT 1`, while `datetime('now')`
 * and `randomblob(8)` still fail as `unhooked-time`.
 */
let darwinCustomSqliteAttempted = false;

function ensureDarwinCustomSqlite(
  req: ReturnType<typeof createRequire>,
  Ctor: Record<string, unknown>,
): void {
  if (darwinCustomSqliteAttempted || process.platform !== "darwin") return;
  if (!isRing1Active() || capturedDetLibPath() === null) return;
  const setCustom = Ctor["setCustomSQLite"];
  if (typeof setCustom !== "function") return;
  darwinCustomSqliteAttempted = true;
  const nodeFs = req("node:fs") as { existsSync?: (p: string) => boolean };
  const exists = typeof nodeFs.existsSync === "function" ? nodeFs.existsSync : () => false;
  const candidates = [
    process.env["TEAR_SQLITE_LIB"],
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
  ].filter((p): p is string => typeof p === "string" && p !== "" && exists(p));
  for (const lib of candidates) {
    try {
      (setCustom as (path: string) => void).call(Ctor, lib);
      return;
    } catch {
      // Try next candidate or fall back to Apple SQLite.
    }
  }
}

function wrapSqlite(req: ReturnType<typeof createRequire>): void {
  const tryLoadExt = (db: { loadExtension?: (path: string, entry?: string) => void }): void => {
    if (!isRing1Active() || typeof db.loadExtension !== "function") return;
    const lib = capturedDetLibPath();
    if (lib === null) return;
    try {
      db.loadExtension(lib, "sqlite3_tearsqlite_init");
    } catch {
      // macOS Apple SQLite or read-only/custom builds without loadExtension support: ignore.
    }
  };
  const snapshotSqliteArgs = (args: unknown[]): unknown[] => {
    const out = [...args];
    if (
      out.length >= 1 &&
      out[0] !== undefined &&
      out[0] !== null &&
      typeof out[0] !== "string" &&
      !types.isAnyArrayBuffer(out[0]) &&
      !ArrayBuffer.isView(out[0])
    ) {
      out[0] = out[0] instanceof URL ? out[0].href : String(out[0]);
    }
    if (out.length >= 2 && typeof out[1] === "object" && out[1] !== null) {
      const copy: Record<string, unknown> = {};
      for (const k of Object.keys(out[1] as object)) copy[k] = (out[1] as Record<string, unknown>)[k];
      out[1] = copy;
    }
    return out;
  };
  try {
    const bunSqlite = req("bun:sqlite") as Mod;
    const RawDb = bunSqlite["Database"] as ((new (...args: unknown[]) => { loadExtension?: (p: string, e?: string) => void }) & Record<string, unknown>) | undefined;
    if (typeof RawDb === "function") {
      const wrapStaticOpen = (fn: AnyFn): AnyFn =>
        keepProps(function (this: unknown, ...args: unknown[]) {
          const safeArgs = snapshotSqliteArgs(args);
          return withAuthorizedNative({ clock: true, rand: true }, () => {
            ensureDarwinCustomSqlite(req, RawDb);
            const db = fn.apply(RawDb, safeArgs) as { loadExtension?: (p: string, e?: string) => void } | null;
            if (db !== null && typeof db === "object") tryLoadExt(db);
            return db;
          });
        }, fn);
      const wrappedStatics = new Map<PropertyKey, unknown>();
      for (const staticName of ["open", "deserialize"] as const) {
        const orig = RawDb[staticName];
        if (typeof orig === "function") {
          const wrapped = wrapStaticOpen(orig as AnyFn);
          wrappedStatics.set(staticName, wrapped);
          try {
            Object.defineProperty(RawDb, staticName, { value: wrapped, configurable: true, writable: true });
          } catch {
            // Non-configurable static on RawDb: Proxy get trap still intercepts it.
          }
        }
      }
      const WrappedDb = new Proxy(RawDb, {
        construct(target, args, newTarget) {
          const safeArgs = snapshotSqliteArgs(args);
          return withAuthorizedNative({ clock: true, rand: true }, () => {
            ensureDarwinCustomSqlite(req, RawDb);
            const db = Reflect.construct(target, safeArgs, newTarget);
            tryLoadExt(db);
            return db;
          });
        },
        get(target, prop, receiver) {
          if (wrappedStatics.has(prop)) return wrappedStatics.get(prop);
          return Reflect.get(target, prop, receiver);
        },
      });
      bunSqlite["Database"] = WrappedDb;
      if (bunSqlite["default"] === RawDb) bunSqlite["default"] = WrappedDb;
    }
  } catch {
    // bun:sqlite unavailable (Node).
  }
  try {
    const nodeSqlite = req("node:sqlite") as Mod;
    const RawDbSync = nodeSqlite["DatabaseSync"] as (new (...args: unknown[]) => { loadExtension?: (p: string, e?: string) => void }) | undefined;
    if (typeof RawDbSync === "function") {
      nodeSqlite["DatabaseSync"] = new Proxy(RawDbSync, {
        construct(target, args, newTarget) {
          const nextArgs = snapshotSqliteArgs(args);
          if (isRing1Active() && capturedDetLibPath() !== null) {
            const opts = nextArgs[1];
            if (opts === undefined) nextArgs[1] = { allowExtension: true };
            else if (typeof opts === "object" && opts !== null && !("allowExtension" in opts)) {
              nextArgs[1] = { ...(opts as Record<string, unknown>), allowExtension: true };
            }
          }
          return withAuthorizedNative({ clock: true, rand: true }, () => {
            const db = Reflect.construct(target, nextArgs, newTarget);
            tryLoadExt(db);
            return db;
          });
        },
      });
    }
  } catch {
    // node:sqlite unavailable.
  }
}

/**
 * Wraps the built-in modules once per process, then syncs their ESM exports: `node:crypto`'s
 * randomness, `node:http(s)`, `node:fs` and `node:fs/promises` (counted as local I/O), and every raw socket,
 * process and worker entry point (escapes). Call it before the app's first import of any of them.
 */
export function wrapBuiltins(): void {
  const s = state();
  if (s.builtinsWrapped) return;
  s.builtinsWrapped = true;
  const require = createRequire(import.meta.url);
  wrapCrypto(require("node:crypto") as Mod);
  wrapHttp("node:http", require("node:http") as Mod);
  wrapHttp("node:https", require("node:https") as Mod);
  for (const [mod, fns] of Object.entries(ESCAPING)) {
    const m = require(mod) as Mod;
    for (const [name, where] of Object.entries(fns)) m[name] = guardFn(`${mod} ${name}`, m[name], where);
  }
  wrapChildProcess(require("node:child_process") as Mod);
  for (const mod of ["node:dns", "node:dns/promises"]) {
    const m = require(mod) as Mod;
    for (const name of DNS_LOOKUPS) {
      if (typeof m[name] === "function") m[name] = guardFn(`${mod} ${name}`, m[name], dnsDestination, "traffic", name === "lookup" ? localhostLookup : undefined);
    }
    if (typeof m["Resolver"] === "function") m["Resolver"] = guardClass(`${mod} Resolver`, m["Resolver"] as new (...args: unknown[]) => object, () => "a DNS resolver");
  }
  const net = require("node:net") as { Socket: { prototype: Mod }; Server?: { prototype: Mod } };
  net.Socket.prototype["connect"] = guardFn("node:net Socket.connect", net.Socket.prototype["connect"], socketDestination);
  if (net.Server?.prototype !== undefined) {
    if (typeof net.Server.prototype["listen"] === "function") {
      net.Server.prototype["listen"] = guardFn("node:net Server.listen", net.Server.prototype["listen"], listenDestination);
    }
    if (typeof net.Server.prototype["_listen2"] === "function") {
      net.Server.prototype["_listen2"] = guardFn("node:net Server._listen2", net.Server.prototype["_listen2"], listenDestination);
    }
  }
  for (const srvMod of ["node:http", "node:https", "node:tls"] as const) {
    const m = require(srvMod) as { Server?: { prototype: Mod } };
    if (m.Server?.prototype !== undefined && typeof m.Server.prototype["listen"] === "function") {
      m.Server.prototype["listen"] = guardFn(`${srvMod} Server.listen`, m.Server.prototype["listen"], listenDestination);
    }
  }
  try {
    const http2 = require("node:http2") as Mod;
    for (const h2Fn of ["createServer", "createSecureServer", "connect"] as const) {
      if (typeof http2[h2Fn] === "function") {
        http2[h2Fn] = guardFn(`node:http2 ${h2Fn}`, http2[h2Fn], h2Fn === "connect" ? socketDestination : () => "an HTTP/2 server");
      }
    }
  } catch {
    // node:http2 unavailable.
  }
  const dgram = require("node:dgram") as { Socket?: (new (...args: unknown[]) => object) & { prototype: Mod } };
  if (dgram.Socket !== undefined) {
    for (const dgMethod of ["bind", "send", "connect"] as const) {
      if (typeof dgram.Socket.prototype[dgMethod] === "function") {
        dgram.Socket.prototype[dgMethod] = guardFn(`node:dgram Socket.${dgMethod}`, dgram.Socket.prototype[dgMethod], () => "a UDP socket");
      }
    }
    (dgram as unknown as Mod)["Socket"] = guardClass("node:dgram Socket", dgram.Socket, () => "a UDP socket");
  }
  const workers = require("node:worker_threads") as Mod;
  workers["Worker"] = guardClass("node:worker_threads Worker", workers["Worker"] as new (...args: unknown[]) => object, workerDestination);
  if (typeof workers["MessageChannel"] === "function") {
    const RawWorkerMC = workers["MessageChannel"] as new () => object;
    workers["MessageChannel"] = function MessageChannel(this: unknown) {
      if (currentTimeHandler() !== null) return new globalThis.MessageChannel();
      return new RawWorkerMC();
    };
  }
  if (typeof workers["receiveMessageOnPort"] === "function") {
    const origRecv = workers["receiveMessageOnPort"] as AnyFn;
    workers["receiveMessageOnPort"] = keepProps(function (this: unknown, ...args: unknown[]) {
      const c = currentTimeHandler();
      if (c === null) return origRecv.apply(this, args);
      throw escapeOn(c, "unhooked-time", "node:worker_threads receiveMessageOnPort()");
    }, origRecv);
  }
  try {
    wrapWs(require("ws") as Mod);
  } catch {
    // No `ws` here (Node without the package): nothing to wrap.
  }
  // Node: the app's `ws` loads as `tear:ws` (see `node-loader.mjs`). Without a `js()` host in the
  // process (`effectHost()`), the installed package is wrapped here; `@tear/host/js` replaces this
  // with its own, which falls back to tear's shim.
  const loader = nodeLoader();
  if (loader !== undefined && loader.wsExports === undefined) {
    const made = new Map<string, Record<string, unknown>>();
    loader.wsExports = (realPath) => {
      if (realPath === null) throw new Error("Cannot find package 'ws' (and no js() host loaded tear's ws shim)");
      let exports = made.get(realPath);
      if (exports === undefined) {
        const m = createRequire(realPath)(realPath) as Mod;
        wrapWs(m);
        exports = { ...m, default: m["WebSocket"] };
        made.set(realPath, exports);
      }
      return exports;
    };
  }
  // T01 & T02: Wrap node:timers and node:timers/promises onto the virtual timer queue.
  wrapTimers(require("node:timers") as Mod);
  wrapTimersPromises(require("node:timers/promises") as Mod);
  wrapZlib(require("node:zlib") as Mod);

  // T14 & T42: Guard node:v8 and bun:jsc heap/GC introspection.
  try {
    const v8 = require("node:v8") as Mod;
    for (const name of [
      "getHeapStatistics",
      "getHeapSpaceStatistics",
      "getHeapCodeStatistics",
      "getHeapSnapshot",
      "writeHeapSnapshot",
      "getCppHeapStatistics",
      "setFlagsFromString",
    ] as const) {
      const orig = v8[name];
      if (typeof orig !== "function") continue;
      v8[name] = keepProps(function (this: unknown, ...args: unknown[]) {
        const c = currentTimeHandler();
        if (c === null) return (orig as AnyFn).apply(this, args);
        throw escapeOn(c, "unhooked-time", `node:v8 ${name}()`);
      }, orig as AnyFn);
    }
  } catch {
    // node:v8 unavailable.
  }
  try {
    const jsc = require("bun:jsc") as Mod;
    for (const name of [
      "heapStats",
      "memoryUsage",
      "heapSize",
      "objectCount",
      "protectedObjectCount",
      "gcAndSweep",
      "fullGC",
      "edenGC",
      "describe",
      "releaseWeakRefs",
    ] as const) {
      const orig = jsc[name];
      if (typeof orig !== "function") continue;
      jsc[name] = keepProps(function (this: unknown, ...args: unknown[]) {
        const c = currentTimeHandler();
        if (c === null) return (orig as AnyFn).apply(this, args);
        throw escapeOn(c, "unhooked-time", `bun:jsc ${name}()`);
      }, orig as AnyFn);
    }
  } catch {
    // bun:jsc unavailable (Node).
  }
  // Cluster #14: Guard bun:ffi native library loading.
  try {
    const ffi = require("bun:ffi") as Mod;
    for (const name of ["dlopen", "cc", "linkSymbols", "cfunction"] as const) {
      if (typeof ffi[name] === "function") {
        ffi[name] = guardFn(`bun:ffi ${name}`, ffi[name], () => "native FFI", "native-addon");
      }
    }
  } catch {
    // bun:ffi unavailable (Node).
  }
  // Cluster #14: Deterministic os.networkInterfaces() (loopback only in patch mode, watched in watch mode)
  // and per-trial 0-based os.uptime() when perTrialMonotonicOrigin is enabled.
  try {
    const os = require("node:os") as Mod;
    const origNetIf = os["networkInterfaces"];
    if (typeof origNetIf === "function") {
      os["networkInterfaces"] = keepProps(function (this: unknown) {
        const c = currentTimeHandler();
        if (c === null) return (origNetIf as AnyFn).call(os);
        watched(c, "unhooked-time", "node:os networkInterfaces()");
        return {
          lo: [
            {
              address: "127.0.0.1",
              netmask: "255.0.0.0",
              family: "IPv4",
              mac: "00:00:00:00:00:00",
              internal: true,
              cidr: "127.0.0.1/8",
            },
          ],
        };
      }, origNetIf as AnyFn);
    }
    const origUptime = os["uptime"];
    if (typeof origUptime === "function") {
      os["uptime"] = keepProps(function (this: unknown) {
        const c = currentTimeHandler();
        if (c !== null && c.mode === "patch" && (!isRing1Active() || hasPerTrialMonotonicOrigin())) {
          return Number(c.nowNs() - c.originNs) / 1e9;
        }
        return (origUptime as AnyFn).call(os);
      }, origUptime as AnyFn);
    }
  } catch {
    // node:os unavailable.
  }
  // Cluster #13: Wrap node:buffer SlowBuffer identically to Buffer.allocUnsafeSlow.
  try {
    const bufMod = require("node:buffer") as Mod;
    const RawSlowBuffer = bufMod["SlowBuffer"] as ((size: number) => Buffer) | undefined;
    if (typeof RawSlowBuffer === "function") {
      const rawAlloc = Buffer.alloc;
      const WrappedSlowBuffer = function SlowBuffer(this: unknown, size: number): Buffer {
        const c = currentTimeHandler();
        if (c === null) return new.target !== undefined ? Reflect.construct(RawSlowBuffer as unknown as new (n: number) => Buffer, [size], new.target) : RawSlowBuffer(size);
        watched(c, "unhooked-time", "node:buffer SlowBuffer()");
        return rawAlloc(size);
      };
      Object.defineProperty(WrappedSlowBuffer, "prototype", { value: RawSlowBuffer.prototype, writable: false });
      setModuleProp(bufMod, "SlowBuffer", WrappedSlowBuffer);
    }
    for (const name of ["Blob", "File"]) {
      if (typeof bufMod[name] === "function") setModuleProp(bufMod, name, blobClass(bufMod[name] as BlobClass));
    }
  } catch {
    // node:buffer unavailable.
  }
  // Cluster #14: Refuse node:vm new-realm escapes (Round-1 decision #6: unvirtualizable raw realm),
  // unless allowVmRealms is enabled in patch mode (e.g. Jest jest-runtime with attachRealm).
  try {
    const vm = require("node:vm") as Mod;
    if (typeof vm["isContext"] === "function") rawVmIsContext = (vm["isContext"] as AnyFn).bind(vm) as (s: object) => boolean;
    if (typeof vm["runInContext"] === "function") rawVmRunInContext = (vm["runInContext"] as AnyFn).bind(vm) as (code: string, ctx: object) => unknown;
    for (const name of ["createContext", "runInNewContext", "runInContext", "compileFunction", "measureMemory"] as const) {
      const orig = vm[name];
      if (typeof orig !== "function") continue;
      vm[name] = keepProps(function (this: unknown, ...args: unknown[]) {
        const c = currentTimeHandler();
        if (c === null || calledFromRuntimeInternal()) return (orig as AnyFn).apply(this, args);
        if (name !== "measureMemory" && c.mode === "patch" && hasAllowVmRealms()) {
          return (orig as AnyFn).apply(this, args);
        }
        throw escapeOn(c, "unhooked-time", `node:vm ${name}()`);
      }, orig as AnyFn);
    }
    const Script = vm["Script"] as { prototype?: Mod } | undefined;
    if (Script?.prototype !== undefined) {
      for (const name of ["runInNewContext", "runInContext"] as const) {
        const orig = Script.prototype[name];
        if (typeof orig !== "function") continue;
        const wrapped = keepProps(function (this: unknown, ...args: unknown[]) {
          const c = currentTimeHandler();
          if (c === null || calledFromRuntimeInternal()) return (orig as AnyFn).apply(this, args);
          if (c.mode === "patch" && hasAllowVmRealms()) return (orig as AnyFn).apply(this, args);
          throw escapeOn(c, "unhooked-time", `node:vm Script.prototype.${name}()`);
        }, orig as AnyFn);
        const desc = Object.getOwnPropertyDescriptor(Script.prototype, name);
        if (desc === undefined || desc.configurable) {
          Object.defineProperty(Script.prototype, name, {
            value: wrapped,
            writable: desc?.writable ?? true,
            configurable: true,
            enumerable: desc?.enumerable ?? false,
          });
        } else if (desc.writable) {
          Script.prototype[name] = wrapped;
        }
      }
    }
  } catch {
    // node:vm unavailable.
  }

  // T39: Guard node:inspector and node:inspector/promises.
  for (const modName of ["node:inspector", "node:inspector/promises"] as const) {
    try {
      const insp = require(modName) as Mod;
      for (const name of ["open", "url", "waitForDebugger"] as const) {
        if (typeof insp[name] === "function") {
          insp[name] = guardFn(`${modName} ${name}`, insp[name], () => "inspector", "always");
        }
      }
      if (typeof insp["Session"] === "function") {
        insp["Session"] = guardClass(`${modName} Session`, insp["Session"] as new (...a: unknown[]) => object, () => "inspector session", undefined, "always");
      }
    } catch {
      // inspector unavailable.
    }
  }

  const fsp = require("node:fs/promises") as Mod;
  for (const name of FS_PROMISES) {
    const original = fsp[name];
    if (typeof original !== "function") continue;
    fsp[name] = keepProps(function (this: unknown, ...args: unknown[]) {
      const fd = typeof args[0] === "number" ? args[0] : null;
      // Before anything else: a closed number is free for the OS to reuse for a pipe or a socket.
      const ours = name === "close" && fd !== null ? s.appFds.delete(fd) : appFd(fd);
      // Whether the app opens it: decided at the call, as `openSync` does, not when it settles.
      const byApp = name === "open" && s.saved !== null && currentTimeHandler() !== null;
      if (!ours) return (original as AnyFn).apply(this, args) as Promise<unknown>;
      const self = this;
      const runRaw = (): Promise<unknown> => {
        const out = (original as AnyFn).apply(self, args) as Promise<unknown>;
        if (name === "open") return out.then((h) => trackFileHandle(h, byApp, args[0]));
        if (FS_MUTATIONS.has(name)) {
          return out.then((res) => {
            notifyMutation(name, args);
            return res;
          });
        }
        return out;
      };
      return gateLocalIo(opLabel(`fsp.${name}`, args[0]), runRaw, signalFromArgs(args));
    }, original as AnyFn);
  }
  // T25: Virtual in-process fs.promises.watch.
  const origFspWatch = fsp["watch"] as AnyFn | undefined;
  if (typeof origFspWatch === "function") {
    fsp["watch"] = keepProps(function (this: unknown, filename: unknown, options?: unknown) {
      const c = currentTimeHandler();
      if (c === null) return origFspWatch.call(this, filename, options);
      watched(c, "unhooked-time", "fs.promises.watch()");
      return createVirtualFsPromisesWatch(c, filename, options);
    }, origFspWatch);
  }
  wrapFs(require("node:fs") as Mod);
  wrapSqlite(require);
  syncBuiltinESMExports();
}

/**
 * Patches a secondary realm (e.g. a Jest `vm.Context` `this.global` or sandbox) so its own
 * intrinsics (`Math.random`, `Date`, `WeakRef`, `Atomics.{wait,waitAsync,notify}`) and eager
 * timer/abort/channel delegates (`setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`,
 * `setImmediate`, `clearImmediate`, `queueMicrotask`, `AbortSignal`, `MessageChannel`) bind to
 * the active `hooks.ts` handler. Returns an idempotent `detach()` closure restoring every saved
 * descriptor.
 */
export function attachRealm(realmGlobal: Record<string, unknown>): () => void {
  let targetGlobal = realmGlobal;
  if (targetGlobal["Math"] === undefined && targetGlobal["Date"] === undefined) {
    try {
      const vm = createRequire(import.meta.url)("node:vm") as {
        isContext?: (s: object) => boolean;
        runInContext?: (code: string, ctx: object) => unknown;
      };
      const isCtx = rawVmIsContext ?? vm.isContext;
      const runInCtx = rawVmRunInContext ?? vm.runInContext;
      if (typeof isCtx === "function" && typeof runInCtx === "function" && isCtx(realmGlobal)) {
        const resolved = runInCtx("globalThis", realmGlobal);
        if (resolved !== null && typeof resolved === "object") {
          targetGlobal = resolved as Record<string, unknown>;
        }
      }
    } catch {
      // node:vm unavailable or not a vm.Context; patch realmGlobal directly.
    }
  }

  const saved: Saved[] = [];
  const set = (target: object, key: PropertyKey, value: unknown) => replace(saved, target, key, value);
  const h = () => currentTimeHandler();
  const g = globalThis as unknown as Record<string, unknown>;

  // --- Error.prepareStackTrace (Node: scrub ?tear-isolate= cache-busters inside vm.Context realms)
  const RealmError = targetGlobal["Error"] as (typeof Error & { prepareStackTrace?: PrepareStackTraceFn }) | undefined;
  if (!isBunRuntime && typeof RealmError === "function" && RealmError !== globalThis.Error) {
    set(RealmError, "prepareStackTrace", makePrepareStackTrace(RealmError.prepareStackTrace));
  }

  // --- Math.random
  const realmMath = targetGlobal["Math"] as Record<string, unknown> | undefined;
  if (realmMath !== undefined && realmMath !== (Math as unknown as Record<string, unknown>) && typeof realmMath["random"] === "function") {
    const rawRealmRandom = (realmMath["random"] as () => number).bind(realmMath);
    set(realmMath, "random", function random(): number {
      const c = h();
      if (c === null) return rawRealmRandom();
      if (c.mode === "watch") throw escapeOn(c, "unhooked-time", "Math.random()");
      return c.random();
    });
  }

  // --- Date
  const RawRealmDate = targetGlobal["Date"] as DateConstructor | undefined;
  if (typeof RawRealmDate === "function" && RawRealmDate !== globalThis.Date) {
    const rawRealmDateNow = RawRealmDate.now.bind(RawRealmDate);
    const rawRealmDateUTC = RawRealmDate.UTC.bind(RawRealmDate);
    const rawRealmDateParse = RawRealmDate.parse.bind(RawRealmDate);
    const RealmTearDate = function Date(this: unknown, ...args: unknown[]): unknown {
      const c = h();
      if (new.target === undefined) {
        if (c === null) return RawRealmDate();
        watched(c, "unhooked-time", "Date()");
        if (isRing1Active()) return RawRealmDate();
        return new RawRealmDate(msOf(c.nowNs())).toString();
      }
      const targetCtor = (new.target as unknown) === (RealmTearDate as unknown) ? RawRealmDate : new.target;
      if (args.length === 0 && c !== null) {
        watched(c, "unhooked-time", "new Date()");
        if (isRing1Active()) return Reflect.construct(RawRealmDate, [], targetCtor);
        return Reflect.construct(RawRealmDate, [msOf(c.nowNs())], targetCtor);
      }
      return Reflect.construct(RawRealmDate, args, targetCtor);
    } as unknown as DateConstructor;
    Object.defineProperty(RealmTearDate, "prototype", { value: RawRealmDate.prototype, writable: false });
    Object.defineProperty(RealmTearDate, "name", { value: "Date" });
    Object.defineProperty(RealmTearDate, "now", {
      value: function now(): number {
        const c = h();
        if (c === null) return rawRealmDateNow();
        watched(c, "unhooked-time", "Date.now()");
        if (isRing1Active()) return rawRealmDateNow();
        return msOf(c.nowNs());
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(RealmTearDate, "UTC", { value: rawRealmDateUTC, writable: true, configurable: true });
    Object.defineProperty(RealmTearDate, "parse", { value: rawRealmDateParse, writable: true, configurable: true });
    set(RawRealmDate.prototype, "constructor", RealmTearDate);
    set(targetGlobal, "Date", RealmTearDate);
  }

  // --- WeakRef
  const RawRealmWeakRef = targetGlobal["WeakRef"] as (new <T extends object>(target: T) => WeakRef<T>) | undefined;
  if (typeof RawRealmWeakRef === "function" && RawRealmWeakRef !== globalThis.WeakRef) {
    const rawRealmDeref = RawRealmWeakRef.prototype.deref;
    set(RawRealmWeakRef.prototype, "deref", function deref<T extends object>(this: WeakRef<T>): T | undefined {
      const c = h();
      if (c !== null && c.mode === "watch") throw escapeOn(c, "unhooked-time", "WeakRef.prototype.deref()");
      const pinned = pinnedWeakRefs.get(this as object);
      if (pinned !== undefined) return pinned.target as T;
      return rawRealmDeref.call(this) as T | undefined;
    });
    const RealmTearWeakRef = function WeakRef<T extends object>(this: unknown, target: T): WeakRef<T> {
      if (new.target === undefined) throw new TypeError("Constructor WeakRef requires 'new'");
      const c = h();
      if (c !== null && c.mode === "watch") throw escapeOn(c, "unhooked-time", "new WeakRef()");
      const targetCtor = (new.target as unknown) === (RealmTearWeakRef as unknown) ? RawRealmWeakRef : new.target;
      const inst = Reflect.construct(RawRealmWeakRef, [target], targetCtor) as WeakRef<T>;
      if (c !== null && target !== null && (typeof target === "object" || typeof target === "function")) {
        pinnedWeakRefs.set(inst as object, { target: target as object, handler: c });
      }
      return inst;
    } as unknown as typeof WeakRef;
    Object.defineProperty(RealmTearWeakRef, "prototype", { value: RawRealmWeakRef.prototype, writable: false });
    set(RawRealmWeakRef.prototype, "constructor", RealmTearWeakRef);
    set(targetGlobal, "WeakRef", RealmTearWeakRef);
  }

  // --- Atomics.{wait, waitAsync, notify}
  const realmAtomics = targetGlobal["Atomics"] as Record<string, unknown> | undefined;
  if (realmAtomics !== undefined && realmAtomics !== (Atomics as unknown as Record<string, unknown>)) {
    const rawWait = typeof realmAtomics["wait"] === "function" ? (realmAtomics["wait"] as AnyFn).bind(realmAtomics) : undefined;
    if (rawWait !== undefined) {
      set(realmAtomics, "wait", function wait(typedArray: Int32Array | BigInt64Array, index: number, value: number | bigint, timeout?: number) {
        const c = h();
        if (c === null) return rawWait(typedArray, index, value, timeout);
        throw escapeOn(c, "unhooked-time", "Atomics.wait()");
      });
    }
    const rawWaitAsync = typeof realmAtomics["waitAsync"] === "function" ? (realmAtomics["waitAsync"] as AnyFn).bind(realmAtomics) : undefined;
    if (rawWaitAsync !== undefined) {
      set(realmAtomics, "waitAsync", function waitAsync(typedArray: Int32Array | BigInt64Array, index: number, value: number | bigint, timeout?: number) {
        const c = h();
        if (c === null) return rawWaitAsync(typedArray, index, value, timeout);
        return (Atomics as unknown as { waitAsync: AnyFn }).waitAsync(typedArray, index, value, timeout);
      });
    }
    const rawNotify = typeof realmAtomics["notify"] === "function" ? (realmAtomics["notify"] as AnyFn).bind(realmAtomics) : undefined;
    if (rawNotify !== undefined) {
      set(realmAtomics, "notify", function notify(typedArray: Int32Array | BigInt64Array, index: number, count?: number) {
        const c = h();
        if (c === null) return rawNotify(typedArray, index, count);
        return Atomics.notify(typedArray as Int32Array, index, count);
      });
    }
  }

  // --- Eager delegates for timers, queueMicrotask, MessageChannel, AbortSignal, crypto
  const delegateKeys = [
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "setImmediate",
    "clearImmediate",
    "queueMicrotask",
    "MessageChannel",
  ] as const;
  for (const key of delegateKeys) {
    const hostVal = g[key];
    if (hostVal === undefined) continue;
    set(targetGlobal, key, hostVal);
  }

  const realmAbortSignal = targetGlobal["AbortSignal"] as Record<string, unknown> | undefined;
  if (realmAbortSignal === undefined) {
    if (g["AbortSignal"] !== undefined) set(targetGlobal, "AbortSignal", g["AbortSignal"]);
  } else if (realmAbortSignal !== (AbortSignal as unknown as Record<string, unknown>)) {
    const origTimeout = realmAbortSignal["timeout"];
    if (typeof origTimeout === "function") {
      set(realmAbortSignal, "timeout", function timeout(ms: number): AbortSignal {
        const c = h();
        if (c === null) return (origTimeout as (ms: number) => AbortSignal).call(realmAbortSignal, ms);
        return AbortSignal.timeout(ms);
      });
    }
  }

  const realmCrypto = targetGlobal["crypto"] as Record<string, unknown> | undefined;
  if (realmCrypto === undefined) {
    if (g["crypto"] !== undefined) set(targetGlobal, "crypto", g["crypto"]);
  } else if (realmCrypto !== (globalThis.crypto as unknown as Record<string, unknown>)) {
    if (typeof realmCrypto["getRandomValues"] === "function") {
      const rawRealmGrv = (realmCrypto["getRandomValues"] as AnyFn).bind(realmCrypto);
      set(realmCrypto, "getRandomValues", function getRandomValues<T extends ArrayBufferView | null>(array: T): T {
        const c = h();
        if (c === null) return rawRealmGrv(array) as T;
        return globalThis.crypto.getRandomValues(array as Parameters<Crypto["getRandomValues"]>[0]) as T;
      });
    }
    if (typeof realmCrypto["randomUUID"] === "function") {
      const rawRealmUuid = (realmCrypto["randomUUID"] as AnyFn).bind(realmCrypto);
      set(realmCrypto, "randomUUID", function randomUUID(): UUID {
        const c = h();
        if (c === null) return rawRealmUuid() as UUID;
        return globalThis.crypto.randomUUID() as UUID;
      });
    }
  }

  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    restoreAll(saved);
  };
}
