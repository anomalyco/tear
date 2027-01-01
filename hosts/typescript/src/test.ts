/**
 * Tests compose hosts: host() starts and drives one real app, and test() (in @tear/mbt) opens
 * every host a test names, lists what can happen next, sends actions, receives each host's reply
 * and checks invariants at quiet.
 *
 * @tear/host serves such tests over the host protocol v4: describe lists them, open opens a
 * trial's local hosts, and choices, act, reply, settle, check and close drive it. A test's act records
 * commands; local sends run in this process (in one tick for a concurrent step, or through a
 * host's own round), and the service replies and environment changes tear must perform are
 * returned in the act reply.
 */
import util from "node:util";
import { BuiltinsRuntime } from "./builtins/runtime.ts";
import { serveChannel } from "./channel.ts";
import type { CoverRequirement, FailureWire } from "./system/protocol.ts";
import {
  type CollectLabel,
  type Command,
  type EnvAction,
  type SystemEvent,
  type SystemError,
  type SystemErrorKind,
  type SystemReply,
  type SystemRequest,
  FrameReassembler,
  type OpenCall,
  ProtocolError,
  collectInto,
  coverRequirementsFromRecord,
  decodeSystemRequest,
  emptyLog,
  encodeChunkedFrame,
  encodeSystemReply,
  unencodable,
  unicodeOnly,
} from "./system/protocol.ts";
import type { Schedule, ScheduleLog } from "./protocol.ts";
import type { SchedulerProgress } from "./schedule.ts";
import { raw, rawMacrotask } from "./system/raw.ts";
import { extraProcesses } from "./processes.ts";
import { isRing1Active } from "./system/tear-shm.ts";
import { thrownMessage, thrownStack, withCauses } from "./system/thrown.ts";
import type { TimerKind, VirtualHostClock } from "./virtual-clock.ts";
import { createVirtualClock, type VirtualClock } from "./system/contract.ts";
import { type Choice, type Gen, choice, g, generated, isGen } from "./gen.ts";

export { choice, g, generated, isGen };
export type { Choice, Gen };

const MS_NS = 1_000_000n;
const MAX_U64_NS = (1n << 64n) - 1n;

/**
 * How long an act may still finish after a scheduler reports an outcome it cannot settle out of.
 * An act that leaves a blocked statement behind as state (a host that starts a wait and returns)
 * wins the race and is reported by the next settle; one that is waiting on it does not, and the
 * delay is far below the I/O deadline and the host call timeout.
 */
const STALL_GRACE_MS = 100;

/**
 * How long a clock: "virtual" request may keep waiting once its node went quiet (real I/O, say):
 * well inside tear's 10 s call timeout, so the host says why instead of being killed.
 */
export const VIRTUAL_WAIT_MS = 2_000;

const RESERVED = new Set(["env"]);

/** Why a scheduler's settle returned (see EffectHostScheduler). */
export interface SchedulerSettle {
  /** No task runnable, no timer due, and no I/O open. */
  readonly settled: boolean;
  readonly reason: string;
  /** Keys of the I/O still open. */
  readonly pendingIo: readonly string[];
  /** The earliest pending timer, in virtual nanoseconds, if any. */
  readonly nextTimerNs: bigint | null;
}

/** The decision streams a host scheduler follows. */
export type DecisionStream = "runtime" | "db";

/** A history event a scheduler emits during a request, as the step's events carry it. */
export interface SchedulerEvent {
  readonly name: string;
  readonly data?: unknown;
}

/**
 * A scheduler that controls the app's work and follows tear's schedule (EffectHostScheduler from
 * @tear/host/effect runs its tasks; DbGates from @tear/host/db orders its database statements).
 * The library starts it on each step's stream schedule, settles it at quiet, and reports the
 * decisions it logged on that stream.
 */
export interface HostScheduler {
  /**
   * Which decision stream it follows: "runtime" (the default) for a scheduler that runs the
   * app's tasks, "db" for one that orders the app's statements. A runtime scheduler and
   * `clock: "virtual"` are exclusive; db schedulers don't run the app's tasks, so they may
   * share a virtual clock.
   */
  readonly stream?: DecisionStream;
  /**
   * Starts the state one step keeps across its requests (an act and then its turn): connection
   * ids and wait edges number once per step, not once per request.
   */
  beginStep?(): void;
  /** Starts a request; `continuation` is true for a later request of the same step (its turn). */
  begin(schedule: Schedule | undefined, continuation?: boolean): void;
  /**
   * How many of a concurrent round's acts can still call this scheduler: those of the hosts that
   * use it before the first act, then one fewer each time an act ends. Optional: only a scheduler
   * that waits for a round's calls to start them together needs it, since the schedule's `calls`
   * counts the actions of every host.
   */
  expectCalls?(calls: number): void;
  log(): ScheduleLog;
  /** Cheap scheduling progress counters; defaults to reading `log()` when absent. */
  progress?(): SchedulerProgress;
  settle(): Promise<SchedulerSettle>;
  /**
   * Holds choice points while no request is driving the step, so nothing the app starts between
   * an act's reply and the next turn is decided outside a log the token records. Optional: a
   * scheduler that doesn't decide (one that only runs tasks) has nothing to hold.
   */
  pause?(): void;
  /** Resumes choice points for the request that is driving the step now. */
  resume?(): void;
  /**
   * Starts a read-only hook (observe, choices, check). A scheduler that gates statements releases
   * them at once in default order while it runs, without a decision from the step's schedule, so
   * a hook that reads through the app's own gated pool finishes; nothing it sends enters the
   * step's token or consumes the schedule's randomness.
   */
  beginObserve?(): void;
  /** Ends a read-only hook; choice points stay held until the next request resumes them. */
  endObserve?(): void;
  /**
   * Watches for an outcome that can never settle (an `io` outcome) while an act is pending, and
   * calls `listener` once with it; an idle outcome is never reported. If it clears before the
   * library acts on it, the listener is called again with `null`. Returns a function that stops
   * watching. Optional: without it, an act waits for its own promise (bounded only by the host
   * call timeout). A statement stuck past its deadline is then the one an act can name.
   */
  onStall?(listener: (outcome: SchedulerSettle | null) => void): () => void;
  /**
   * Reports any observation that is due now (optional), before an act's reply is written, so a
   * wait the app already made is reported with the act that made it and not with the next
   * request. DbGates polls its lock probe once here.
   */
  flush?(): Promise<void>;
  /**
   * The events it emitted since the last call, appended to the step's events as the host's own.
   * Optional: a scheduler that only drives tasks has none.
   */
  takeEvents?(): readonly SchedulerEvent[];
  /**
   * Ends pending work so a host's `close` can finish: a statement blocked in the server, or a
   * pool whose `end()` waits for it, would otherwise hang until the host call timeout. The trial
   * calls this for every scheduler before any host's `close`, and when a step fails as
   * `no-quiet`. Optional.
   */
  abort?(): void;
  teardown(): void;
}

/** What a local host's hooks see of the trial: its seed, bug, service addresses, dirs and clock. */
export interface HostCtx {
  readonly seed: bigint;
  readonly bug?: string;
  /** The stand-in services' base URLs, by name. */
  readonly services: Readonly<Record<string, string>>;
  readonly dataDir: string;
  readonly sharedDir?: string;
  readonly recordDir?: string;
  /** The trial's virtual clock, for a host with clock: "virtual"; absent otherwise. */
  readonly clock?: VirtualHostClock;
}

/** A local host: one real app this process starts and drives. */
export interface Host<App = unknown, A = unknown, Reply = unknown, Snap = unknown> {
  readonly kind: "tear-host";
  open(ctx: HostCtx): App | Promise<App>;
  act(app: App, action: A, ctx: HostCtx): Reply | Promise<Reply>;
  /** The app's snapshot at quiet, read-only; becomes w.snapshots.<name>. */
  observe?(app: App, ctx: HostCtx): Snap | Promise<Snap>;
  /** Awaits work tear can't see, after every step (was quiet). */
  settle?(app: App, ctx: HostCtx): void | Promise<void>;
  /** The app's schedulers, one per decision stream it follows. */
  scheduler?(app: App): HostScheduler | readonly HostScheduler[] | undefined;
  close?(app: App, ctx: HostCtx): void | Promise<void>;
  /** Runs the app on the trial's builtins runtime; not with a runtime scheduler. */
  clock?: "virtual";
  /** A concurrent step's runner; the default starts every act in the same tick. */
  round?(app: App, actions: A[], ctx: HostCtx): Reply[] | Promise<Reply[]>;
  /** Trials a host process serves before a fresh one starts. */
  maxTrials?: number;
}

/** The declaration host() takes: Host without the kind it adds. */
export type HostSpec<App = unknown, A = unknown, Reply = unknown, Snap = unknown> = Omit<Host<App, A, Reply, Snap>, "kind">;

/** Declares a local host: one real app, opened, driven and observed in this process. */
export function host<App, A = unknown, Reply = unknown, Snap = unknown>(spec: HostSpec<App, A, Reply, Snap>): Host<App, A, Reply, Snap> {
  if (typeof spec !== "object" || spec === null) throw new Error("host(spec): spec must be an object");
  if (typeof spec.open !== "function") throw new Error("host: open must be a function");
  if (typeof spec.act !== "function") throw new Error("host: act must be a function");
  for (const hook of ["observe", "settle", "scheduler", "close", "round"] as const) {
    if (spec[hook] !== undefined && typeof spec[hook] !== "function") throw new Error("host: " + hook + " must be a function");
  }
  if (spec.clock !== undefined && spec.clock !== "virtual") throw new Error('host: clock must be "virtual" (or left out)');
  if (spec.maxTrials !== undefined && (!Number.isSafeInteger(spec.maxTrials) || spec.maxTrials < 1)) {
    throw new Error("host: maxTrials must be a whole number >= 1, got " + String(spec.maxTrials));
  }
  return Object.freeze({ ...spec, kind: "tear-host" as const });
}

/** A host map: the test's hosts by name. */
export type HostMap = Record<string, Host<any, any, any, any>>;
type AnyHost = Host<any, any, any, any>;

export type AppOf<H> = H extends Host<infer App, any, any, any> ? App : never;
export type ActionOf<H> = H extends Host<any, infer A, any, any> ? A : never;
export type ReplyOf<H> = H extends Host<any, any, infer R, any> ? R : never;
export type SnapshotOf<H> = H extends Host<any, any, any, infer Snap> ? Snap : never;

/** One send a test made, as its reply hook receives it. */
export interface Sent<A = unknown> {
  /** The send's name, unique in the trial (client#1). */
  readonly id: string;
  /** The step the send was made in: 1 for the first step, the number failures print. */
  readonly step: number;
  readonly host: string;
  readonly action: A;
}

/** One host's command handle in a test's world. */
export interface HostPort<A = unknown> {
  send(action: A): Sent<A>;
}

/** One stand-in service's command handle in a test's world. */
export interface ServicePort {
  reply(callId: string, part: unknown): void;
}

/** The environment changes a test's act can record. */
export interface EnvPort {
  hold(link: string): void;
  release(link: string): void;
  advance(ms: number): void;
  cut(link: string): void;
  restart(host: string): void;
  evict(node: string): void;
}

/**
 * What a test sees of the trial: its state, the step, the hosts' apps and snapshots, the open
 * stand-in calls, the step's events, and the handles its act records commands with.
 */
export interface World<S = undefined, H extends HostMap = HostMap> {
  state: S;
  /** 0 at boot, then 1, 2, … for each step. */
  readonly step: number;
  readonly seed: bigint;
  readonly bug?: string;
  readonly nowNs: bigint;
  readonly snapshots: { readonly [K in keyof H]: SnapshotOf<H[K]> };
  /** The live apps, by host name (read-only use in choices and check). */
  readonly apps: { readonly [K in keyof H]: AppOf<H[K]> };
  readonly calls: readonly OpenCall[];
  /** The events emitted during the current step. */
  readonly events: readonly SystemEvent[];
  readonly hosts: { readonly [K in keyof H]: HostPort<ActionOf<H[K]>> };
  readonly services: Readonly<Record<string, ServicePort>>;
  readonly env: EnvPort;
  /** Records an event at the current step. */
  emit(name: string, data?: unknown): void;
}

/** What `check` sees: the world plus `collect`, available only in check. */
export interface CheckWorld<S = undefined, H extends HostMap = HostMap> extends World<S, H> {
  /** Records a label this check saw, in category "events" unless given. */
  collect(tag: string, category?: string): void;
}

/** A test a host serves: its local hosts and how to drive them. */
export interface Test<A = unknown, S = undefined, H extends HostMap = HostMap> {
  readonly kind: "tear-test";
  id: string;
  description?: string;
  maxSteps?: number;
  /** The planted bug's name (--plant-bug). */
  bug?: string;
  /** Fake services the test uses, by name. */
  services?: string[];
  /** Process hosts only: who may talk to whom. */
  links?: Readonly<Record<string, readonly string[]>>;
  /** Process hosts only: how far time flows at quiet (0: never). */
  horizonMs?: number;
  /** Actions drawn per step when at least two. */
  concurrency?: number;
  /** Sends still pending at trial end pass. */
  allowPending?: boolean;
  /** Coverage requirements by label, in declaration order. */
  cover?: Readonly<Record<string, number>>;
  readonly hosts: H;
  /** The optional user state, made once at open. */
  state?(): S;
  /** The choices for the next step. Synchronous, and read-only. */
  choices(w: World<S, H>): Choice<A>[];
  /** Records the commands that carry the action out; may update w.state and assert. */
  act?(w: World<S, H>, action: A): void | Promise<void>;
  /** One call per host reply, in the order the replies arrived; may update w.state and assert. */
  reply?(w: World<S, H>, sent: Sent<A>, reply: unknown): void | Promise<void>;
  /** Read-only invariants, at quiet after boot and every step. */
  check?(w: CheckWorld<S, H>): void | Promise<void>;
}

type AnyTest = Test<any, any, any>;
type AnyCheckWorld = CheckWorld<any, any>;

/** A test failure: an assertion, or a known bug the trial ran into. */
export class TestFailure extends Error {
  readonly failure: FailureWire;
  /** The hook that failed, when it isn't the op that reports it (a check inside boot). */
  readonly phase: string | undefined;

  constructor(failure: FailureWire, phase?: string) {
    super(failure.message);
    this.name = "TestFailure";
    this.failure = failure;
    this.phase = phase;
  }
}

/** Whether err is a TestFailure, from any realm: in Jest the test's own is another class. */
export function isTestFailure(err: unknown): err is TestFailure {
  try {
    if (err instanceof TestFailure) return true;
    const { name, failure } = err as Partial<TestFailure>;
    return name === "TestFailure" && typeof failure === "object" && failure !== null;
  } catch {
    return false;
  }
}

const MAX_PREVIEW = 2_000;

/** A web built-in's kind and what it holds: its entries in order, or a Blob's or File's fields. */
type WebContent = { kind: "Headers" | "URLSearchParams" | "FormData"; held: [string, unknown][] } | { kind: "Blob" | "File"; held: object };

const INSPECT_DEPTH = 6;
const INSPECT_ARRAY_LIMIT = 100;

const NATIVE_INSPECT = new Set(
  [Headers, URLSearchParams, FormData, Blob, File]
    .map((ctor) => (ctor.prototype as unknown as Record<PropertyKey, unknown>)[util.inspect.custom])
    .filter((fn): fn is unknown => typeof fn === "function"),
);
const NATIVE_TO_JSON = new Set(
  [Headers, URLSearchParams, FormData, Blob, File]
    .map((ctor) => (ctor.prototype as unknown as Record<PropertyKey, unknown>)["toJSON"])
    .filter((fn): fn is unknown => typeof fn === "function"),
);
const HAS_NATIVE_TO_JSON = NATIVE_TO_JSON.size > 0;
const NATIVE_TO_JSON_KINDS = new Set(
  ([
    ["Headers", Headers],
    ["URLSearchParams", URLSearchParams],
    ["FormData", FormData],
    ["Blob", Blob],
    ["File", File],
  ] as const)
    .filter(([, ctor]) => typeof (ctor.prototype as unknown as Record<PropertyKey, unknown>)["toJSON"] === "function")
    .map(([kind]) => kind),
);

const blobSizeGetter = Object.getOwnPropertyDescriptor(Blob.prototype, "size")?.get;
const blobTypeGetter = Object.getOwnPropertyDescriptor(Blob.prototype, "type")?.get;
const fileNameGetter = Object.getOwnPropertyDescriptor(File.prototype, "name")?.get;
const lookupGetter = (Object.prototype as { __lookupGetter__?: (this: object, prop: string) => (() => unknown) | undefined }).__lookupGetter__;
const FAST_SCAN_MAX_DEPTH = 32;
const FAST_SCAN_MAX_STEPS = 200_000;

/** Whether `proto` is one of the native web built-in prototypes (for cross-realm built-in methods). */
function isBuiltinWebProto(proto: object, fn: unknown): boolean {
  const parent = Object.getPrototypeOf(proto) as object | null;
  if (parent === null || Object.getPrototypeOf(parent) !== null) return false;
  const tag = Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag)?.value;
  if (tag !== "Headers" && tag !== "URLSearchParams" && tag !== "FormData" && tag !== "Blob") return false;
  return typeof fn === "function" && Function.prototype.toString.call(fn).includes("[native code]");
}

/** Whether `value` has a user-defined override for `key` (not a built-in prototype method), without invoking getters. */
function hasCustomMethod(value: object, key: PropertyKey, nativeMethods: ReadonlySet<unknown>): boolean {
  try {
    if (!(key in value)) return false;
    let proto: object | null = value;
    while (proto !== null) {
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (desc !== undefined) {
        if (!("value" in desc)) return true;
        if (typeof desc.value !== "function" || nativeMethods.has(desc.value)) return false;
        return proto === value || !isBuiltinWebProto(proto, desc.value);
      }
      proto = Object.getPrototypeOf(proto) as object | null;
    }
  } catch {
    return true;
  }
  return false;
}

/** Whether `one` is a plain object or array without a custom `Symbol.toStringTag` (fast-path skip for web built-ins). */
function isUntaggedPlain(one: object): boolean {
  try {
    const proto = Object.getPrototypeOf(one) as object | null;
    return (proto === Object.prototype || proto === Array.prototype) && !(Symbol.toStringTag in one);
  } catch {
    return false;
  }
}

/** Own enumerable data-and-accessor descriptors on `value` for preserving extra properties on web built-ins. */
function ownEnumerableKeys(value: object): string[] {
  try {
    return Object.keys(value);
  } catch {
    return [];
  }
}

/** What a Headers, URLSearchParams, FormData, Blob or File holds for failure display; undefined for anything else. */
function webContent(value: unknown): WebContent | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    // Not instanceof, which misses these from another realm.
    const kind = Object.prototype.toString.call(value).slice(8, -1);
    if (kind === "Headers" || kind === "URLSearchParams" || kind === "FormData") {
      const held: [string, unknown][] = [];
      for (const entry of value as Iterable<unknown>) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") return undefined;
        held.push([entry[0], entry[1]]);
      }
      return { kind, held };
    }
    // Node tags a File as File, Bun as Blob. Read via prototype getters so shadowing own properties don't mask them.
    if (kind === "Blob" || kind === "File") {
      const size = blobSizeGetter !== undefined ? blobSizeGetter.call(value) : (value as Blob).size;
      const type = blobTypeGetter !== undefined ? blobTypeGetter.call(value) : (value as Blob).type;
      if (typeof size !== "number" || typeof type !== "string") return undefined;
      let name: unknown;
      try {
        name = fileNameGetter !== undefined ? fileNameGetter.call(value) : undefined;
      } catch {
        name = undefined;
      }
      return typeof name === "string" ? { kind: "File", held: { name, size, type } } : { kind: "Blob", held: { size, type } };
    }
  } catch {
    // A prototype, a revoked Proxy, or an object that only claims the tag: shown by its keys.
  }
  return undefined;
}

/** Whether `one` is an object or array `printable` recurses into (skipping custom-inspect and built-ins). */
function isPlainContainer(one: object): boolean {
  try {
    return (Array.isArray(one) || Object.prototype.toString.call(one) === "[object Object]") && !(util.inspect.custom in one);
  } catch {
    return false;
  }
}

function isArrayIndex(key: PropertyKey): boolean {
  if (typeof key !== "string") return false;
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && String(n) === key;
}

/** Fast read-only scan for any web built-in within what `util.inspect` prints, returning hits and their ancestor containers. */
function findWebContent(value: unknown, maxDepth = INSPECT_DEPTH): { found: Map<object, WebContent>; ancestors: Set<object> } | null {
  if (maxDepth < 0) return null;
  const found = new Map<object, WebContent>();
  const ancestors = new Set<object>();
  const seen = new Map<object, number>();
  const walk = (one: unknown, depth: number): boolean => {
    if (typeof one !== "object" || one === null || depth > maxDepth + 1) return false;
    if (found.has(one)) return true;
    const prev = seen.get(one);
    if (prev !== undefined && prev <= depth) return ancestors.has(one);
    seen.set(one, depth);
    const plain = isUntaggedPlain(one);
    if (!plain && !hasCustomMethod(one, util.inspect.custom, NATIVE_INSPECT)) {
      const web = webContent(one);
      if (web !== undefined) {
        found.set(one, web);
        return true;
      }
    }
    if (depth > maxDepth || (!plain && !isPlainContainer(one))) return false;
    if (plain) {
      try {
        if (util.inspect.custom in one) return false;
      } catch {
        return false;
      }
    }
    let hit = false;
    try {
      if (Array.isArray(one)) {
        const keys = Reflect.ownKeys(one);
        let items = 0;
        if (util.types.isProxy(one)) {
          // A Proxy's ownKeys trap can return keys in any order, so don't assume OrdinaryOwnPropertyKeys ordering.
          for (const key of keys) {
            if (isArrayIndex(key)) {
              if (items >= INSPECT_ARRAY_LIMIT) continue;
              items++;
            } else if (key === "length") {
              continue;
            }
            const desc = Object.getOwnPropertyDescriptor(one, key);
            if (desc !== undefined && "value" in desc && walk(desc.value, depth + 1)) hit = true;
          }
        } else {
          let idx = 0;
          for (; idx < keys.length; idx++) {
            const key = keys[idx]!;
            if (key === "length") {
              idx++;
              break;
            }
            if (isArrayIndex(key)) {
              if (items >= INSPECT_ARRAY_LIMIT) {
                // OrdinaryOwnPropertyKeys orders array indices before "length" and any non-index properties after it.
                if (keys[keys.length - 1] === "length") {
                  idx = keys.length;
                  break;
                }
                let end = keys.length - 1;
                while (end > idx && keys[end] !== "length") end--;
                idx = end + 1;
                break;
              }
              items++;
            }
            const desc = Object.getOwnPropertyDescriptor(one, key);
            if (desc !== undefined && "value" in desc && walk(desc.value, depth + 1)) hit = true;
          }
          for (; idx < keys.length; idx++) {
            const desc = Object.getOwnPropertyDescriptor(one, keys[idx]!);
            if (desc !== undefined && "value" in desc && walk(desc.value, depth + 1)) hit = true;
          }
        }
      } else {
        for (const key of Reflect.ownKeys(one)) {
          const desc = Object.getOwnPropertyDescriptor(one, key);
          if (desc !== undefined && "value" in desc && walk(desc.value, depth + 1)) hit = true;
        }
      }
    } catch {
      // A revoked Proxy or throwing trap: leave untouched.
    }
    if (hit) ancestors.add(one);
    return hit;
  };
  walk(value, 0);
  return found.size > 0 ? { found, ancestors } : null;
}

/** util.inspect on one line, with what web built-ins hold, respecting remaining inspect depth. */
function inspected(value: unknown, visiting?: Set<object>, depth = INSPECT_DEPTH): string {
  if (depth < 0) {
    if (typeof value === "object" && value !== null) {
      if (visiting?.has(value)) return "[Circular]";
      if (!isUntaggedPlain(value) && !hasCustomMethod(value, util.inspect.custom, NATIVE_INSPECT)) {
        const web = webContent(value);
        if (web !== undefined) return `[${web.kind}]`;
      }
    }
    return util.inspect(value, { depth: -1, maxArrayLength: INSPECT_ARRAY_LIMIT, breakLength: Infinity, compact: true });
  }
  return util.inspect(printable(value, visiting, depth), { depth, maxArrayLength: INSPECT_ARRAY_LIMIT, breakLength: Infinity, compact: true });
}

/** Formats own enumerable properties on a web built-in without invoking getters or recursing into cycles. */
function extraPropsText(orig: object, visiting: Set<object>, depth: number): string[] {
  const extras: string[] = [];
  for (const key of ownEnumerableKeys(orig)) {
    const desc = Object.getOwnPropertyDescriptor(orig, key);
    if (desc === undefined) continue;
    let shown: string;
    if (!("value" in desc)) {
      shown = "[Getter]";
    } else if (typeof desc.value === "object" && desc.value !== null && visiting.has(desc.value)) {
      shown = "[Circular]";
    } else {
      shown = inspected(desc.value, visiting, depth);
    }
    extras.push(`${key}: ${shown}`);
  }
  return extras;
}

/** A web built-in as a message shows it: FormData { 'a' => '1', 'b' => '2', 'a' => '3' }. */
function webText(orig: object, web: WebContent, visiting: Set<object>, depth: number): string {
  if (visiting.has(orig)) return "[Circular]";
  if (depth < 0) return `[${web.kind}]`;
  visiting.add(orig);
  try {
    const extras = extraPropsText(orig, visiting, depth - 1);
    if (!Array.isArray(web.held)) {
      if (extras.length === 0) return web.kind + " " + inspected(web.held, visiting, 0);
      const base = Object.entries(web.held).map(([k, v]) => `${k}: ${inspected(v, visiting, 0)}`);
      return `${web.kind} { ${[...base, ...extras].join(", ")} }`;
    }
    const entries = web.held.map(([key, one]) => inspected(key, visiting, 0) + " => " + inspected(one, visiting, depth - 1));
    const parts = [...entries, ...extras];
    return parts.length === 0 ? web.kind + " {}" : web.kind + " { " + parts.join(", ") + " }";
  } finally {
    visiting.delete(orig);
  }
}

/**
 * value, or a copy of only the containers holding web built-ins, with those replaced by their
 * text: Bun inspects a Headers, FormData or Blob as empty, and Node groups a FormData's repeated keys.
 */
function printable(value: unknown, visiting = new Set<object>(), maxDepth = INSPECT_DEPTH): unknown {
  const scan = findWebContent(value, maxDepth);
  if (scan === null) return value;
  const { found, ancestors } = scan;
  const activeCopies = new Map<object, object>();
  const copiesByDepth = new Map<object, Map<number, object>>();
  const copy = (one: unknown, depth: number): unknown => {
    if (typeof one !== "object" || one === null) return one;
    const web = found.get(one);
    if (web !== undefined) {
      if (visiting.has(one)) return { [util.inspect.custom]: () => "[Circular]" };
      const text = webText(one, web, visiting, maxDepth - depth);
      return { [util.inspect.custom]: () => text };
    }
    if (!ancestors.has(one)) return one;
    if (visiting.has(one)) return activeCopies.get(one) ?? { [util.inspect.custom]: () => "[Circular]" };
    const cached = copiesByDepth.get(one)?.get(depth);
    if (cached !== undefined) return cached;
    if (depth > maxDepth) return one;
    visiting.add(one);
    const out: object = Array.isArray(one) ? [] : {};
    activeCopies.set(one, out);
    try {
      const own = Object.getOwnPropertyDescriptors(one) as Record<PropertyKey, PropertyDescriptor>;
      // A getter stays one, so it doesn't run.
      for (const key of Reflect.ownKeys(own)) if ("value" in own[key]!) own[key]!.value = copy(own[key]!.value, depth + 1);
      const built = Object.defineProperties(Object.setPrototypeOf(out, Object.getPrototypeOf(one)), own);
      let byDepth = copiesByDepth.get(one);
      if (byDepth === undefined) {
        byDepth = new Map();
        copiesByDepth.set(one, byDepth);
      }
      byDepth.set(depth, built);
      return built;
    } catch {
      return one;
    } finally {
      activeCopies.delete(one);
      visiting.delete(one);
    }
  };
  return copy(value, 0);
}

/** A value as a failure message shows it: compact, and never longer than a screenful. */
function preview(value: unknown): string {
  let text: string;
  try {
    text = inspected(value);
  } catch {
    try {
      text = String(value);
    } catch {
      text = "[unprintable]";
    }
  }
  // Half a character can't be sent to tear, so none is kept and the cut doesn't make one.
  const clean = (text as string & { toWellFormed(): string }).toWellFormed();
  if (clean.length <= MAX_PREVIEW) return clean;
  const last = clean.charCodeAt(MAX_PREVIEW - 1);
  return clean.slice(0, last >= 0xd800 && last <= 0xdbff ? MAX_PREVIEW - 1 : MAX_PREVIEW) + "…";
}

/** Copies own enumerable properties of `orig` onto `target`, keeping `__proto__` as a data property and deferring getters. */
function copyOwnEnumerable(target: Record<string, unknown>, orig: object, keys: string[]): Record<string, unknown> {
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(orig, key);
    if (desc === undefined || !desc.enumerable) continue;
    Object.defineProperty(
      target,
      key,
      "value" in desc
        ? { value: desc.value, enumerable: true, writable: true, configurable: true }
        : { get: desc.get ? () => desc.get!.call(orig) : undefined, enumerable: true, configurable: true },
    );
  }
  return target;
}

/** Groups `[key, value]` entries into an object matching Bun's FormData/URLSearchParams toJSON shape. */
function groupedEntries(held: [string, unknown][]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const repeated = new Set<string>();
  for (const [key, val] of held) {
    if (!Object.prototype.hasOwnProperty.call(out, key)) {
      Object.defineProperty(out, key, { value: val, enumerable: true, writable: true, configurable: true });
    } else if (repeated.has(key)) {
      (out[key] as unknown[]).push(val);
    } else {
      repeated.add(key);
      Object.defineProperty(out, key, { value: [out[key], val], enumerable: true, writable: true, configurable: true });
    }
  }
  return out;
}

/** Builds the native Bun toJSON base shape for a web built-in (without own enumerable extras). */
function webJsonBase(web: WebContent): Record<string, unknown> {
  if (web.kind === "Headers") {
    // The shape of Bun's own Headers.toJSON. Only set-cookie can repeat.
    const cookies = web.held.filter(([name]) => name === "set-cookie").map(([, cookie]) => cookie);
    return { ...Object.fromEntries(web.held), ...(cookies.length > 0 ? { "set-cookie": cookies } : {}) };
  }
  return Array.isArray(web.held) ? groupedEntries(web.held) : { ...(web.held as Record<string, unknown>) };
}

/** Compares two native Bun toJSON leaf values (handling fresh File wrappers that FormData.toJSON creates). */
function sameNativeWebLeaf(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  const wa = webContent(a);
  const wb = webContent(b);
  if (wa === undefined || wb === undefined || wa.kind !== wb.kind || Array.isArray(wa.held) || Array.isArray(wb.held)) return false;
  const ha = wa.held as { name?: string; size?: number; type?: string };
  const hb = wb.held as { name?: string; size?: number; type?: string };
  return ha.name === hb.name && ha.size === hb.size && ha.type === hb.type;
}

/** Whether `current` matches what Bun's native toJSON produces for `web` (false if a self-deleting custom toJSON ran). */
function matchesNativeWebJson(current: object, web: WebContent, base: Record<string, unknown>): boolean {
  try {
    // Bun tags URLSearchParams (always) and non-empty FormData toJSON outputs, while an empty FormData.toJSON() is [object Object].
    if (
      (web.kind === "URLSearchParams" || (web.kind === "FormData" && Array.isArray(web.held) && web.held.length > 0)) &&
      Object.prototype.toString.call(current) !== `[object ${web.kind}]`
    ) {
      return false;
    }
    const curKeys = Object.keys(current);
    const baseKeys = Object.keys(base);
    if (curKeys.length !== baseKeys.length) return false;
    const curRec = current as Record<string, unknown>;
    for (const k of baseKeys) {
      if (!Object.prototype.hasOwnProperty.call(current, k)) return false;
      const a = curRec[k];
      const b = base[k];
      if (Array.isArray(b)) {
        if (!Array.isArray(a) || a.length !== b.length) return false;
        for (let i = 0; i < b.length; i++) if (!sameNativeWebLeaf(a[i], b[i])) return false;
      } else if (!sameNativeWebLeaf(a, b)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Fast bounded read-only check for whether `root` can contain any non-plain object, getter, Proxy,
 * custom `toJSON`, or cycle. When false, plain `JSON.stringify(root)` produces identical output on
 * the engine's fast C++ path without invoking a JS replacer.
 */
function mayNeedWebReplacer(root: unknown): boolean {
  if (lookupGetter === undefined) return true;
  let steps = 0;
  const walk = (one: unknown, depth: number): boolean => {
    if (typeof one === "function" || typeof one === "bigint") return true;
    if (typeof one !== "object" || one === null) return false;
    if (depth > FAST_SCAN_MAX_DEPTH || ++steps > FAST_SCAN_MAX_STEPS || util.types.isProxy(one)) return true;
    const proto = Object.getPrototypeOf(one) as object | null;
    if (Array.isArray(one) && proto === Array.prototype) {
      if (Symbol.toStringTag in one || "toJSON" in one) return true;
      const arr = one as unknown[];
      if (arr.length > FAST_SCAN_MAX_STEPS) return true;
      for (let i = 0; i < arr.length; i++) {
        if (++steps > FAST_SCAN_MAX_STEPS || lookupGetter.call(arr, i as unknown as string) !== undefined) return true;
        const v = arr[i];
        if (typeof v === "object" ? v !== null && walk(v, depth + 1) : typeof v === "function" || typeof v === "bigint") return true;
      }
      return false;
    }
    if (proto === Object.prototype) {
      if (Symbol.toStringTag in one || "toJSON" in one) return true;
      const rec = one as Record<string, unknown>;
      for (const k in rec) {
        if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
        if (++steps > FAST_SCAN_MAX_STEPS || lookupGetter.call(rec, k) !== undefined) return true;
        const v = rec[k];
        if (typeof v === "object" ? v !== null && walk(v, depth + 1) : typeof v === "function" || typeof v === "bigint") return true;
      }
      return false;
    }
    return true;
  };
  try {
    return walk(root, 0);
  } catch {
    return true;
  }
}

/** Reads own data property `holder[key]` without invoking getters or Proxy get traps, avoiding descriptor allocations on plain objects. */
function rawOwnValue(holder: object, key: string): unknown {
  if (lookupGetter !== undefined && !util.types.isProxy(holder)) {
    try {
      if (!Object.prototype.hasOwnProperty.call(holder, key)) return undefined;
      if (lookupGetter.call(holder, key) === undefined) return (holder as Record<string, unknown>)[key];
    } catch {
      // Fall through to descriptor lookup.
    }
  }
  try {
    return Object.getOwnPropertyDescriptor(holder, key)?.value;
  } catch {
    return undefined;
  }
}

/** Formats a web built-in's JSON payload in Bun's grouped object shape, preserving own enumerable properties (including `__proto__`). */
function webJsonPayload(orig: object, web: WebContent, base = webJsonBase(web)): unknown {
  const keys = ownEnumerableKeys(orig);
  if (keys.length === 0) return base;
  return keys.some((k) => Object.prototype.hasOwnProperty.call(base, k))
    ? { [web.kind.toLowerCase()]: base, extra: copyOwnEnumerable({}, orig, keys) }
    : copyOwnEnumerable(base, orig, keys);
}

/**
 * A failed assertion's value as the failure carries it, serialized once so a toJSON or getter
 * runs once: its preview when tear can't take it (a bigint, a cycle, half a character).
 */
function jsonSafe(value: unknown): unknown {
  try {
    if (HAS_NATIVE_TO_JSON && !mayNeedWebReplacer(value)) {
      const fast = JSON.stringify(value);
      return fast === undefined ? undefined : JSON.parse(unicodeOnly(fast));
    }
    const stack: object[] = [];
    const stackWeb: (object | null)[] = [];
    const activeWeb = new Set<object>();
    const text = JSON.stringify(value, function (this: object, key: string, current: unknown): unknown {
      if (typeof current !== "object" || current === null) return current;
      if (activeWeb.size > 0) {
        while (stack.length > 0 && stack[stack.length - 1] !== this) {
          stack.pop();
          const popped = stackWeb.pop();
          if (popped !== null && popped !== undefined) activeWeb.delete(popped);
        }
      }
      const plain = isUntaggedPlain(current);
      if (plain && (!HAS_NATIVE_TO_JSON || Array.isArray(current))) {
        if (activeWeb.size > 0) {
          stack.push(current);
          stackWeb.push(null);
        }
        return current;
      }
      // On Bun, Headers/FormData/URLSearchParams toJSON already ran on `current`: inspect the raw property on `this`.
      const raw = rawOwnValue(this, key);
      const orig = typeof raw === "object" && raw !== null ? raw : current;
      if (plain && orig === current) {
        if (activeWeb.size > 0) {
          stack.push(current);
          stackWeb.push(null);
        }
        return current;
      }
      let out: unknown = current;
      let expandedWeb: object | null = null;
      if (!hasCustomMethod(orig, "toJSON", NATIVE_TO_JSON)) {
        const web = webContent(orig);
        if (web !== undefined) {
          if (orig !== current && !NATIVE_TO_JSON_KINDS.has(web.kind)) {
            // A custom toJSON ran (and may have deleted itself) on a type with no native toJSON: keep its output.
          } else if (orig !== current && ownEnumerableKeys(orig).length === 0) {
            // Bun's native Headers/FormData/URLSearchParams toJSON already produced the grouped object (or a self-deleting custom toJSON did).
          } else {
            const base = webJsonBase(web);
            if (orig !== current && !matchesNativeWebJson(current, web, base)) {
              // A self-deleting custom toJSON ran on a Bun built-in that also carries own extra properties: keep its output.
            } else {
              if (activeWeb.has(orig)) throw new TypeError("Converting circular structure to JSON");
              out = webJsonPayload(orig, web, base);
              expandedWeb = orig;
            }
          }
        }
      }
      if ((activeWeb.size > 0 || expandedWeb !== null) && typeof out === "object" && out !== null) {
        stack.push(out);
        stackWeb.push(expandedWeb);
        if (expandedWeb !== null) activeWeb.add(expandedWeb);
      }
      return out;
    });
    return text === undefined ? undefined : JSON.parse(unicodeOnly(text));
  } catch {
    return preview(value);
  }
}

/** A built-in's kind and what it holds where Object.keys can't see it; undefined for any other object. */
function hiddenContent(value: object): unknown[] | undefined {
  const { types } = util;
  if (types.isMap(value)) return ["map"]; // their entries are compared by sameEntries
  if (types.isSet(value)) return ["set"];
  if (types.isDate(value)) return ["date", value.getTime()];
  if (types.isRegExp(value)) return ["regexp", value.source, value.flags];
  if (types.isNativeError(value)) return ["error", value.name, value.message];
  if (types.isSharedArrayBuffer(value)) return ["sab", Buffer.from(value).toString("latin1")];
  if (types.isArrayBuffer(value)) {
    const { detached } = value as { detached?: boolean }; // ES2024. Reading a detached buffer throws.
    return ["ab", detached || Buffer.from(value).toString("latin1")];
  }
  // Not instanceof, which misses these from another realm.
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object URL]") return ["url", (value as URL).href];
  try {
    if (tag === "[object Headers]" || tag === "[object URLSearchParams]" || tag === "[object FormData]") return [tag, [...(value as Iterable<unknown>)]];
    // Node tags a File as File, Bun as Blob. The bytes can't be read without waiting.
    if (tag === "[object Blob]" || tag === "[object File]") {
      const { size, type, name } = value as File;
      if (typeof size === "number") return ["blob", size, type, name];
    }
  } catch {
    // A prototype, or an object that only claims the tag: compared by its keys.
  }
  return undefined;
}

type Entries = ReadonlyMap<unknown, unknown> | ReadonlySet<unknown>;

/** Whether two Maps, or two Sets, hold deeply equal entries, in any order. */
function sameEntries(a: Entries, b: Entries): boolean {
  if (a.size !== b.size) return false;
  const x = new Map<unknown, unknown>(a.entries());
  const y = new Map<unknown, unknown>(b.entries());
  const unmatched = (from: typeof x, to: typeof x) => [...from].filter(([key, value]) => !to.has(key) || !deepEqual(value, to.get(key)));
  // An object key or member has no lookup by content, so those are matched one by one.
  const rest = unmatched(y, x);
  return unmatched(x, y).every((entry) => {
    const at = rest.findIndex((other) => deepEqual(entry, other));
    if (at >= 0) rest.splice(at, 1);
    return at >= 0;
  });
}

/** Whether a and b are deeply equal: objects by keys, arrays in order, Maps, Sets, Dates and the like by content. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (!deepEqual(hiddenContent(a), hiddenContent(b))) return false;
  if ((util.types.isMap(a) || util.types.isSet(a)) && !sameEntries(a, b as Entries)) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const keys = Object.keys(x);
  if (keys.length !== Object.keys(y).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(y, key) || !deepEqual(x[key], y[key])) return false;
  }
  return true;
}

/** Whether value matches pattern: every field the pattern names equals, others ignored. */
export function matchesPattern(value: unknown, pattern: unknown): boolean {
  if (pattern === null || typeof pattern !== "object" || hiddenContent(pattern) !== undefined) return deepEqual(value, pattern);
  if (Array.isArray(pattern)) {
    if (!Array.isArray(value) || value.length !== pattern.length) return false;
    for (let i = 0; i < pattern.length; i++) if (!matchesPattern(value[i], pattern[i])) return false;
    return true;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const p = pattern as Record<string, unknown>;
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!Object.prototype.hasOwnProperty.call(v, key) || !matchesPattern(v[key], p[key])) return false;
  }
  return true;
}

type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

function assertionName(what: string, name: unknown): string {
  if (typeof name !== "string" || name.length === 0) throw new Error(what + " needs a non-empty name");
  return name;
}

/** Asserts on a value: expect(reply, "reply").toEqual({ ok: true }). */
export function expect<T>(actual: T, name: string): { toEqual(expected: T): void; toMatch(pattern: DeepPartial<T>): void } {
  const assertion = assertionName("expect", name);
  return {
    toEqual(expected: T): void {
      if (deepEqual(actual, expected)) return;
      throw new TestFailure({
        name: assertion,
        message: "expected " + preview(expected) + ", observed " + preview(actual),
        expected: jsonSafe(expected),
        observed: jsonSafe(actual),
      });
    },
    toMatch(pattern: DeepPartial<T>): void {
      if (matchesPattern(actual, pattern)) return;
      throw new TestFailure({
        name: assertion,
        message: "observed " + preview(actual) + " does not match pattern " + preview(pattern),
        pattern: jsonSafe(pattern),
        observed: jsonSafe(actual),
      });
    },
  };
}

/** Asserts that cond holds; name is the failure's identity. */
export function assert(cond: unknown, name: string, message?: string): asserts cond {
  const assertion = assertionName("assert", name);
  if (cond) return;
  throw new TestFailure({ name: assertion, message: message ?? assertion + " does not hold" });
}

/** Fails the step with name; message defaults to the name. */
export function fail(name: string, message?: string): never {
  const assertion = assertionName("fail", name);
  throw new TestFailure({ name: assertion, message: message ?? assertion });
}

/** Marks the step as a known bug: tear skips or stops per --masks, or reports known-bug:{name}. */
export function knownBug(name: string, options: { issue?: string } = {}): never {
  const assertion = assertionName("knownBug", name);
  const issue = options.issue === undefined ? undefined : assertionName("knownBug issue", options.issue);
  throw new TestFailure({
    name: assertion,
    message: "known bug: " + assertion + (issue === undefined ? "" : " (" + issue + ")"),
    knownBug: true,
    ...(issue === undefined ? {} : { issue }),
  });
}

/** One action an action builder returns; routed by its one key (a host, a service or env). */
export type TestAction = Record<string, unknown>;

function cutAction(link: string): EnvAction {
  const at = typeof link === "string" ? link.indexOf(">") : -1;
  if (at <= 0 || at === link.length - 1) throw new Error('env.cut needs a link "from>to", got ' + String(link));
  return { kind: "cut", between: [link.slice(0, at), link.slice(at + 1)] };
}

function advanceAction(ms: number): EnvAction {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) throw new Error("env.advance: ms must be a finite number of ms, 0 or more");
  return { kind: "advance", by: { ms } };
}

function advanceMs(action: EnvAction): number {
  const by = action.by;
  if (typeof by === "object" && by !== null && typeof (by as { ms?: unknown }).ms === "number") return (by as { ms: number }).ms;
  if (typeof action.ms === "number") return action.ms;
  throw new Failed("defect", "env.advance needs a duration");
}

/** The action builders a test's choices use for environment changes. */
export const env = {
  hold(link: string): TestAction {
    return { env: { kind: "hold", link } };
  },
  release(link: string): TestAction {
    return { env: { kind: "release", link } };
  },
  advance(ms: number): TestAction {
    return { env: advanceAction(ms) };
  },
  cut(link: string): TestAction {
    return { env: cutAction(link) };
  },
  restart(host: string): TestAction {
    return { env: { kind: "restart", host } };
  },
  evict(node: string): TestAction {
    return { env: { kind: "evict", node } };
  },
};

/** An action that answers the open service call call with part. */
export function service(name: string, call: string, part: unknown): TestAction {
  if (typeof name !== "string" || name.length === 0) throw new Error("service needs a non-empty service name");
  if (typeof call !== "string" || call.length === 0) throw new Error("service needs a non-empty call id");
  return { [name]: { call, part } };
}

const STATUS_REASONS: Record<number, string> = {
  200: "OK",
  201: "Created",
  204: "No Content",
  400: "Bad Request",
  401: "Unauthorized",
  404: "Not Found",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

function headerLines(headers: Record<string, unknown>): string {
  let out = "";
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === "string") out += name + ": " + value + "\r\n";
    else if (Array.isArray(value)) for (const one of value) if (typeof one === "string") out += name + ": " + one + "\r\n";
  }
  return out;
}

/** A service reply part: a reply.* part, or a plain { status, json | text, headers } response. */
function servicePart(part: unknown): unknown {
  if (typeof part !== "object" || part === null || Array.isArray(part)) {
    throw new Failed("defect", "a service reply is a reply part or a { status, json | text } response");
  }
  const p = part as Record<string, unknown>;
  const kind = p["kind"];
  const known = kind === "respond" || kind === "send" || kind === "end" || kind === "cut";
  const shorthandFields =
    typeof p["status"] === "number" ||
    typeof p["json"] !== "undefined" ||
    typeof p["headers"] === "object" ||
    typeof p["body"] === "string";
  const shorthand = (!known && (typeof p["text"] === "string" || shorthandFields)) || (kind === "respond" && shorthandFields);
  if (!shorthand) {
    if (known) return part;
    throw new Failed("defect", "a service reply part kind is respond, send, end or cut");
  }
  const status = typeof p["status"] === "number" ? p["status"] : 200;
  const own = p["headers"];
  const headers: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(typeof own === "object" && own !== null && !Array.isArray(own) ? own : {})) {
    // Framed below: HTTP clients refuse a second Content-Length, or a Transfer-Encoding beside it.
    if (!["content-length", "transfer-encoding", "connection"].includes(name.toLowerCase())) headers[name] = value;
  }
  let body = "";
  if (typeof p["json"] !== "undefined") {
    body = JSON.stringify(p["json"]);
    if (!Object.keys(headers).some((name) => name.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
  } else if (typeof p["body"] === "string") {
    body = p["body"];
  } else if (typeof p["text"] === "string") {
    body = p["text"];
  }
  headers["content-length"] = String(Buffer.byteLength(body, "utf8"));
  headers["connection"] = "close";
  const reason = STATUS_REASONS[status] ?? "Status";
  return { kind: "respond", text: "HTTP/1.1 " + status + " " + reason + "\r\n" + headerLines(headers) + "\r\n" + body };
}

/** An error with the hook it failed in, whatever kind of value was thrown. */
class Phased extends Error {
  readonly phase: string;
  readonly inner: unknown;

  constructor(inner: unknown, phase: string) {
    super(errorMessage(inner));
    this.name = "Phased";
    this.phase = phase;
    this.inner = inner;
  }
}

/** A request that failed with an error kind. */
class Failed extends Error {
  readonly kind: SystemErrorKind;
  /** The hook that failed, when it isn't the op that reports it. */
  readonly phase: string | undefined;

  constructor(kind: SystemErrorKind, message: string, phase?: string) {
    super(message);
    this.kind = kind;
    this.phase = phase;
  }
}

/** err with phase, when it doesn't name one already. */
function phased(err: unknown, phase: string): unknown {
  if (isTestFailure(err) && err.phase === undefined) {
    const out = new TestFailure(err.failure, phase);
    out.stack = err.stack;
    return out;
  }
  if (err instanceof Failed && err.phase === undefined) return new Failed(err.kind, err.message, phase);
  if (isTestFailure(err) || err instanceof Failed || err instanceof Phased) return err;
  return new Phased(err, phase);
}

/** The failure an unsettled scheduler's outcome names. */
function noQuiet(out: SchedulerSettle): Failed {
  return new Failed(
    "no-quiet",
    out.reason === "io"
      ? "the app didn't go quiet: I/O still open: " + out.pendingIo.join(", ")
      : "the app didn't go quiet (" + out.reason + ")",
  );
}

/** Whether err is the write a frozen state refuses. */
function readOnlyWrite(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  return /read.?only|not extensible/i.test(err.message);
}

// ---------------------------------------------------------------------------------------------
// JSON state

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return true;
  if (Object.getPrototypeOf(proto) !== null) return false;
  const ctor = Object.prototype.hasOwnProperty.call(proto, "constructor")
    ? (proto as { constructor?: unknown }).constructor
    : undefined;
  return typeof ctor === "function" && ctor.name === "Object" && ctor.prototype === proto;
}

function valueKind(value: object): string {
  const proto = Object.getPrototypeOf(value);
  if (proto === null) return "an object with no prototype";
  const name = proto.constructor?.name;
  return typeof name === "string" && name.length > 0 ? name : "a non-JSON object";
}

function pathKey(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? path + "." + key : path + "[" + JSON.stringify(key) + "]";
}

/** A JSON copy of value, or a failure naming the first path that isn't JSON. */
function jsonState(value: unknown, path: string, seen: Set<object>): unknown {
  switch (typeof value) {
    case "boolean":
    case "string":
      return value;
    case "number":
      if (!Number.isFinite(value)) throw new Failed("defect", path + " is " + String(value) + ", not a finite JSON number");
      return value;
    case "bigint":
      throw new Failed("defect", path + " is a bigint; convert it first");
    case "undefined":
      throw new Failed("defect", path + " is undefined");
    case "function":
      throw new Failed("defect", path + " is a function");
    case "symbol":
      throw new Failed("defect", path + " is a symbol");
  }
  if (value === null) return null;
  const object = value as object;
  if (seen.has(object)) throw new Failed("defect", path + " is a cycle");
  if (Array.isArray(value)) {
    seen.add(object);
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) throw new Failed("defect", path + "[" + i + "] is undefined");
      out.push(jsonState(value[i], path + "[" + i + "]", seen));
    }
    seen.delete(object);
    return out;
  }
  if (!isPlainObject(object)) {
    throw new Failed("defect", path + " is a " + valueKind(object));
  }
  seen.add(object);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === undefined) continue;
    out[key] = jsonState(item, pathKey(path, key), seen);
  }
  seen.delete(object);
  return out;
}

/** Validates value as JSON state and returns its JSON copy; a bad value fails the state phase. */
export function validateState(value: unknown, path = "state"): unknown {
  try {
    return jsonState(value, path, new Set());
  } catch (err) {
    throw phased(err, "state");
  }
}

export function freezeState<T>(value: T): T {
  return deepFreeze(value);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// The local trial

/** The fields every host's context starts with; the executor adds its clock. */
export type HostCtxBase = Omit<HostCtx, "clock">;

/** How a local trial runs its hosts: in this process on the builtins runtime, or on dst's. */
export interface LocalExecutor {
  readonly virtual: boolean;
  /** The host's context, with the trial's clock when it runs on one. */
  context(name: string, host: AnyHost, base: HostCtxBase): HostCtx;
  /** Runs invoke as host name until quiet; observe forbids new work. */
  run<A>(name: string, invoke: () => A | Promise<A>, observe: boolean): Promise<A>;
  /** Moves the trial's virtual clock by ms. */
  advance(ms: number): Promise<void>;
  /** Drains non-virtual host work to quiet. */
  quiet(): Promise<void>;
  /** The earliest pending timer, in virtual nanoseconds. */
  nextTimerNs(): bigint | null;
  /** The trial's virtual now, or undefined when no host runs on a clock. */
  nowNs(): bigint | undefined;
  /** The stand-in calls the engine holds open now (dst refreshes them each step). */
  calls?(): readonly OpenCall[];
  /** Releases the trial's runtimes. */
  teardown(): void;
}

interface HostEntry {
  readonly name: string;
  readonly host: AnyHost;
  readonly ctx: HostCtx;
  app: unknown;
  /** Its schedulers, one per decision stream (none when the host runs no scheduler). */
  schedulers: readonly HostScheduler[];
}

/** An act's view of a scheduler that cannot settle: its failure races the act's own work. */
interface StallWatch {
  readonly failure: Promise<never>;
  stop(): void;
}

/** A host's schedulers as a list: one, several, or none. */
function schedulersOf(made: HostScheduler | readonly HostScheduler[] | undefined): readonly HostScheduler[] {
  if (made === undefined) return [];
  return Array.isArray(made) ? made : [made as HostScheduler];
}

/** A scheduler's stream, defaulting to "runtime". */
function streamOf(scheduler: HostScheduler): DecisionStream {
  return scheduler.stream ?? "runtime";
}

/** A scheduler's progress counters without copying its log when it can report them cheaply. */
function schedulerProgress(scheduler: HostScheduler): SchedulerProgress {
  const progress = scheduler.progress?.();
  if (progress !== undefined) return progress;
  const log = scheduler.log();
  return { decisions: log.decisions.length, forced: log.forced ?? 0 };
}

interface Recorded {
  readonly command: Command;
  readonly local: { readonly host: string; readonly action: unknown; readonly sent: Sent } | undefined;
}

/** What one act (or concurrent step) did: its commands, events, state and the host replies. */
export interface ActOutcome {
  readonly commands: readonly Command[];
  readonly events: readonly SystemEvent[];
  readonly state: unknown;
  readonly replies: readonly { readonly sent: Sent; readonly reply: unknown }[];
  /** One reply per action, in action order (null when an action sent nothing). */
  readonly results: readonly unknown[];
}

type Replies = readonly { readonly sent: Sent; readonly reply: unknown }[];

/** One trial's local hosts, world and step loop. Shared by serveTests and dst's openTest. */
export class LocalTrial {
  private readonly test: AnyTest;
  private readonly seed: bigint;
  private readonly bug: string | undefined;
  private readonly entries: HostEntry[] = [];
  private readonly openedEntries: HostEntry[] = [];
  private readonly byName = new Map<string, HostEntry>();
  private readonly executor: LocalExecutor;
  private readonly serviceNames: readonly string[];
  private readonly services: Readonly<Record<string, string>>;
  private readonly node: string;
  private state: unknown;
  private readonly hasState: boolean;
  private step = 0;
  private stepOpen = false;
  /** Whether the request about to start is a later request of the current step (its turn). */
  private continuingStep = false;
  private readOnly: string | null = null;
  /**
   * Where choices and check share one frozen copy of the state, from the validated copy until the
   * state is handed out; null when there's nothing to share.
   */
  private frozenState: { copy: unknown } | null = null;
  private events: SystemEvent[] = [];
  private reportedEvents = 0;
  private calls: readonly OpenCall[] = [];
  private now: bigint;
  private snapshots: Record<string, unknown> = {};
  private schedulerNextTimerNs: bigint | null = null;
  private recording: Recorded[] | null = null;
  private checkLabels: CollectLabel[] = [];
  private inCheck = false;
  private pendingReplies: { sent: Sent; reply: unknown }[] = [];
  private readonly sendCounts = new Map<string, number>();
  /** How many decisions each stream has already reported. */
  private readonly reported = new Map<DecisionStream, { decisions: number; forced: number }>();
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private pendingOpen: Promise<void> | null = null;
  private lateCloseError: unknown;
  private readonly world: AnyCheckWorld;

  constructor(
    test: AnyTest,
    options: {
      readonly seed: bigint;
      readonly bug?: string;
      readonly services?: Readonly<Record<string, string>>;
      readonly dataDir: string;
      readonly sharedDir?: string;
      readonly recordDir?: string;
      readonly nowNs: bigint;
      readonly node?: string;
      readonly executor: LocalExecutor;
    },
  ) {
    this.test = test;
    this.seed = options.seed;
    this.bug = options.bug;
    this.executor = options.executor;
    this.node = options.node ?? "app";
    this.services = { ...(options.services ?? {}) };
    this.serviceNames = [...new Set([...(test.services ?? []), ...Object.keys(this.services)])];
    this.now = options.nowNs;
    this.hasState = test.state !== undefined;
    let state: unknown;
    try {
      state = test.state?.();
    } catch (err) {
      throw this.named(err, "open");
    }
    if (this.hasState) this.replaceState(state);

    const base: HostCtxBase = {
      seed: options.seed,
      ...(options.bug === undefined ? {} : { bug: options.bug }),
      services: this.services,
      dataDir: options.dataDir,
      ...(options.sharedDir === undefined ? {} : { sharedDir: options.sharedDir }),
      ...(options.recordDir === undefined ? {} : { recordDir: options.recordDir }),
    };
    for (const [name, host] of Object.entries(test.hosts)) {
      if ((host as { kind?: unknown }).kind !== "tear-host") {
        throw new Failed("defect", 'test "' + test.id + '": host "' + name + '" is not a local host; a test composes either local hosts or process hosts, not both');
      }
      const ctx = this.executor.context(name, host as AnyHost, base);
      const entry: HostEntry = { name, host: host as AnyHost, ctx, app: undefined, schedulers: [] };
      this.entries.push(entry);
      this.byName.set(name, entry);
    }
    if (this.entries.length === 0) throw new Failed("defect", 'test "' + test.id + '" has no hosts');
    const clocks = new Set(this.entries.map((entry) => (entry.host.clock === "virtual" ? "virtual" : "plain")));
    if (clocks.size > 1) {
      throw new Failed("defect", 'test "' + test.id + '": its local hosts must share one clock mode: clock: "virtual" on every host or on none');
    }

    this.world = this.buildWorld();
  }

  get nodeName(): string {
    return this.node;
  }

  get stateValue(): unknown {
    return this.state;
  }

  get keepsState(): boolean {
    return this.hasState;
  }

  get apps(): Record<string, unknown> {
    return Object.fromEntries(this.entries.map((e) => [e.name, e.app]));
  }

  snapshotValues(): Record<string, unknown> {
    return { ...this.snapshots };
  }

  /** The settle result the engine records: one host's snapshot, or every host's by name. */
  snapshot(): unknown {
    if (this.entries.length === 1) return this.snapshots[this.entries[0]!.name] ?? null;
    return { ...this.snapshots };
  }

  /** Opens every local host, settles, observes and checks at step 0. */
  async open(): Promise<void> {
    this.events = [];
    this.reportedEvents = 0;
    try {
      for (const entry of this.entries) {
        if (this.closed) return;
        let donePending!: () => void;
        this.pendingOpen = new Promise<void>((resolve) => {
          donePending = resolve;
        });
        let openedOk = false;
        try {
          const app = await this.executor.run(entry.name, () => entry.host.open(entry.ctx), false);
          if (this.closed) {
            try {
              await entry.host.close?.(app, entry.ctx);
            } catch (closeErr) {
              if (this.lateCloseError === undefined) this.lateCloseError = closeErr;
            }
            return;
          }
          entry.app = app;
          this.openedEntries.push(entry);
          openedOk = true;
        } finally {
          this.pendingOpen = null;
          donePending();
        }
        if (!openedOk) return;
        const made = await this.executor.run(entry.name, () => entry.host.scheduler?.(entry.app), false);
        if (this.closed) {
          for (const scheduler of schedulersOf(made)) scheduler.teardown();
          return;
        }
        entry.schedulers = schedulersOf(made);
        // A db scheduler orders statements and runs none of the app's tasks, so it may share the
        // builtins runtime; a runtime scheduler runs the app itself and cannot.
        if (entry.ctx.clock !== undefined && entry.schedulers.some((scheduler) => streamOf(scheduler) !== "db")) {
          throw new Failed("defect", 'host "' + entry.name + '": clock: "virtual" and a runtime scheduler are exclusive: use one or the other');
        }
      }
      if (this.closed) return;
      await this.settleHosts();
      if (this.closed) return;
      await this.observeHosts();
      if (this.closed) return;
      await this.checkOn();
    } catch (err) {
      if (this.closed) return;
      await this.close().catch(() => {});
      throw this.named(err, "open");
    }
  }

  /** The choices for the next step, in the observation guard. */
  async choices(calls: readonly OpenCall[], nowNs: bigint): Promise<Choice<unknown>[]> {
    this.setCalls(calls);
    this.bumpNow(nowNs);
    this.beginChoices();
    const read = () => {
      const value = this.test.choices(this.world);
      if (typeof (value as { then?: unknown }).then === "function") throw new Failed("defect", "choices() must be synchronous");
      checkChoices(value);
      return value as Choice<unknown>[];
    };
    try {
      return await this.frozen("choices", () => this.observing(read));
    } catch (err) {
      throw this.named(err, "choices");
    }
  }

  /** Runs one act, or a concurrent step's actions in one tick, then settles, replies and checks. */
  async act(
    actions: readonly unknown[],
    options: { readonly nowNs: bigint; readonly schedule?: Schedule; readonly db?: Schedule; readonly calls?: readonly OpenCall[] },
  ): Promise<ActOutcome> {
    if (actions.length === 0) return { commands: [], events: [], state: this.state, replies: [], results: [] };
    this.bumpNow(options.nowNs);
    if (options.calls !== undefined) this.setCalls(options.calls);
    if (!this.stepOpen) this.beginStep();
    this.stepOpen = false;
    this.beginSchedule(options.schedule, options.db);
    this.resumeSchedulers();
    const recorded: Recorded[] = [];
    this.recording = recorded;
    // A scheduler can see a statement that will never answer while the act still awaits it. Race
    // every pending part of the act against that outcome, so the step fails as no-quiet instead
    // of waiting for the host call timeout.
    const stall = this.stallWatch();
    try {
      try {
        const work: Promise<unknown>[] = [];
        for (const action of actions) {
          const run = (): unknown => {
            const hook = this.test.act;
            if (hook !== undefined) return hook(this.world, action);
            return this.defaultAct(action);
          };
          try {
            work.push(Promise.resolve(run()));
          } catch (err) {
            work.push(Promise.reject(err));
          }
        }
        await this.raceStall(stall, Promise.all(work));
      } catch (err) {
        if (this.closed) return { commands: [], events: [], state: this.state, replies: [], results: [] };
        throw this.named(err, "act", actions.length === 1 ? actionTag(actions[0]) : "round");
      } finally {
        this.recording = null;
      }
      if (this.closed) return { commands: [], events: [], state: this.state, replies: [], results: [] };
      if (this.hasState) this.replaceState(this.state);

      try {
        const performed = await this.raceStall(stall, this.perform(recorded, actions.length > 1));
        if (this.closed) return { commands: [], events: [], state: this.state, replies: [], results: [] };
        // Report what the schedulers already observed before this act's reply is written: a wait
        // the app made belongs to this act, and a stuck one fails it as no-quiet here.
        await this.raceStall(stall, this.flushSchedulers());
        this.pendingReplies.push(...performed.replies);
        const used = new Set<number>();
        const results = actions.map((action, at) => {
          const inner = actionInner(action);
          let index = performed.replies.findIndex(
            (item, i) => !used.has(i) && (item.sent.action === action || item.sent.action === inner),
          );
          if (index < 0 && performed.replies.length === actions.length && !used.has(at)) index = at;
          if (index < 0) return null;
          used.add(index);
          return performed.replies[index]!.reply;
        });
        return { commands: performed.commands, events: this.takeEvents(), state: this.state, replies: performed.replies, results };
      } catch (err) {
        throw this.named(err, "act", actions.length === 1 ? actionTag(actions[0]) : "round");
      }
    } finally {
      this.recording = null;
      stall?.stop();
      // Nothing the app starts after this act's reply may become a decision: the turn's own log
      // is the one the token records.
      this.pauseSchedulers();
    }
  }

  /**
   * Subscribes to every scheduler that can report an outcome it will never settle out of. The
   * first one fails the pending act; what it left behind is the trial's teardown to clear.
   */
  private stallWatch(): StallWatch | null {
    let fail!: (error: Failed) => void;
    const failure = new Promise<never>((_, reject) => {
      fail = reject;
    });
    failure.catch(() => {});
    const stops: Array<() => void> = [];
    const timers = new Set<ReturnType<typeof raw.setTimeout>>();
    let reported = false;
    let stopped = false;
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) {
        const onStall = scheduler.onStall;
        if (onStall === undefined) continue;
        // Each subscription has its own timer: one scheduler clearing its stall must not cancel
        // another scheduler's.
        let pending: ReturnType<typeof raw.setTimeout> | null = null;
        const clearPending = (): void => {
          if (pending === null) return;
          raw.clearTimeout(pending);
          timers.delete(pending);
          pending = null;
        };
        stops.push(
          onStall.call(scheduler, (outcome) => {
            if (reported || stopped) return;
            // A newer outcome replaces the one before it, and a cleared one cancels it: a stall
            // that resolved inside the grace period must not fail a healthy act later.
            clearPending();
            if (outcome === null) return;
            const timer = raw.setTimeout(() => {
              timers.delete(timer);
              pending = null;
              if (reported || stopped) return;
              reported = true;
              this.abortSchedulers();
              fail(new Failed("no-quiet", "the app didn't go quiet: I/O still open: " + outcome.pendingIo.join(", ")));
            }, STALL_GRACE_MS);
            pending = timer;
            timers.add(timer);
          }),
        );
      }
    }
    if (stops.length === 0) return null;
    return {
      failure,
      stop: () => {
        stopped = true;
        for (const timer of timers) raw.clearTimeout(timer);
        timers.clear();
        for (const stop of stops) stop();
      },
    };
  }

  /** Races an act's work against a stall outcome; the abandoned work is left to teardown. */
  private async raceStall<T>(stall: StallWatch | null, work: Promise<T>): Promise<T> {
    if (stall === null) return work;
    work.catch(() => {});
    return Promise.race([work, stall.failure]);
  }

  /** Settles every host and observes its snapshot. */
  async settleAndObserve(nowNs?: bigint, calls?: readonly OpenCall[]): Promise<unknown> {
    if (nowNs !== undefined) this.bumpNow(nowNs);
    if (calls !== undefined) this.setCalls(calls);
    try {
      await this.settleHosts();
    } catch (err) {
      throw this.named(phased(err, "settle"), "settle");
    }
    try {
      await this.observeHosts();
    } catch (err) {
      throw this.named(phased(err, "observe"), "observe");
    }
    return this.snapshot();
  }

  /** Delivers the replies that arrived since the last act; the caller settles first. */
  async reply(calls: readonly OpenCall[], nowNs: bigint): Promise<void> {
    this.setCalls(calls);
    this.bumpNow(nowNs);
    const replies = this.pendingReplies;
    this.pendingReplies = [];
    try {
      await this.runReplies(replies);
    } catch (err) {
      throw this.named(err, "reply");
    }
  }

  /** Runs the test's check at quiet (the caller settles first). */
  async check(calls: readonly OpenCall[], nowNs: bigint): Promise<void> {
    this.setCalls(calls);
    this.bumpNow(nowNs);
    try {
      await this.checkOn();
    } catch (err) {
      throw this.named(err, "check");
    }
  }

  /** Settles the hosts without observing (a timers turn). */
  async settleHostsOnly(nowNs?: bigint, schedule?: Schedule, db?: Schedule): Promise<void> {
    if (nowNs !== undefined) this.bumpNow(nowNs);
    this.beginSchedule(schedule, db);
    await this.settleHosts();
  }

  /** The events emitted since the last report, the schedulers' own included. */
  takeEvents(): SystemEvent[] {
    this.collectSchedulerEvents();
    const out = this.events.slice(this.reportedEvents);
    this.reportedEvents = this.events.length;
    return out;
  }

  /** The decisions stream made since the last report. */
  takeLog(stream: DecisionStream): ScheduleLog {
    const decisions: ScheduleLog["decisions"] = [];
    let forced = 0;
    const labels: Record<string, string> = {};
    let anyLabel = false;
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) {
        if (streamOf(scheduler) !== stream) continue;
        const log = scheduler.log();
        decisions.push(...log.decisions);
        forced += log.forced ?? 0;
        if (log.labels !== undefined) {
          Object.assign(labels, log.labels);
          anyLabel = true;
        }
      }
    }
    const seen = this.reported.get(stream) ?? { decisions: 0, forced: 0 };
    const part: ScheduleLog = {
      decisions: decisions.slice(seen.decisions),
      forced: Math.max(0, forced - seen.forced),
    };
    if (anyLabel) part.labels = labels;
    this.reported.set(stream, { decisions: decisions.length, forced });
    return part;
  }

  /** How many actions a step may draw at once (1 when the test isn't concurrent). */
  allowConcurrency(): number {
    return this.test.concurrency ?? 1;
  }

  /** The earliest pending timer across hosts, in virtual nanoseconds. */
  nextTimerNs(): bigint | null {
    return this.executor.nextTimerNs() ?? this.schedulerNextTimerNs;
  }

  /** The trial's now, from its clock when it has one. */
  nowNs(): bigint {
    return this.executor.nowNs() ?? this.now;
  }

  /** A reply field with the test's state, when it keeps one. */
  stateField(): { state?: unknown } {
    return this.hasState ? { state: this.state } : {};
  }

  /** The labels the last check collected, in first-call order. */
  takeCheckLabels(): readonly CollectLabel[] {
    const labels = this.checkLabels;
    this.checkLabels = [];
    return labels;
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    const run = async (): Promise<void> => {
      // Before any host closes: an app's `pool.end()` waits for a statement still blocked in the
      // server, and only releasing the trial's connections ends it.
      this.abortSchedulers();
      let error: unknown;
      for (const entry of [...this.openedEntries].reverse()) {
        try {
          await this.executor.run(entry.name, () => entry.host.close?.(entry.app, entry.ctx), false);
        } catch (err) {
          if (error === undefined) error = err;
        } finally {
          for (const scheduler of entry.schedulers) scheduler.teardown();
        }
      }
      this.openedEntries.length = 0;
      if (this.pendingOpen !== null) {
        await this.pendingOpen;
      }
      if (error === undefined && this.lateCloseError !== undefined) {
        error = this.lateCloseError;
      }
      this.executor.teardown();
      if (error !== undefined) throw this.named(error, "close");
    };
    this.closePromise = run();
    return this.closePromise;
  }

  // --- internals ---------------------------------------------------------------------------

  private beginStep(): void {
    this.step += 1;
    this.events = [];
    this.reportedEvents = 0;
    this.continuingStep = false;
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) scheduler.beginStep?.();
    }
  }

  /** Lets every scheduler take choice points again for the request that is driving the step. */
  private resumeSchedulers(): void {
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) scheduler.resume?.();
    }
  }

  /** Holds every scheduler's choice points until the next request drives the step. */
  private pauseSchedulers(): void {
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) scheduler.pause?.();
    }
  }

  /** Lets a scheduler release gated statements at once while a read-only hook runs. */
  private beginObserveSchedulers(): void {
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) scheduler.beginObserve?.();
    }
  }

  private endObserveSchedulers(): void {
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) scheduler.endObserve?.();
    }
  }

  /** Ends every scheduler's pending work so a close can't wait on a blocked statement. */
  private abortSchedulers(): void {
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) scheduler.abort?.();
    }
  }

  private beginChoices(): void {
    if (!this.stepOpen) {
      this.beginStep();
      this.stepOpen = true;
    }
  }

  /** Starts every scheduler on its own stream's schedule: runtime schedulers on runtime, db on db. */
  private beginSchedule(runtime: Schedule | undefined, db: Schedule | undefined): void {
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) {
        scheduler.begin(streamOf(scheduler) === "db" ? db : runtime, this.continuingStep);
      }
    }
    // The step's further requests (its turn) continue its schedulers' step state.
    this.continuingStep = true;
    this.reported.clear();
  }

  /** Lets each scheduler report the observations that are due when the act's work finished. */
  private async flushSchedulers(): Promise<void> {
    for (const entry of this.entries) {
      if (this.closed) return;
      for (const scheduler of entry.schedulers) {
        if (this.closed) return;
        await scheduler.flush?.();
        if (this.closed) return;
      }
    }
  }

  /** Appends the events the schedulers emitted, stamped as this host's own. */
  private collectSchedulerEvents(): void {
    for (const entry of this.entries) {
      for (const scheduler of entry.schedulers) {
        for (const event of scheduler.takeEvents?.() ?? []) {
          const stamped: SystemEvent = { node: this.node, name: event.name, tNs: this.nowNs() };
          this.events.push(event.data === undefined ? stamped : { ...stamped, data: event.data });
        }
      }
    }
  }

  private setCalls(calls: readonly OpenCall[]): void {
    this.calls = [...calls];
  }

  private bumpNow(nowNs: bigint): void {
    if (nowNs > this.now) this.now = nowNs;
  }

  private async settleHosts(): Promise<void> {
    if (this.closed) return;
    this.resumeSchedulers();
    try {
      for (const entry of this.entries) {
        if (this.closed) return;
        let nextTimerNs: bigint | null = null;
        for (const scheduler of entry.schedulers) {
          if (this.closed) return;
          const out = await this.executor.run(entry.name, () => scheduler.settle(), false);
          if (this.closed) return;
          if (!out.settled) {
            // The step can't finish: let the app's blocked statements go now, so the close that
            // follows can't wait on them.
            this.abortSchedulers();
            throw noQuiet(out);
          }
          if (out.nextTimerNs !== null && (nextTimerNs === null || out.nextTimerNs < nextTimerNs)) nextTimerNs = out.nextTimerNs;
        }
        if (this.closed) return;
        if (entry.schedulers.length > 0) this.schedulerNextTimerNs = nextTimerNs;
        await this.executor.run(entry.name, () => entry.host.settle?.(entry.app, entry.ctx), false);
        if (this.closed) return;
      }
      if (!this.closed && !this.executor.virtual) await this.executor.quiet();
    } finally {
      this.pauseSchedulers();
    }
  }

  private async observeHosts(): Promise<void> {
    if (this.closed) return;
    const snapshots: Record<string, unknown> = {};
    this.beginObserveSchedulers();
    // An observe hook reads the app's own gated pool, so a statement blocked in the server must
    // fail this step as no-quiet at the gates' deadline, not hang the host call.
    const stall = this.stallWatch();
    try {
      for (const entry of this.entries) {
        if (this.closed) return;
        if (entry.host.observe === undefined) {
          snapshots[entry.name] = null;
          continue;
        }
        const read = () => entry.host.observe!(entry.app, entry.ctx);
        snapshots[entry.name] = wireValue(await this.raceStall(stall, this.executor.run(entry.name, read, true)));
        if (this.closed) return;
      }
      await this.settleObserved();
    } finally {
      stall?.stop();
      this.endObserveSchedulers();
    }
    if (!this.closed) this.snapshots = snapshots;
  }

  /** Runs a read-only hook: settles schedulers, forbids new timers, and freezes the state. */
  private async observing<A>(run: () => A | Promise<A>): Promise<A> {
    try {
      // The guard settles while the hook is not observing yet, so a statement the app started in
      // the gap before this request is caught as leaked work instead of being released unlogged.
      for (const entry of this.entries) {
        if (this.closed) return undefined as A;
        for (const scheduler of entry.schedulers) {
          if (this.closed) return undefined as A;
          const before = schedulerProgress(scheduler);
          const out = await this.executor.run(entry.name, () => scheduler.settle(), false);
          if (this.closed) return undefined as A;
          if (!out.settled) {
            this.abortSchedulers();
            throw noQuiet(out);
          }
          const after = schedulerProgress(scheduler);
          if (after.decisions > before.decisions || after.forced > before.forced) {
            throw new Failed("settle-did-work", "the app did work while it was only being observed");
          }
        }
      }
      if (this.closed) return undefined as A;
      this.beginObserveSchedulers();
      // A hook that reads the app's own gated pool must fail as no-quiet at the gates' deadline,
      // not hang until the host call timeout.
      const stall = this.stallWatch();
      try {
        const before = this.pendingTimersKey();
        let invoke = run;
        if (this.executor.virtual) {
          for (const entry of this.entries) {
            const inner = invoke;
            invoke = () => this.executor.run(entry.name, inner, true);
          }
        } else {
          await this.executor.quiet();
        }
        if (this.closed) return undefined as A;
        const value = await this.raceStall(stall, Promise.resolve(invoke()));
        if (this.closed) return value;
        if (before !== this.pendingTimersKey()) throw new Failed("settle-did-work", "the app scheduled a timer while it was only being observed");
        await this.settleObserved();
        return value;
      } finally {
        stall?.stop();
      }
    } finally {
      this.endObserveSchedulers();
    }
  }

  /**
   * Settles the schedulers after a read-only hook's own work: a statement the hook left running
   * finishes here, or fails the step as no-quiet, so it cannot leak into the next step's log.
   */
  private async settleObserved(): Promise<void> {
    for (const entry of this.entries) {
      if (this.closed) return;
      for (const scheduler of entry.schedulers) {
        if (this.closed) return;
        const out = await this.executor.run(entry.name, () => scheduler.settle(), false);
        if (this.closed) return;
        if (!out.settled) {
          this.abortSchedulers();
          throw noQuiet(out);
        }
      }
    }
  }

  private pendingTimersKey(): string {
    if (!this.executor.virtual) return "";
    return String(this.executor.nextTimerNs());
  }

  /**
   * Makes value's validated copy the state. Only the wire loop keeps act's result and stateField to
   * itself, so only there may choices and check share one frozen copy of it.
   */
  private replaceState(value: unknown): void {
    this.state = validateState(value);
    this.frozenState = this.executor instanceof ServeExecutor ? { copy: undefined } : null;
  }

  /** Freezes the state for a read-only hook; a write through w.state names the hook. */
  private async frozen<A>(hook: string, run: () => A | Promise<A>): Promise<A> {
    const previous = this.state;
    if (this.hasState) {
      const shared = this.frozenState;
      this.state = shared?.copy ?? deepFreeze(jsonState(previous, "state", new Set()));
      if (shared !== null) shared.copy = this.state;
    }
    this.readOnly = hook;
    try {
      return await run();
    } catch (err) {
      if (readOnlyWrite(err)) throw new Failed("defect", hook + " is read-only", hook);
      throw phased(err, hook);
    } finally {
      this.readOnly = null;
      this.state = previous;
    }
  }

  private async checkOn(): Promise<void> {
    this.checkLabels = [];
    if (this.test.check === undefined) return;
    this.inCheck = true;
    try {
      await this.frozen("check", () => this.observing(() => this.test.check!(this.world)));
    } finally {
      this.inCheck = false;
    }
  }

  private async runReplies(replies: Replies): Promise<void> {
    if (this.test.reply === undefined) return;
    for (const { sent, reply } of replies) {
      if (this.closed) return;
      const tag = actionTag(sent.action) ?? sent.host;
      try {
        await this.test.reply(this.world, sent, reply);
      } catch (err) {
        if (this.closed) return;
        throw replyFailure(err, sent, tag);
      }
      if (this.closed) return;
      if (this.hasState) this.replaceState(this.state);
    }
  }

  private defaultAct(action: unknown): void {
    if (typeof action !== "object" || action === null || Array.isArray(action)) {
      throw new Failed("defect", "act: an action is one of { <host>: action }, { <service>: { call, part } } or { env: change }");
    }
    const keys = Object.keys(action);
    if (keys.length !== 1) throw new Failed("defect", "act: an action names exactly one host, service or env");
    const key = keys[0]!;
    const inner = (action as Record<string, unknown>)[key];
    if (this.byName.has(key)) {
      this.world.hosts[key]!.send(inner);
      return;
    }
    if (this.serviceNames.includes(key)) {
      if (typeof inner !== "object" || inner === null || Array.isArray(inner)) {
        throw new Failed("defect", "act: a " + key + " action is { call, part }");
      }
      const { call, part } = inner as { call?: unknown; part?: unknown };
      this.world.services[key]!.reply(String(call), part);
      return;
    }
    if (key === "env") {
      this.applyEnv(inner);
      return;
    }
    throw new Failed("defect", 'act: "' + key + '" is neither a host, a service nor env');
  }

  private applyEnv(value: unknown): void {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Failed("defect", "act: env is an object with a kind");
    const kind = (value as { kind?: unknown }).kind;
    switch (kind) {
      case "hold":
        this.recordEnv({ kind: "hold", ...(typeof (value as { link?: unknown }).link === "string" ? { link: (value as { link: string }).link } : {}) });
        return;
      case "release":
        this.recordEnv({ kind: "release", ...(typeof (value as { link?: unknown }).link === "string" ? { link: (value as { link: string }).link } : {}) });
        return;
      case "advance":
        this.world.env.advance(advanceMs(value as EnvAction));
        return;
      case "cut": {
        const cut = value as { link?: unknown; between?: unknown };
        const between = Array.isArray(cut.between) && cut.between.length === 2 ? cut.between : undefined;
        this.recordEnv(between === undefined ? { kind: "cut", ...(typeof cut.link === "string" ? { link: cut.link } : {}) } : { kind: "cut", between });
        return;
      }
      case "restart":
        this.world.env.restart(String((value as { host?: unknown }).host));
        return;
      case "evict":
        this.world.env.evict(String((value as { node?: unknown }).node));
        return;
      default:
        throw new Failed("defect", "act: unknown env change " + String(kind));
    }
  }

  private recordEnv(action: EnvAction): void {
    if (this.recording === null) throw new Failed("defect", "env is only for act");
    this.recording.push({ command: { env: action }, local: undefined });
  }

  /**
   * Refuses the mixes whose call order it can't keep: a local step can send before tear applies
   * a service reply, but not after it; a concurrent step sends every host first.
   */
  private checkCommandOrder(recorded: readonly Recorded[], concurrent: boolean): void {
    const lastSend = recorded.reduce((last, item, i) => (item.local !== undefined ? i : last), -1);
    if (lastSend < 0) return;
    const firstReply = recorded.findIndex((item) => "serviceReply" in item.command);
    if (concurrent && recorded.some((item) => item.local === undefined)) {
      throw new Failed("defect", "act: a concurrent step can't mix host sends with service replies or environment changes");
    }
    if (firstReply >= 0 && lastSend > firstReply) {
      throw new Failed(
        "defect",
        "act: a local-host step can't send to a host after replying to a service; send first, or split the action in two",
      );
    }
  }

  private async perform(recorded: readonly Recorded[], concurrent: boolean): Promise<{ commands: Command[]; replies: Replies }> {
    this.checkCommandOrder(recorded, concurrent);
    const commands: Command[] = [];
    const replies: { sent: Sent; reply: unknown }[] = [];
    if (this.closed) return { commands, replies };
    const sends = recorded.filter((r) => r.local !== undefined).map((r) => r.local!);
    if (concurrent && sends.length > 0) {
      const groups = new Map<string, { action: unknown; sent: Sent }[]>();
      for (const send of sends) {
        const group = groups.get(send.host);
        if (group === undefined) groups.set(send.host, [{ action: send.action, sent: send.sent }]);
        else group.push({ action: send.action, sent: send.sent });
      }
      // Counted per scheduler, since two hosts may share one.
      const unfinished = new Map<HostScheduler, number>();
      for (const [name, batch] of groups) {
        for (const scheduler of this.byName.get(name)!.schedulers) {
          unfinished.set(scheduler, (unfinished.get(scheduler) ?? 0) + batch.length);
        }
      }
      for (const [scheduler, calls] of unfinished) scheduler.expectCalls?.(calls);
      const ended = (name: string, acts: number) => {
        for (const scheduler of this.byName.get(name)!.schedulers) {
          const calls = unfinished.get(scheduler)! - acts;
          unfinished.set(scheduler, calls);
          scheduler.expectCalls?.(calls);
        }
      };
      await Promise.all(
        [...groups].map(async ([name, batch]) => {
          if (this.closed) return;
          const entry = this.byName.get(name)!;
          if (batch.length > 1 && entry.host.round !== undefined) {
            const values = await this.executor.run(name, () => entry.host.round!(entry.app, batch.map((b) => b.action), entry.ctx), false);
            if (this.closed) return;
            if (!Array.isArray(values) || values.length !== batch.length) {
              throw new Failed("defect", 'host "' + name + '" round() must return one reply for each of its ' + batch.length + " action(s)");
            }
            ended(name, batch.length);
            for (const [i, item] of batch.entries()) replies.push({ sent: item.sent, reply: values[i] });
          } else {
            const done = await this.executor.run(
              name,
              async () => {
                const out: { sent: Sent; reply: unknown }[] = [];
                await Promise.all(
                  batch.map(async (item) => {
                    if (this.closed) return;
                    const reply = await entry.host.act(entry.app, item.action, entry.ctx);
                    if (this.closed) return;
                    ended(name, 1);
                    out.push({ sent: item.sent, reply: wireValue(reply) });
                  }),
                );
                return out;
              },
              false,
            );
            replies.push(...done);
          }
        }),
      );
    }
    for (const item of recorded) {
      if (this.closed) break;
      if (item.local !== undefined) {
        if (concurrent) continue;
        const entry = this.byName.get(item.local.host)!;
        const reply = await this.executor.run(entry.name, () => entry.host.act(entry.app, item.local!.action, entry.ctx), false);
        if (this.closed) break;
        replies.push({ sent: item.local.sent, reply: wireValue(reply) });
      } else if ("serviceReply" in item.command) {
        commands.push(item.command);
      } else if ("env" in item.command) {
        const action = item.command.env;
        if (action.kind === "advance") await this.advance(advanceMs(action));
        else throw new Failed("defect", "env." + action.kind + " needs process hosts");
        commands.push(item.command);
      }
    }
    return { commands, replies };
  }

  private async advance(ms: number): Promise<void> {
    await this.executor.advance(ms);
    this.bumpNow(this.executor.nowNs() ?? this.now);
  }

  private buildWorld(): AnyCheckWorld {
    const trial = this;
    const hosts: Record<string, HostPort> = {};
    for (const name of this.byName.keys()) {
      hosts[name] = Object.freeze({
        send(action: unknown): Sent {
          return trial.recordSend(name, action);
        },
      });
    }
    const services: Record<string, ServicePort> = {};
    for (const name of this.serviceNames) {
      services[name] = Object.freeze({
        reply(callId: string, part: unknown): void {
          trial.recordServiceReply(name, callId, part);
        },
      });
    }
    const world: AnyCheckWorld = {
      get state() {
        // Outside a read-only hook this is the state itself, which may change in place.
        if (trial.readOnly === null) trial.frozenState = null;
        return trial.state;
      },
      set state(value: unknown) {
        if (trial.readOnly !== null) throw new Failed("defect", trial.readOnly + " is read-only");
        trial.frozenState = null;
        trial.state = value;
      },
      get step() {
        return trial.step;
      },
      get seed() {
        return trial.seed;
      },
      get bug() {
        return trial.bug;
      },
      get nowNs() {
        return trial.nowNs();
      },
      get snapshots() {
        return trial.snapshots;
      },
      get apps() {
        return trial.apps;
      },
      get calls() {
        return trial.calls;
      },
      get events() {
        return trial.events;
      },
      hosts,
      services,
      env: {
        hold(link: string) {
          trial.recordEnv({ kind: "hold", link });
        },
        release(link: string) {
          trial.recordEnv({ kind: "release", link });
        },
        advance(ms: number) {
          trial.recordEnv(advanceAction(ms));
        },
        cut(link: string) {
          trial.recordEnv(cutAction(link));
        },
        restart(host: string) {
          trial.recordEnv({ kind: "restart", host });
        },
        evict(node: string) {
          trial.recordEnv({ kind: "evict", node });
        },
      },
      emit(name: string, data?: unknown): void {
        if (typeof name !== "string" || name.length === 0) throw new Failed("defect", "emit needs a non-empty event name");
        const event: SystemEvent = { node: trial.node, name, tNs: trial.nowNs() };
        trial.events.push(data === undefined ? event : { ...event, data });
      },
      collect(tag: string, category?: string): void {
        collectInto(trial.inCheck ? trial.checkLabels : null, tag, category, (message) => {
          throw new Failed("defect", message);
        });
      },
    };
    return world;
  }

  private recordSend(host: string, action: unknown): Sent {
    if (this.recording === null) throw new Failed("defect", "send is only for act");
    if (!this.byName.has(host)) throw new Failed("defect", 'send: no host "' + host + '"');
    const n = (this.sendCounts.get(host) ?? 0) + 1;
    this.sendCounts.set(host, n);
    const sent: Sent = { id: host + "#" + n, step: this.step, host, action };
    this.recording.push({ command: { send: { host, action, id: sent.id } }, local: { host, action, sent } });
    return sent;
  }

  private recordServiceReply(service: string, callId: string, part: unknown): void {
    if (this.recording === null) throw new Failed("defect", "services.reply is only for act");
    if (!this.serviceNames.includes(service)) {
      throw new Failed("defect", 'services.reply: "' + service + '" is not a declared service');
    }
    if (typeof callId !== "string" || callId.length === 0 || callId === "undefined") throw new Failed("defect", "services.reply needs a call id");
    this.recording.push({ command: { serviceReply: { service, call: callId, part: servicePart(part) } }, local: undefined });
  }

  private named(err: unknown, phase: string, tag?: string): unknown {
    if (isTestFailure(err) && err.failure.name === undefined) {
      return new TestFailure({ ...err.failure, name: tag ?? phase }, err.phase);
    }
    return err;
  }
}

// ---------------------------------------------------------------------------------------------
// Small shared helpers

/** What was thrown, as a message with its `cause` chain; never throws, whatever the value. */
function errorMessage(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === "string") return withCauses(err.message, err);
  } catch {
    // Unreadable: thrownMessage says what it can.
  }
  return thrownMessage(err);
}

function failureOf(err: unknown): SystemError {
  try {
    if (err instanceof Phased) return { ...failureOf(err.inner), phase: err.phase };
    if (isTestFailure(err)) {
      const stack = thrownStack(err);
      return {
        kind: "assert",
        message: err.message,
        ...(stack === undefined ? {} : { stack }),
        ...(err.phase === undefined ? {} : { phase: err.phase }),
        failure: err.failure,
      };
    }
    if (err instanceof Failed) {
      return { kind: err.kind, message: err.message, ...(err.phase === undefined ? {} : { phase: err.phase }) };
    }
    const stack = thrownStack(err);
    const base: SystemError = { kind: "defect", message: thrownMessage(err) };
    return stack === undefined ? base : { ...base, stack };
  } catch {
    return { kind: "defect", message: "a thrown value that couldn't be read" };
  }
}

function replyFailure(err: unknown, sent: Sent, tag: string): unknown {
  if (err instanceof Failed && (err.message === "collect is only available in check" || err.message.startsWith("collect: "))) return err;
  const prefix = "reply to " + sent.host + "/" + tag + " (sent in step " + sent.step + "): ";
  if (isTestFailure(err)) {
    return new TestFailure({ ...err.failure, name: err.failure.name ?? tag, message: prefix + err.failure.message });
  }
  if (err instanceof Failed) return new Failed(err.kind, prefix + err.message);
  return new Failed("defect", prefix + errorMessage(err));
}

/** The value a reply records: undefined becomes null, as JSON has no undefined. */
function wireValue(value: unknown): unknown {
  return value === undefined ? null : value;
}

/** A routed action's inner action: { host: x } or { service: x } -> x. */
function actionInner(action: unknown): unknown {
  if (typeof action !== "object" || action === null || Array.isArray(action)) return action;
  const keys = Object.keys(action);
  return keys.length === 1 ? (action as Record<string, unknown>)[keys[0]!] : action;
}

/** An action's tag: its kind, op or type, or its one key ({"llm": …} is llm). */
export function actionTag(action: unknown): string | undefined {
  if (typeof action === "string") return action.length === 0 ? undefined : action;
  if (typeof action !== "object" || action === null || Array.isArray(action)) return undefined;
  const map = action as Record<string, unknown>;
  for (const key of ["kind", "op", "type"]) {
    const value = map[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  const keys = Object.keys(map);
  return keys.length === 1 && keys[0]!.length > 0 ? keys[0] : undefined;
}

const kindOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

/** A choices reply: the test's choices, checked to be plain data. */
function checkChoices(value: unknown): void {
  if (!Array.isArray(value)) {
    throw new Failed("defect", "choices() must return an array of choices (got " + kindOf(value) + ")");
  }
  for (const [i, c] of value.entries()) {
    if (typeof c !== "object" || c === null || Array.isArray(c)) {
      throw new Failed("defect", "choices()[" + i + "] must be { action } or { name, gen }");
    }
    const item = c as { action?: unknown; name?: unknown; gen?: unknown };
    const hasAction = "action" in c;
    const hasGen = "name" in c || "gen" in c;
    if (hasAction === hasGen) throw new Failed("defect", "choices()[" + i + "] needs 'action', or 'name' and 'gen'");
    if (hasGen) {
      if (typeof item.name !== "string" || item.name.length === 0) {
        throw new Failed("defect", "choices()[" + i + "].name must be a non-empty string");
      }
      if (!isGen(item.gen)) throw new Failed("defect", "choices()[" + i + "].gen must be a generator");
    }
  }
}

/** A choice as choices sends it: an exact action, or the generator's description. */
function wireChoice(choice: Choice<unknown>): { weight?: number; action: unknown } | { weight?: number; name: string; gen: unknown } {
  if ("action" in choice) return choice.weight === undefined ? { action: choice.action } : { weight: choice.weight, action: choice.action };
  return { ...(choice.weight === undefined ? {} : { weight: choice.weight }), name: choice.name, gen: choice.gen.desc };
}

/** A test's metadata, as describe lists it. */
export function testInfo(test: AnyTest): TestInfo {
  if (typeof test.id !== "string" || test.id.length === 0) throw new Failed("protocol", "a test needs a non-empty id");
  if (test.maxSteps !== undefined && (!Number.isInteger(test.maxSteps) || test.maxSteps < 1)) {
    throw new Failed("protocol", 'test "' + test.id + '": maxSteps must be a whole number >= 1');
  }
  if (test.concurrency !== undefined && (!Number.isInteger(test.concurrency) || test.concurrency < 2)) {
    throw new Failed("protocol", 'test "' + test.id + '": concurrency must be a whole number >= 2');
  }
  if (test.allowPending !== undefined && typeof test.allowPending !== "boolean") {
    throw new Failed("protocol", 'test "' + test.id + '": allowPending must be a boolean');
  }
  let cover: CoverRequirement[] | undefined;
  if (test.cover !== undefined) {
    cover = coverRequirementsFromRecord(test.cover, (message) => {
      throw new Failed("protocol", 'test "' + test.id + '": ' + message);
    });
  }
  if (test.description !== undefined && typeof test.description !== "string") {
    throw new Failed("protocol", 'test "' + test.id + '": description must be a string');
  }
  if (test.bug !== undefined && (typeof test.bug !== "string" || test.bug.length === 0)) {
    throw new Failed("protocol", 'test "' + test.id + '": bug must be a non-empty string');
  }
  if (test.services !== undefined) {
    if (!Array.isArray(test.services) || test.services.some((s) => typeof s !== "string" || s.length === 0)) {
      throw new Failed("protocol", 'test "' + test.id + '": services must be a list of non-empty names');
    }
    for (const name of test.services) {
      if (RESERVED.has(name)) throw new Failed("protocol", 'test "' + test.id + '": "' + name + '" is reserved for environment actions');
    }
  }
  const hosts = Object.keys(test.hosts ?? {});
  if (hosts.length === 0) throw new Failed("protocol", 'test "' + test.id + '" has no hosts');
  for (const name of hosts) {
    if (RESERVED.has(name)) throw new Failed("protocol", 'test "' + test.id + '": "' + name + '" is reserved for environment actions');
    const host = test.hosts[name];
    if (typeof host !== "object" || host === null || (host as { kind?: unknown }).kind !== "tear-host") {
      throw new Failed("defect", 'test "' + test.id + '": host "' + name + '" is not a local host; a test composes either local hosts or process hosts, not both');
    }
  }
  return {
    id: test.id,
    ...(test.description === undefined ? {} : { description: test.description }),
    ...(test.maxSteps === undefined ? {} : { maxSteps: test.maxSteps }),
    ...(test.bug === undefined ? {} : { bug: test.bug }),
    ...(test.services === undefined ? {} : { services: [...test.services] }),
    hosts,
    ...(test.concurrency === undefined ? {} : { concurrency: test.concurrency }),
    ...(test.allowPending === undefined ? {} : { allowPending: test.allowPending }),
    ...(cover === undefined || cover.length === 0 ? {} : { cover }),
    ...(extraProcesses() === 0 ? {} : { processes: 1 + extraProcesses() }),
  };
}

/** A test's metadata, as describe lists it. */
export interface TestInfo {
  id: string;
  description?: string;
  maxSteps?: number;
  bug?: string;
  services?: string[];
  hosts: string[];
  concurrency?: number;
  allowPending?: boolean;
  /** Coverage requirements in declaration order. */
  cover?: CoverRequirement[];
  /** Processes a run holds: this host process plus any it declares beside itself (an owned server). */
  processes?: number;
}

// ---------------------------------------------------------------------------------------------
// Virtual clocks

interface MultiClock {
  readonly clock: VirtualClock;
  readonly handle: VirtualHostClock;
  nextNs(): bigint | null;
}

/** One virtual clock for a trial's local hosts: moves time for every node in due order. */
function trialVirtualClock(runtime: BuiltinsRuntime, nodes: readonly string[], startNs: bigint): MultiClock {
  const clock = createVirtualClock(startNs);
  const onFire = (dueNs: bigint) => {
    if (dueNs > clock.nowNs()) clock.setNowNs(dueNs);
  };
  const next = (): bigint | null => {
    let due: bigint | null = null;
    for (const node of nodes) {
      const at = runtime.earliestTimerNs(node);
      if (at !== null && (due === null || at < due)) due = at;
    }
    return due;
  };
  // Microtasks already queued run first: they may still set, clear or refresh a timer.
  const settledNext = async (): Promise<bigint | null> => {
    if (next() !== null) await rawMacrotask();
    return next();
  };
  const moveTo = async (target: bigint, maxTimers?: number): Promise<number> => {
    let fired = 0;
    const limit = maxTimers ?? Infinity;
    const firedOn = new Map<string, number>();
    for (;;) {
      const earliest = next();
      if (earliest === null || earliest > target) break;
      const step = nodes.length === 1 ? target : earliest;
      for (const node of nodes) {
        const due = runtime.earliestTimerNs(node);
        if (due === null || due > step) continue;
        const before = firedOn.get(node) ?? 0;
        if (before >= runtime.maxRounds) throw new Error("builtins(): node " + node + " fired " + before + " timers moving to " + target + " and still has more due");
        const budget = limit === Infinity ? undefined : Math.max(0, limit - fired);
        if (budget === 0) throw new Error("clock.runAllTimers: fired " + limit + " timers and still more pending (an interval never runs out; pass maxMs)");
        const count = await runtime.advance(node, step, budget === undefined ? { onFire } : { onFire, maxTimers: budget });
        firedOn.set(node, before + count);
        fired += count;
      }
    }
    if (target > clock.nowNs()) clock.setNowNs(target);
    runtime.syncRealtime();
    return fired;
  };
  const duration = (what: string, ms: number): bigint => {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError(what + ": " + ms + " isn't a duration (a finite number of ms, 0 or more)");
    const whole = Math.trunc(ms);
    if (whole > 18_446_744_073_709) throw new RangeError(what + ": " + ms + "ms exceeds u64 nanosecond clock limit");
    const ns = BigInt(whole) * MS_NS + BigInt(Math.round((ms - whole) * 1e6));
    if (ns > MAX_U64_NS) throw new RangeError(what + ": " + ms + "ms exceeds u64 nanosecond clock limit");
    return ns;
  };
  const handle: VirtualHostClock = {
    nowMs: () => Number(clock.nowNs() / MS_NS),
    nowNs: () => clock.nowNs(),
    async advanceMs(ms: number) {
      const by = duration("clock.advanceMs", ms);
      // Resolve a relative move from the previous move's endpoint, even for
      // two advances started in the same turn.
      await runtime.serialize(nodes[0]!, async () => {
        const target = clock.nowNs() + by;
        if (target > MAX_U64_NS) throw new RangeError("clock.advanceMs: advancing by " + ms + "ms would exceed u64 nanosecond clock limit");
        await moveTo(target);
      });
    },
    async advanceToNextTimer() {
      return runtime.serialize(nodes[0]!, async () => {
        const due = await settledNext();
        if (due === null) return null;
        const from = clock.nowNs();
        await moveTo(due);
        return Number((due > from ? due - from : 0n) / MS_NS);
      });
    },
    async runAllTimers(opts: { maxMs?: number; maxTimers?: number } = {}) {
      const maxTimers = opts.maxTimers ?? 10_000;
      if (!Number.isInteger(maxTimers) || maxTimers < 0) throw new RangeError("clock.runAllTimers: maxTimers " + maxTimers + " isn't a count");
      const maxMs = opts.maxMs === undefined ? null : duration("clock.runAllTimers: maxMs", opts.maxMs);
      return runtime.serialize(nodes[0]!, async () => {
        const limit = maxMs === null ? null : clock.nowNs() + maxMs;
        let fired = 0;
        for (let due = await settledNext(); ; due = next()) {
          if (due === null || (limit !== null && due > limit)) return fired;
          if (fired >= maxTimers) throw new Error("clock.runAllTimers: fired " + maxTimers + " timers and still more pending (an interval never runs out; pass maxMs)");
          fired += await moveTo(due, maxTimers - fired);
        }
      });
    },
    pendingTimers: () => {
      const out: { kind: TimerKind; dueMs: number; refd: boolean }[] = [];
      for (const node of nodes) {
        for (const timer of runtime.pendingTimers(node)) out.push({ kind: timer.kind, dueMs: Number(timer.dueNs / MS_NS), refd: timer.refd });
      }
      out.sort((a, b) => a.dueMs - b.dueMs);
      return out;
    },
  };
  return { clock, handle, nextNs: next };
}

const noop = () => {};

/** Runs invoke on a virtual trial's node until it's done, drained to quiet. */
async function runVirtual<A>(
  runtime: BuiltinsRuntime,
  clock: VirtualClock,
  node: string,
  invoke: () => A | Promise<A>,
  observe = false,
): Promise<A> {
  let ran = observe ? await runtime.observe(node, invoke, clock.nowNs()) : await runtime.run(node, invoke, clock.nowNs());
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: Promise<void> | null = null;
  const ring1 = isRing1Active();
  try {
    let turns = 0;
    while (!ran.done) {
      const pending = ran.result;
      const next = runtime.quiet(node).nextTimerNs;
      const waitingOnlyOnTimer = ring1 && next !== null && runtime.pendingLocalIo(node) === 0 && turns >= 4;
      if (observe) {
        if (next !== null && runtime.pendingLocalIo(node) === 0) {
          pending.catch(noop);
          throw new Failed("no-quiet", "choices/check didn't finish once the app was quiet (it waits on something)");
        }
        if (deadline === null) {
          deadline = new Promise<void>((resolve) => {
            timer = raw.setTimeout(() => {
              timedOut = true;
              resolve();
            }, VIRTUAL_WAIT_MS);
          });
        }
        await Promise.race([pending.then(noop, noop), deadline]);
        if (timedOut) {
          pending.catch(noop);
          throw new Failed("no-quiet", "choices/check didn't finish once the app was quiet (it waits on something)");
        }
        ran = await runtime.observe(node, () => pending, clock.nowNs());
        continue;
      }
      if (waitingOnlyOnTimer || timedOut) {
        pending.catch(noop);
        const ahead = next === null ? "" : ": it waits on a timer " + Number((next - clock.nowNs()) / MS_NS) + " ms ahead";
        throw new Failed(
          "no-quiet",
          "the app went quiet with the request still waiting" + ahead + "; with clock: \"virtual\", time moves only when its env.advance action runs",
        );
      }
      turns++;
      const settled = pending.then(noop, noop);
      if (ring1) {
        if (next !== null && runtime.pendingLocalIo(node) === 0) await Promise.race([settled, rawMacrotask()]);
        else await settled;
      } else {
        if (deadline === null) {
          deadline = new Promise<void>((resolve) => {
            timer = raw.setTimeout(() => {
              timedOut = true;
              resolve();
            }, VIRTUAL_WAIT_MS);
          });
        }
        await Promise.race([settled, deadline]);
      }
      ran = await runtime.run(node, () => pending, clock.nowNs());
    }
    return ran.value;
  } finally {
    if (timer !== undefined) raw.clearTimeout(timer);
  }
}

/** The executor serveTests runs its local hosts on: one builtins runtime when they run on a clock. */
class ServeExecutor implements LocalExecutor {
  readonly virtual: boolean;
  private readonly runtime: BuiltinsRuntime | undefined;
  private readonly clock: MultiClock | undefined;
  private readonly nodes: string[] = [];

  constructor(hosts: HostMap, seed: bigint, startNs: bigint) {
    const names = Object.keys(hosts);
    this.virtual = names.some((name) => (hosts[name] as AnyHost).clock === "virtual");
    if (this.virtual) {
      this.runtime = new BuiltinsRuntime();
      this.nodes.push(...names);
      this.clock = trialVirtualClock(this.runtime, this.nodes, startNs);
      this.runtime.install(seed, this.clock.clock);
    }
  }

  context(name: string, host: AnyHost, base: HostCtxBase): HostCtx {
    if (host.clock === "virtual" && this.clock !== undefined) return { ...base, clock: this.clock.handle };
    return { ...base };
  }

  async run<A>(name: string, invoke: () => A | Promise<A>, observe: boolean): Promise<A> {
    if (this.runtime !== undefined && this.clock !== undefined) return runVirtual(this.runtime, this.clock.clock, name, invoke, observe);
    return await invoke();
  }

  async advance(ms: number): Promise<void> {
    if (this.clock === undefined) throw new Failed("defect", 'env.advance needs a local host with clock: "virtual"');
    await this.clock.handle.advanceMs(ms);
  }

  async quiet(): Promise<void> {
    await rawMacrotask();
  }

  nextTimerNs(): bigint | null {
    return this.clock?.nextNs() ?? null;
  }

  nowNs(): bigint | undefined {
    return this.clock?.clock.nowNs();
  }

  teardown(): void {
    this.runtime?.uninstall();
  }
}

// ---------------------------------------------------------------------------------------------
// The host protocol

/** A single test host over any line source and frame sink (used by serveTests and tests). */
export async function serveTestsOn(
  tests: readonly AnyTest[],
  lines: AsyncIterable<string>,
  rawWrite: (frame: string) => void,
  options?: { readonly preemptClose?: boolean; readonly preemptDelayMs?: number },
): Promise<void> {
  const preemptClose = options?.preemptClose === true;
  const preemptDelayMs = Math.max(0, options?.preemptDelayMs ?? 0);
  let nextStreamId = 1;
  const write = (frame: string): void => {
    for (const chunk of encodeChunkedFrame(frame, nextStreamId++)) rawWrite(chunk);
  };
  let trial: LocalTrial | undefined;
  let activeTrial: LocalTrial | undefined;
  let generation = 0;
  const running = new Set<Promise<void>>();
  const emit = (gen: number, build: () => string): void => {
    if (gen === generation) write(build());
  };

  const reply = (
    id: number,
    t: LocalTrial | undefined,
    outcome: { result: unknown } | SystemError | Record<never, never>,
    extra: {
      events?: readonly SystemEvent[];
      nextTimerNs?: bigint | null;
      commands?: readonly Command[];
      labels?: readonly CollectLabel[];
    } = {},
  ): string => {
    const events = extra.events ?? [];
    const nowNs = t?.nowNs();
    const nextTimerNs = extra.nextTimerNs ?? t?.nextTimerNs() ?? null;
    const fields = {
      ...(nowNs === undefined ? {} : { nowNs }),
      idle: true as const,
      out: [],
      nextTimerNs,
      timers: t === undefined ? {} : { [t.nodeName]: nextTimerNs },
      events,
      done: [],
      decisions: {
        platform: emptyLog(),
        runtime: t?.takeLog("runtime") ?? emptyLog(),
        db: t?.takeLog("db") ?? emptyLog(),
      },
      nodes: [],
      ...(extra.commands === undefined || extra.commands.length === 0 ? {} : { commands: extra.commands }),
      ...(extra.labels === undefined || extra.labels.length === 0 ? {} : { labels: extra.labels }),
    };
    const state = t?.stateField() ?? {};
    const frame: SystemReply =
      "kind" in outcome ? { id, ok: false, error: outcome, ...fields, ...state } : { id, ok: true, ...outcome, ...fields, ...state };
    try {
      return encodeSystemReply(frame);
    } catch (err) {
      const error = { kind: "protocol", message: unencodable(errorMessage(err)) } as const;
      try {
        return encodeSystemReply({ id, ok: false, error, ...fields });
      } catch {
        // A node name, event, service reply or decision label can't be sent either: only the failure goes.
        const { commands: _, ...bare } = fields;
        return encodeSystemReply({
          id,
          ok: false,
          error,
          ...bare,
          nextTimerNs: null,
          timers: {},
          events: [],
          decisions: { platform: emptyLog(), runtime: emptyLog() },
        });
      }
    }
  };

  const openTrial = async (id: number, request: Extract<SystemRequest, { op: "open" }>, gen: number): Promise<void> => {
    if (trial) {
      emit(gen, () => reply(id, trial, { kind: "protocol", message: "the trial is already open" }));
      return;
    }
    if (request.nodes.length !== 1) {
      emit(gen, () => reply(id, undefined, { kind: "unknown-node", message: "a test host holds one node, but open names " + request.nodes.length }));
      return;
    }
    const requested = request.test;
    const test =
      requested === undefined
        ? tests.length === 1
          ? tests[0]
          : undefined
        : tests.find((candidate) => candidate.id === requested);
    if (test === undefined) {
      const names = tests.map((candidate) => candidate.id).join(", ");
      emit(gen, () =>
        reply(id, undefined, {
          kind: "protocol",
          message:
            requested === undefined
              ? "the host serves " + tests.length + " tests: open must name one with 'test'"
              : "no test named '" + requested + "'" + (names.length === 0 ? "" : " (this host serves: " + names + ")"),
        }),
      );
      return;
    }
    try {
      testInfo(test);
    } catch (err) {
      emit(gen, () => reply(id, undefined, failureOf(err)));
      return;
    }
    const node = request.nodes[0]!;
    const executor = new ServeExecutor(test.hosts, request.seed, request.nowNs);
    let t: LocalTrial;
    try {
      t = new LocalTrial(test, {
        seed: request.seed,
        ...(request.bug === null ? {} : { bug: request.bug }),
        services: { ...request.urls },
        dataDir: request.dataDir,
        ...(request.sharedDir === undefined ? {} : { sharedDir: request.sharedDir }),
        ...(request.recordDir === undefined ? {} : { recordDir: request.recordDir }),
        nowNs: request.nowNs,
        node,
        executor,
      });
    } catch (err) {
      executor.teardown();
      emit(gen, () => reply(id, undefined, failureOf(err)));
      return;
    }
    activeTrial = t;
    try {
      await t.open();
    } catch (err) {
      if (gen !== generation) return;
      try {
        await t.close().catch(() => {});
      } finally {
        if (activeTrial === t) activeTrial = undefined;
      }
      emit(gen, () => reply(id, undefined, failureOf(err)));
      return;
    }
    if (gen !== generation) return;
    trial = t;
    emit(gen, () => reply(id, t, {}, { events: t.takeEvents(), labels: t.takeCheckLabels() }));
  };

  type Settled = { id: number; outcome: { result: unknown } | SystemError };

  let roundBatch: { id: number; action: unknown }[] = [];
  /** The round's schedules: they ride only its first act, so the whole batch keeps them. */
  let roundSchedules: { runtime: Schedule | undefined; db: Schedule | undefined; nowNs: bigint } | null = null;
  let expectedRoundCalls = 1;

  let onRoundFatal: ((gen: number, err: unknown) => void) | undefined;

  const launchRound = (
    t: LocalTrial,
    batch: { id: number; action: unknown }[],
    schedule: Schedule | undefined,
    db: Schedule | undefined,
    nowNs: bigint,
    gen: number,
  ): Promise<void> => {
    const run = async (): Promise<void> => {
      let builders: Array<() => string>;
      try {
        const out = await t.act(batch.map((item) => item.action), {
          nowNs,
          ...(schedule === undefined ? {} : { schedule }),
          ...(db === undefined ? {} : { db }),
        });
        builders = batch.map((item, i) => () => reply(item.id, t, { result: out.results[i] ?? null }, { events: i === 0 ? out.events : [] }));
      } catch (err) {
        const error = failureOf(err);
        builders = batch.map((item, i) => () => reply(item.id, t, error, { events: i === 0 ? t.takeEvents() : [] }));
      }
      for (const build of builders) emit(gen, build);
    };
    return run();
  };

  const closeTrial = async (t: LocalTrial): Promise<SystemError | null> => {
    try {
      await t.close();
      return null;
    } catch (err) {
      return failureOf(err);
    }
  };

  const handle = async (id: number, request: SystemRequest, gen: number): Promise<"stop" | void> => {
    if (request.op === "describe") {
      let build: () => string;
      try {
        const list = tests.map((test) => testInfo(test));
        build = () => reply(id, undefined, { result: { tests: list } });
      } catch (err) {
        build = () => reply(id, undefined, failureOf(err));
      }
      emit(gen, build);
      return;
    }
    if (request.op === "open") {
      await openTrial(id, request, gen);
      return;
    }
    if (!trial) {
      emit(gen, () => reply(id, undefined, { kind: "not-open", message: request.op + " outside a trial: a trial starts with open" }));
      return "stop";
    }
    const t = trial;
    if ("node" in request && request.node !== t.nodeName) {
      emit(gen, () => reply(id, t, { kind: "unknown-node", message: "no node '" + request.node + "' on this host (it holds '" + t.nodeName + "')" }));
      return;
    }
    if (request.op !== "act" && roundBatch.length > 0) {
      const got = roundBatch.length;
      roundBatch = [];
      roundSchedules = null;
      const error: SystemError = { kind: "protocol", message: "a round of " + expectedRoundCalls + " acts got only " + got + " before " + request.op };
      if (request.op === "close") {
        trial = undefined;
        try {
          await Promise.allSettled(running);
          if (gen !== generation) return;
          await closeTrial(t);
        } finally {
          if (activeTrial === t) activeTrial = undefined;
        }
        emit(gen, () => reply(id, undefined, error));
        return;
      }
      emit(gen, () => reply(id, t, error));
      return;
    }
    if (roundBatch.length === 0) await Promise.allSettled(running);
    if (gen !== generation) return;
    switch (request.op) {
      case "act": {
        const calls = request.schedules.runtime?.calls ?? 1;
        const concurrency = t.allowConcurrency();
        if (calls > 1 && concurrency < 2) {
          emit(gen, () => reply(id, t, { kind: "protocol", message: "host doesn't support concurrent rounds" }));
          return;
        }
        if (calls > 1 && calls > concurrency) {
          emit(gen, () => reply(id, t, { kind: "protocol", message: "a round of " + calls + " acts exceeds the test's concurrency: " + concurrency }));
          return;
        }
        if (calls <= 1 && roundBatch.length === 0) {
          let build: () => string;
          try {
            const out = await t.act([request.action], {
              nowNs: request.nowNs,
              ...(request.schedules.runtime === undefined ? {} : { schedule: request.schedules.runtime }),
              ...(request.schedules.db === undefined ? {} : { db: request.schedules.db }),
            });
            build = () => reply(id, t, { result: out.results[0] ?? null }, { events: out.events, commands: out.commands });
          } catch (err) {
            build = () => reply(id, t, failureOf(err), { events: t.takeEvents() });
          }
          emit(gen, build);
          return;
        }
        if (roundBatch.length === 0) {
          expectedRoundCalls = calls;
          roundSchedules = { runtime: request.schedules.runtime, db: request.schedules.db, nowNs: request.nowNs };
        }
        roundBatch.push({ id, action: request.action });
        if (roundBatch.length < expectedRoundCalls) return;
        const batch = roundBatch.splice(0);
        const schedules = roundSchedules!;
        roundSchedules = null;
        const pending = launchRound(t, batch, schedules.runtime, schedules.db, schedules.nowNs, gen);
        running.add(pending);
        void pending.catch((err) => onRoundFatal?.(gen, err)).finally(() => running.delete(pending));
        return;
      }
      case "turn": {
        if ("deliver" in request) {
          emit(gen, () => reply(id, t, { kind: "protocol", message: "a test host takes no messages" }));
          return;
        }
        let build: () => string;
        try {
          await t.settleHostsOnly(request.nowNs, request.schedules.runtime, request.schedules.db);
          build = () => reply(id, t, {}, { nextTimerNs: t.nextTimerNs(), events: t.takeEvents() });
        } catch (err) {
          build = () => reply(id, t, failureOf(err), { events: t.takeEvents() });
        }
        emit(gen, build);
        return;
      }
      case "settle": {
        let build: () => string;
        try {
          const observed = await t.settleAndObserve(request.nowNs);
          build = () => reply(id, t, { result: wireValue(observed) }, { events: t.takeEvents() });
        } catch (err) {
          build = () => reply(id, t, failureOf(err), { events: t.takeEvents() });
        }
        emit(gen, build);
        return;
      }
      case "choices": {
        let build: () => string;
        try {
          const choices = await t.choices(request.calls, request.nowNs);
          build = () => reply(id, t, { result: { choices: choices.map((c) => wireChoice(c)) } }, { events: t.takeEvents() });
        } catch (err) {
          build = () => reply(id, t, failureOf(err), { events: t.takeEvents() });
        }
        emit(gen, build);
        return;
      }
      case "reply": {
        let build: () => string;
        try {
          await t.reply(request.calls, request.nowNs);
          build = () => reply(id, t, {}, { events: t.takeEvents() });
        } catch (err) {
          build = () => reply(id, t, failureOf(err), { events: t.takeEvents() });
        }
        emit(gen, build);
        return;
      }
      case "check": {
        let build: () => string;
        try {
          await t.check(request.calls, request.nowNs);
          build = () => reply(id, t, {}, { events: t.takeEvents(), labels: t.takeCheckLabels() });
        } catch (err) {
          build = () => reply(id, t, failureOf(err), { events: t.takeEvents() });
        }
        emit(gen, build);
        return;
      }
      case "evict":
        emit(gen, () => reply(id, t, { kind: "protocol", message: "a test host's nodes aren't evicted" }));
        return;
      case "close": {
        trial = undefined;
        let error: SystemError | null;
        try {
          error = await closeTrial(t);
        } finally {
          if (activeTrial === t) activeTrial = undefined;
        }
        emit(gen, () => reply(id, undefined, error ?? {}, { events: t.takeEvents() }));
        return;
      }
    }
  };

  const reassembler = new FrameReassembler();
  if (!preemptClose) {
    for await (const line of lines) {
      if (line.trim() === "") continue;
      const assembled = reassembler.pushLine(line);
      if (assembled === null) continue;
      let decoded: { id: number; request: SystemRequest };
      try {
        decoded = decodeSystemRequest(assembled);
      } catch (err) {
        if (err instanceof ProtocolError && err.id !== undefined) {
          write(reply(err.id, trial, { kind: "protocol", message: err.message }));
          if (!trial) return;
          continue;
        }
        throw err;
      }
      if ((await handle(decoded.id, decoded.request, generation)) === "stop") return;
    }

    await Promise.allSettled(running);
    await (trial ?? activeTrial)?.close().catch(() => {});
    reassembler.finish();
    return;
  }

  let inFlight: Promise<void> = Promise.resolve();
  let inFlightCount = 0;
  let stopped = false;
  let preempted = false;
  let hasFatalError = false;
  let fatalError: unknown;
  const ABORT = Symbol("abort");
  type NextLine = IteratorResult<string> | typeof ABORT;
  let wakeRead: (() => void) | null = null;
  const abortRead = (): void => {
    const wake = wakeRead;
    wakeRead = null;
    wake?.();
  };
  const recordFatal = (gen: number, err: unknown): void => {
    if (gen === generation && !hasFatalError) {
      hasFatalError = true;
      fatalError = err;
      abortRead();
    }
  };
  onRoundFatal = recordFatal;
  const enqueue = (gen: number, task: () => Promise<void> | void): void => {
    inFlightCount += 1;
    const run = async (): Promise<void> => {
      try {
        if (gen !== generation || stopped || hasFatalError) return;
        await task();
      } catch (err) {
        recordFatal(gen, err);
      } finally {
        inFlightCount -= 1;
      }
    };
    inFlight = inFlight.then(run);
  };
  const iter = lines[Symbol.asyncIterator]();
  const nextLine = (): Promise<NextLine> => {
    if (stopped || hasFatalError) return Promise.resolve(ABORT);
    return new Promise<NextLine>((resolve, reject) => {
      let settled = false;
      const done = (value: NextLine) => {
        if (settled) return;
        settled = true;
        wakeRead = null;
        resolve(value);
      };
      wakeRead = () => done(ABORT);
      iter.next().then(
        (res) => done(res),
        (err) => {
          if (settled) return;
          settled = true;
          wakeRead = null;
          reject(err);
        },
      );
    });
  };
  try {
    for (;;) {
      const next = await nextLine();
      if (next === ABORT || next.done) break;
      const line = next.value;
      if (line.trim() === "") continue;
      let assembled: string | null;
      let decoded: { id: number; request: SystemRequest };
      try {
        assembled = reassembler.pushLine(line);
        if (assembled === null) continue;
        decoded = decodeSystemRequest(assembled);
      } catch (err) {
        if (err instanceof ProtocolError && err.id !== undefined) {
          const errId = err.id;
          const errMessage = err.message;
          const gen = generation;
          enqueue(gen, () => {
            emit(gen, () => reply(errId, trial, { kind: "protocol", message: errMessage }));
            if (!trial) {
              stopped = true;
              abortRead();
            }
          });
          continue;
        }
        if (inFlightCount > 0 || running.size > 0) {
          const gen = generation;
          enqueue(gen, () => {
            throw err;
          });
          break;
        }
        throw err;
      }
      if (decoded.request.op === "close" && (inFlightCount > 0 || running.size > 0)) {
        if (preemptDelayMs > 0) {
          let timer: ReturnType<typeof raw.setTimeout> | undefined;
          try {
            const waitIdle = async (): Promise<void> => {
              while (inFlightCount > 0 || running.size > 0) {
                if (inFlightCount > 0) await inFlight;
                if (running.size > 0) await Promise.allSettled([...running]);
                if (hasFatalError || stopped) return;
              }
            };
            const delay = new Promise<void>((resolve) => {
              timer = raw.setTimeout(resolve, preemptDelayMs);
            });
            await Promise.race([waitIdle(), delay]);
          } finally {
            if (timer !== undefined) raw.clearTimeout(timer);
          }
          if (hasFatalError || stopped) break;
        }
        if (inFlightCount > 0 || running.size > 0) {
          generation += 1;
          roundBatch = [];
          roundSchedules = null;
          const t = trial ?? activeTrial;
          trial = undefined;
          activeTrial = undefined;
          preempted = true;
          if (t === undefined) {
            write(reply(decoded.id, undefined, { kind: "not-open", message: "close outside a trial: a trial starts with open" }));
          } else {
            const error = await closeTrial(t);
            write(reply(decoded.id, undefined, error ?? {}, { events: t.takeEvents() }));
          }
          return;
        }
      }
      const gen = generation;
      enqueue(gen, async () => {
        if ((await handle(decoded.id, decoded.request, gen)) === "stop") {
          stopped = true;
          abortRead();
        }
      });
    }
  } finally {
    wakeRead = null;
    void iter.return?.().catch(() => {});
  }

  if (preempted) return;
  await inFlight;
  await Promise.allSettled(running);
  const remaining = trial ?? activeTrial;
  trial = undefined;
  activeTrial = undefined;
  await remaining?.close().catch(() => {});
  if (hasFatalError) throw fatalError;
  if (!stopped) reassembler.finish();
}

/**
 * Serves the tests over the channel tear gave this process:
 *
 * - started by tear, TEAR_CHANNEL_FDS names two descriptors (3,4);
 * - started elsewhere with TEAR_SOCKET set, the host dials tear's socket and says hello as
 *   host TEAR_HOST (default main);
 * - with neither, stdin and stdout, for driving a host by hand.
 */
export async function serveTests(tests: readonly AnyTest[]): Promise<void> {
  await serveChannel((lines, write, opts) => serveTestsOn(tests, lines, write, opts));
}
