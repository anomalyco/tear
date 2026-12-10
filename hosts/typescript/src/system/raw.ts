/**
 * The untouched OS and runtime primitives tear's own machinery runs on: the host loop, the
 * channel, the Effect scheduler's local-I/O pump. They're captured the first time this module is
 * evaluated in a process and kept on a global symbol, so a later copy of the module (another
 * bundle, a dynamic import) reads the same originals. Load it before anything patches or watches
 * the globals: `--preload @tear/host/preload` does (plan §8, step 1). Everything the adapters patch
 * (§8, steps 2–3) is here, so their own machinery never runs on the patched versions.
 */
import { createRequire } from "node:module";

type NodeCrypto = typeof import("node:crypto");

export interface RawPrimitives {
  readonly setTimeout: typeof globalThis.setTimeout;
  readonly clearTimeout: typeof globalThis.clearTimeout;
  readonly setInterval: typeof globalThis.setInterval;
  readonly clearInterval: typeof globalThis.clearInterval;
  /** `setImmediate`, where the runtime has it. */
  readonly setImmediate: ((callback: () => void) => unknown) | undefined;
  /** `clearImmediate`, where the runtime has it. */
  readonly clearImmediate: ((handle: unknown) => void) | undefined;
  readonly abortSignalTimeout: (ms: number) => AbortSignal;
  /** `process.hrtime` and `process.hrtime.bigint`. */
  readonly hrtime: NodeJS.HRTime;
  readonly hrtimeBigint: () => bigint;
  readonly MessageChannel: typeof globalThis.MessageChannel;
  readonly queueMicrotask: typeof globalThis.queueMicrotask;
  readonly Date: DateConstructor;
  readonly dateNow: () => number;
  readonly performanceNow: () => number;
  readonly mathRandom: () => number;
  readonly getRandomValues: <T extends ArrayBufferView | null>(array: T) => T;
  readonly randomUUID: () => `${string}-${string}-${string}-${string}-${string}`;
  readonly fetch: typeof globalThis.fetch;
  /** `node:crypto`'s randomness, as the module had it before any patch. */
  readonly randomBytes: NodeCrypto["randomBytes"];
  readonly randomInt: NodeCrypto["randomInt"];
  readonly randomFill: NodeCrypto["randomFill"];
  readonly randomFillSync: NodeCrypto["randomFillSync"];
  /** `Bun.nanoseconds`, under Bun. */
  readonly bunNanoseconds: (() => number) | undefined;
  /** `Bun.randomUUIDv7`, under Bun. */
  readonly bunRandomUUIDv7: ((encoding?: "hex", timestamp?: number | Date) => string) | undefined;
  /** `Bun.sleep`, under Bun. */
  readonly bunSleep: ((ms: number) => Promise<void>) | undefined;
  /** `process.kill`: the OS `kill`, before anything virtualizes it. */
  readonly kill: (pid: number, signal?: string | number) => true;
  /** `process.exit`: the OS `exit`, before anything models it for app code. */
  readonly exit: (code?: number) => never;
  /** The OS process ID, before anything virtualizes `process.pid`. */
  readonly pid: number;
  /** `performance.now()` the moment the primitives were captured. */
  readonly capturedAt: number;
}

// Module-private store (never exposed on globalThis[Symbol.for(...)]) so user code cannot forge raw primitives.
const internalStore = new Map<string, unknown>();

export function stashInternal<T>(name: string, create: () => T): T {
  const existing = internalStore.get(name);
  if (existing !== undefined) return existing as T;
  const fresh = create();
  internalStore.set(name, fresh);
  return fresh;
}

function capture(): RawPrimitives {
  const g = globalThis;
  const perf = g.performance;
  const cryptoObj = g.crypto;
  const setImmediateFn = (g as { setImmediate?: (cb: () => void) => unknown }).setImmediate;
  const clearImmediateFn = (g as { clearImmediate?: (handle: unknown) => void }).clearImmediate;
  const bun = (
    g as {
      Bun?: {
        sleep?: (ms: number) => Promise<void>;
        nanoseconds?: () => number;
        randomUUIDv7?: (encoding?: "hex", timestamp?: number | Date) => string;
      };
    }
  ).Bun;
  const bunSleep = bun?.sleep;
  const nodeCrypto = createRequire(import.meta.url)("node:crypto") as NodeCrypto;
  const hrtimeFn = process.hrtime;
  const hrtimeBigint = hrtimeFn.bigint;
  const hrtime = ((time?: [number, number]) => hrtimeFn.call(process, time)) as NodeJS.HRTime;
  hrtime.bigint = () => hrtimeBigint.call(hrtimeFn);
  const performanceNow = perf.now.bind(perf);
  return Object.freeze({
    setTimeout: g.setTimeout.bind(g) as typeof globalThis.setTimeout,
    clearTimeout: g.clearTimeout.bind(g) as typeof globalThis.clearTimeout,
    setInterval: g.setInterval.bind(g) as typeof globalThis.setInterval,
    clearInterval: g.clearInterval.bind(g) as typeof globalThis.clearInterval,
    setImmediate: setImmediateFn === undefined ? undefined : setImmediateFn.bind(g),
    clearImmediate: clearImmediateFn === undefined ? undefined : clearImmediateFn.bind(g),
    abortSignalTimeout: AbortSignal.timeout.bind(AbortSignal),
    hrtime,
    hrtimeBigint: hrtime.bigint,
    MessageChannel: g.MessageChannel,
    queueMicrotask: g.queueMicrotask.bind(g),
    Date: g.Date,
    dateNow: g.Date.now.bind(g.Date),
    performanceNow,
    mathRandom: Math.random.bind(Math),
    getRandomValues: cryptoObj.getRandomValues.bind(cryptoObj) as RawPrimitives["getRandomValues"],
    randomUUID: cryptoObj.randomUUID.bind(cryptoObj),
    fetch: g.fetch.bind(g) as typeof globalThis.fetch,
    randomBytes: nodeCrypto.randomBytes,
    randomInt: nodeCrypto.randomInt,
    randomFill: nodeCrypto.randomFill,
    randomFillSync: nodeCrypto.randomFillSync,
    bunNanoseconds: bun?.nanoseconds?.bind(bun),
    bunRandomUUIDv7: bun?.randomUUIDv7?.bind(bun),
    bunSleep: bunSleep === undefined ? undefined : bunSleep.bind(bun),
    kill: process.kill.bind(process),
    exit: process.exit.bind(process),
    pid: process.pid,
    capturedAt: performanceNow(),
  });
}

function stash(): RawPrimitives {
  return stashInternal("raw", capture);
}

/** The raw primitives, captured once per process. */
export const raw: RawPrimitives = stash();

/** One macrotask turn on the raw primitives (`setImmediate`, else a zero `setTimeout`). */
export function rawMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (raw.setImmediate !== undefined) raw.setImmediate(resolve);
    else raw.setTimeout(resolve, 0);
  });
}


