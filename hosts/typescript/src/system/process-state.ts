/**
 * The process state a trial can change: the real global object's own keys, `process.env` and
 * `process`'s listeners. One snapshot per process, taken by the first holder and restored by the
 * last, so a warm `js()` host's trials all start from the same state.
 */
import { stashInternal } from "./raw.ts";
import { tearWants } from "./tear-listener.ts";

type EventName = string | symbol;
const realGlobal = globalThis;
// Not imported from `node:process`: on Node that reads `process.stdout`, which makes the pipe
// non-blocking, and a large reply then fails with EAGAIN.
const realProcess = process;

interface Listener {
  /** What `rawListeners` returns: on Node, a `once` listener's wrapper. */
  readonly raw: Function;
  readonly fn: Function;
  readonly once: boolean;
}

interface Snapshot {
  readonly keys: readonly PropertyKey[];
  /** `keys`' descriptors, by index. */
  readonly descriptors: readonly PropertyDescriptor[];
  readonly env: NodeJS.ProcessEnv;
  readonly envDescriptor: PropertyDescriptor;
  readonly envCopy: Map<string, string>;
  readonly listeners: ReadonlyMap<EventName, readonly Listener[]>;
  readonly emitDescriptor: PropertyDescriptor | undefined;
}

interface ProcessState {
  snapshot: Snapshot | null;
  readonly holders: Set<object>;
}

function state(): ProcessState {
  return stashInternal<ProcessState>("system/process-state", () => ({ snapshot: null, holders: new Set() }));
}

/** Bun returns a `once` listener as it was given, so there tear notes each one as it's added. */
const bunOnce = new Map<EventName, WeakSet<Function>>();
if (realProcess.versions.bun !== undefined) {
  for (const method of ["once", "prependOnceListener"] as const) {
    const add = realProcess[method] as (event: EventName, fn: Function) => NodeJS.Process;
    const noted = function (this: NodeJS.Process, event: EventName, fn: Function) {
      // Not one the process has already: a later `once` mustn't change how that one comes back.
      if (typeof fn === "function" && !realProcess.rawListeners(event).includes(fn as () => void)) bunOnce.set(event, (bunOnce.get(event) ?? new WeakSet()).add(fn));
      return add.call(this, event, fn);
    };
    Object.defineProperty(realProcess, method, { value: noted, writable: true, configurable: true });
  }
}

function listenersOf(event: EventName): Listener[] {
  return (realProcess.rawListeners(event) as Function[]).map((raw) => {
    const inner: unknown = Object.getOwnPropertyDescriptor(raw, "listener")?.value;
    if (typeof inner === "function") return { raw, fn: inner, once: true };
    return { raw, fn: raw, once: bunOnce.get(event)?.has(raw) ?? false };
  });
}

/** The global object's own keys, without tear's own. */
function globalKeys(): PropertyKey[] {
  return Reflect.ownKeys(realGlobal).filter((key) => typeof key !== "symbol" || Symbol.keyFor(key)?.startsWith("@tear/") !== true);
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
  const keys = globalKeys();
  const descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(realGlobal, key)!);
  const env = realProcess.env;
  const envCopy = new Map<string, string>();
  // Read by key: `Object.entries` is slower on Node's `process.env`.
  for (const key of Object.keys(env)) envCopy.set(key, env[key]!);
  const listeners = new Map<EventName, readonly Listener[]>();
  for (const event of realProcess.eventNames()) listeners.set(event, listenersOf(event));
  const envDescriptor = Object.getOwnPropertyDescriptor(realProcess, "env")!;
  const emitDescriptor = Object.getOwnPropertyDescriptor(realProcess, "emit");
  return { keys, descriptors, env, envDescriptor, envCopy, listeners, emitDescriptor };
}

function restoreGlobals({ keys, descriptors }: Snapshot): void {
  const now = globalKeys();
  if (now.length !== keys.length || now.some((key, i) => key !== keys[i])) {
    const known = new Set(keys);
    // A non-configurable property the app added stays: `deleteProperty` returns false for it.
    for (const key of now) if (!known.has(key)) Reflect.deleteProperty(realGlobal, key);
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

/** Puts the snapshot's listeners back in order; a `once` one that fired in the trial comes back as `once`. */
function restoreEvent(event: EventName, snapshot: readonly Listener[]): void {
  const live = listenersOf(event);
  // One of tear's comes back only if the app removed it: not if tear did, or has added it again since.
  const wanted = snapshot.filter(({ raw, fn }) => {
    if (tearWants(fn) === undefined || live.some((l) => l.raw === raw)) return true;
    return tearWants(fn) === true && !live.some((l) => l.fn === fn);
  });
  const known = new Set(wanted.map(({ raw }) => raw));
  // Without the ones tear itself added during the trial, which stay.
  const current = () => listenersOf(event).filter(({ raw, fn }) => known.has(raw) || tearWants(fn) === undefined);
  const restored = (now: readonly Listener[]) => now.length === wanted.length && now.every(({ raw }, i) => raw === wanted[i]!.raw);
  const remove = (listeners: readonly Listener[]) => {
    for (const { raw } of [...listeners].reverse()) realProcess.removeListener(event, raw as () => void);
  };
  const now = current();
  if (restored(now)) return;
  // First only what the app added, so listeners it left alone aren't touched.
  const left = wanted.map(({ raw }) => raw);
  remove(
    now.filter(({ raw }) => {
      const at = left.indexOf(raw);
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    }),
  );
  const rest = current();
  if (restored(rest)) return;
  remove(rest);
  for (const { fn, once } of wanted) realProcess[once ? "once" : "on"](event, fn as () => void);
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
