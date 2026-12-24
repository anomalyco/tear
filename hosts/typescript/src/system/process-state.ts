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
  readonly keys: readonly PropertyKey[];
  /** `keys`' descriptors, by index. */
  readonly descriptors: readonly PropertyDescriptor[];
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

function isTearKey(key: PropertyKey): boolean {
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

/** A data descriptor has no `get` or `set`, and an accessor no `value` or `writable`: each reads as undefined. */
function sameDescriptor(a: PropertyDescriptor, b: PropertyDescriptor): boolean {
  return (
    Object.is(a.value, b.value) &&
    a.get === b.get &&
    a.set === b.set &&
    a.writable === b.writable &&
    a.enumerable === b.enumerable &&
    a.configurable === b.configurable
  );
}

function takeSnapshot(): Snapshot {
  const keys = Reflect.ownKeys(realGlobal);
  const descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(realGlobal, key)!);
  const env = realProcess.env;
  const envCopy = new Map<string, string>();
  // Read by key: `Object.entries` takes twice as long on Node's `process.env`.
  for (const key of Object.keys(env)) envCopy.set(key, env[key]!);
  const listeners = new Map<EventName, readonly Function[]>();
  for (const event of realProcess.eventNames()) listeners.set(event, realProcess.rawListeners(event) as Function[]);
  const envDescriptor = Object.getOwnPropertyDescriptor(realProcess, "env")!;
  const emitDescriptor = Object.getOwnPropertyDescriptor(realProcess, "emit");
  return { keys, descriptors, env, envDescriptor, envCopy, listeners, emitDescriptor };
}

function restoreGlobals({ keys, descriptors }: Snapshot): void {
  const now = Reflect.ownKeys(realGlobal);
  if (now.length !== keys.length || now.some((key, i) => key !== keys[i])) {
    const known = new Set(keys);
    // A non-configurable property the app added stays: `deleteProperty` returns false for it.
    for (const key of now) if (!known.has(key) && !isTearKey(key)) Reflect.deleteProperty(realGlobal, key);
  }
  for (let i = 0; i < keys.length; i++) {
    const current = Object.getOwnPropertyDescriptor(realGlobal, keys[i]!);
    if (current !== undefined && sameDescriptor(current, descriptors[i]!)) continue;
    // Likewise for one the app made non-configurable: `defineProperty` returns false.
    Reflect.defineProperty(realGlobal, keys[i]!, descriptors[i]!);
  }
  // Node's `process` global is an accessor whose descriptor doesn't change when it's replaced.
  if (realGlobal.process !== realProcess) Reflect.set(realGlobal, "process", realProcess);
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
