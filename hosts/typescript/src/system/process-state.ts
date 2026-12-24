/**
 * The process state a trial can change: the real global object's own keys, `process.env` and
 * `process`'s listeners. One snapshot per process, taken by the first holder and restored by the
 * last, so a warm `js()` host's trials all start from the same state.
 */
import { stashInternal } from "./raw.ts";

type EventName = string | symbol;
const realGlobal = globalThis;
// Not imported from `node:process`: on Node that reads `process.stdout`, which makes the pipe
// non-blocking, and a large reply then fails with EAGAIN.
const realProcess = process;

interface Snapshot {
  readonly globals: ReadonlyMap<PropertyKey, PropertyDescriptor | undefined>;
  readonly env: NodeJS.ProcessEnv;
  readonly envDescriptor: PropertyDescriptor;
  readonly envCopy: Map<string, string>;
  readonly listeners: ReadonlyMap<EventName, readonly Function[]>;
  readonly emitDescriptor: PropertyDescriptor | undefined;
}

interface ProcessState {
  snapshot: Snapshot | null;
  readonly holders: Set<object>;
}

function state(): ProcessState {
  return stashInternal<ProcessState>("system/process-state", () => ({ snapshot: null, holders: new Set() }));
}

const TEAR_LISTENER = Symbol.for("@tear/host/listener");

/** Registers a process listener tear itself installed, so a restore leaves it to tear. */
export function markTearListener(fn: Function): void {
  (fn as unknown as Record<symbol, true>)[TEAR_LISTENER] = true;
}

export function isTearKey(key: PropertyKey): boolean {
  return typeof key === "symbol" && (Symbol.keyFor(key)?.startsWith("@tear/") ?? false);
}

function marked(fn: unknown): boolean {
  return typeof fn === "function" && Object.getOwnPropertyDescriptor(fn, TEAR_LISTENER)?.value === true;
}

function isTearListener(fn: Function): boolean {
  if (marked(fn)) return true;
  const inner = Object.getOwnPropertyDescriptor(fn, "listener");
  return inner !== undefined && "value" in inner && marked(inner.value);
}

/** A Node `once` wrapper; Bun has none, so a fired `once` listener isn't skipped there. */
function isOnceWrapper(fn: Function): boolean {
  return "listener" in fn;
}

export function sameDescriptor(a: PropertyDescriptor, b: PropertyDescriptor): boolean {
  if (a.configurable !== b.configurable || a.enumerable !== b.enumerable) return false;
  const aData = "value" in a || "writable" in a;
  const bData = "value" in b || "writable" in b;
  if (aData !== bData) return false;
  if (aData) return a.writable === b.writable && Object.is(a.value, b.value);
  return Object.is(a.get, b.get) && Object.is(a.set, b.set);
}

function takeSnapshot(): Snapshot {
  const globals = new Map<PropertyKey, PropertyDescriptor | undefined>();
  for (const key of Reflect.ownKeys(realGlobal)) {
    if (!isTearKey(key)) globals.set(key, Object.getOwnPropertyDescriptor(realGlobal, key));
  }
  const env = realProcess.env;
  const envCopy = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) if (value !== undefined) envCopy.set(key, value);
  const listeners = new Map<EventName, readonly Function[]>();
  for (const event of realProcess.eventNames()) listeners.set(event, [...(realProcess.rawListeners(event) as Function[])]);
  const envDescriptor = Object.getOwnPropertyDescriptor(realProcess, "env")!;
  const emitDescriptor = Object.getOwnPropertyDescriptor(realProcess, "emit");
  return { globals, env, envDescriptor, envCopy, listeners, emitDescriptor };
}

function restoreGlobals(snapshot: Snapshot): void {
  for (const key of Reflect.ownKeys(realGlobal)) {
    if (isTearKey(key) || snapshot.globals.has(key)) continue;
    try {
      Reflect.deleteProperty(realGlobal, key);
    } catch {
      // A non-configurable property the app added stays.
    }
  }
  for (const [key, wanted] of snapshot.globals) {
    if (wanted === undefined) continue;
    const current = Object.getOwnPropertyDescriptor(realGlobal, key);
    if (current !== undefined && sameDescriptor(current, wanted)) continue;
    try {
      Object.defineProperty(realGlobal, key, wanted);
    } catch {
      // A non-configurable property that can't be redefined stays as the app left it.
    }
  }
  // Node's `process` global is an accessor whose descriptor doesn't change when replaced.
  if (realGlobal.process !== realProcess) {
    try {
      (realGlobal as unknown as { process: unknown }).process = realProcess;
    } catch {
      // A non-writable process binding stays as the app left it.
    }
  }
}

function restoreEnv(snapshot: Snapshot): void {
  let failure: unknown;
  if (realProcess.env !== snapshot.env) {
    try {
      Object.defineProperty(realProcess, "env", snapshot.envDescriptor);
    } catch (err) {
      failure = err;
    }
  }
  const env = realProcess.env;
  for (const key of Object.keys(env)) if (!snapshot.envCopy.has(key)) delete env[key];
  for (const [key, value] of snapshot.envCopy) if (env[key] !== value) env[key] = value;
  if (failure !== undefined) throw failure;
}

function restoreEvent(event: EventName, wantedRaw: readonly Function[]): void {
  const wanted = wantedRaw.filter((fn) => !isTearListener(fn));
  const current = (realProcess.rawListeners(event) as Function[]).filter((fn) => !isTearListener(fn));
  if (current.length === wanted.length && current.every((fn, i) => fn === wanted[i])) return;
  const counts = new Map<Function, number>();
  for (const fn of wanted) counts.set(fn, (counts.get(fn) ?? 0) + 1);
  const kept = new Map<Function, number>();
  const extra: Function[] = [];
  for (const fn of current) {
    const n = (kept.get(fn) ?? 0) + 1;
    kept.set(fn, n);
    if (n > (counts.get(fn) ?? 0)) extra.push(fn);
  }
  for (let i = extra.length - 1; i >= 0; i--) realProcess.removeListener(event, extra[i] as (...args: unknown[]) => void);
  const left = (realProcess.rawListeners(event) as Function[]).filter((fn) => !isTearListener(fn));
  if (left.length === wanted.length && left.every((fn, i) => fn === wanted[i])) return;
  const had = new Set(left);
  for (let i = left.length - 1; i >= 0; i--) realProcess.removeListener(event, left[i] as (...args: unknown[]) => void);
  for (const fn of wanted) {
    // Bun has no `once` wrapper, so a fired `once` listener can't be told from a removed one.
    if (!isOnceWrapper(fn) || had.has(fn)) realProcess.on(event, fn as (...args: unknown[]) => void);
  }
}

function restoreListeners(snapshot: Snapshot): void {
  Object.defineProperty(realProcess, "emit", { value: () => false, configurable: true, writable: true });
  try {
    restoreEvent("removeListener", snapshot.listeners.get("removeListener") ?? []);
    restoreEvent("newListener", snapshot.listeners.get("newListener") ?? []);
  } finally {
    if (snapshot.emitDescriptor === undefined) Reflect.deleteProperty(realProcess, "emit");
    else Object.defineProperty(realProcess, "emit", snapshot.emitDescriptor);
  }
  for (const event of new Set<EventName>([...snapshot.listeners.keys(), ...realProcess.eventNames()])) {
    if (event !== "removeListener" && event !== "newListener") restoreEvent(event, snapshot.listeners.get(event) ?? []);
  }
}

/** Takes a hold on the process snapshot; the first holder snapshots, the last restores. */
export function acquireProcessState(holder: object, envBefore: readonly (readonly [string, string | undefined])[] = []): void {
  const s = state();
  if (s.holders.has(holder)) return;
  s.holders.add(holder);
  if (s.snapshot !== null) return;
  s.snapshot = takeSnapshot();
  for (const [key, value] of envBefore) {
    if (value === undefined) s.snapshot.envCopy.delete(key);
    else s.snapshot.envCopy.set(key, value);
  }
}

/** Lets go of `holder`'s hold; the last one restores what the trials changed. */
export function releaseProcessState(holder: object): void {
  const s = state();
  if (!s.holders.delete(holder) || s.holders.size > 0) return;
  const snapshot = s.snapshot;
  s.snapshot = null;
  if (snapshot === null) return;
  let failure: unknown;
  for (const restore of [restoreListeners, restoreGlobals, restoreEnv]) {
    try {
      restore(snapshot);
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure !== undefined) throw failure;
}
