/**
 * `cloudflare()` (plan §14.5): a Worker and its Durable Objects emulated in Bun, from
 * its wrangler config, with KV, D1, Queues and hibernating WebSockets.
 *
 * - **Nodes.** The Worker is the static node `worker`. A Durable Object is the dynamic node
 *   `do:<Class>/<name>`, created the first time a namespace's `get(id)` makes its stub (reported
 *   in the reply's `nodes`; a restarted host finds its objects again from their files), and
 *   instantiated lazily, when its first event is delivered.
 * - **Traffic.** `stub.fetch()` and outbound `fetch` are messages through tear's switch; a request
 *   to an address outside `open.urls` fails the request as `unhooked-traffic`. A stub `fetch`
 *   with `Upgrade: websocket` is a `ws-open`, and a Worker returning the stub's `101` proxies the
 *   socket's frames between its caller and the object.
 * - **The input gate.** Requests, alarms and WebSocket frames queue at each object's gate and are
 *   delivered only while it's open (`state.ts`). When the gate is open and two or more queued
 *   items could go next (events, and binding I/O completing), the object's platform stream picks
 *   one: a `platform:<node>` choice point, recorded and replayed like any other. Whether a request
 *   or the object's due alarm *arrives* first is the switch's choice (`timers@<node>` against the
 *   message); the platform only orders what already waits at the gate. Responses to the object's
 *   own outbound requests are never gated.
 * - **Storage operations** complete on a later settle round. While nothing waits at the gate, the
 *   operations already issued complete together without a round of their own (`coalesce`), so a
 *   chain of `await get(); await put()` costs no extra rounds; with an event waiting they
 *   complete one per round, so the gate's openings stay exact.
 * - **The output gate.** A message an object sends while one of its storage writes is unconfirmed
 *   is held until the write completes, and dropped if the object is reset first. A built-in check
 *   fails the request (`defect`, `output-gate violation`) if a message ever left ahead of a
 *   write that was then lost.
 * - **Alarms** live in the object's SQLite file, so they survive eviction and restarts; the
 *   earliest pending one is the node's platform timer (`nextTimerNs`), and a `timers` turn at its
 *   time queues it at the gate. A throwing `alarm()` is retried with workerd's backoff.
 * - **Eviction** drops the object's instance, its built Effect context and its fibers and sleeps
 *   (`runtime.purge`), with no `Scope` finalizer run; its file, alarm and hibernated WebSockets
 *   stay. `ctx.abort()` does the same and also closes its WebSockets. `observe` reads files
 *   read-only and never wakes anything.
 * - **Isolates.** The Worker and each Durable Object class run in an isolate of their own: one
 *   copy of the Worker's module per isolate per trial, so module globals are shared by every
 *   object of a class (as in workerd) and reset by `resetIsolate`, never by eviction.
 * - **`ctx.waitUntil`.** Work passed to it runs to completion after the Worker responded. Other
 *   work still running once every invocation of the Worker is done (an unawaited fetch, a forked
 *   fiber, a timer) may be cut: a `platform:worker` choice point, `keep` by default.
 * - **Effect.** Under the `effect()` runtime, a class wired in `durableObjects` runs as Effect:
 *   the app's layer, built from `state` and `env` as in production, composed with tear's
 *   `runtime` and `httpClient` layers, and its handlers run on the node's scheduler. Other classes
 *   are instantiated from the Worker's module and called as is.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { currentTimeHandler } from "@tear/host";
import { builtins, packageStorage } from "@tear/host/builtins";
import { EffectRuntimeAdapter, SplitMix64, StepScheduler, deriveSubseed, tearHttpClientLayer } from "@tear/host/effect";
import {
  type ActOutcome,
  type Message,
  type NodeInfo,
  type PlatformAdapter,
  type Ran,
  type RuntimeAdapter,
  type Schedule,
  type ScheduleLog,
  SystemFailure,
  type SystemEvent,
  type SystemOpenRequest,
  type TearHttpClientLayer,
  type TearRuntimeLayer,
  type VirtualClock,
  type WireMessage,
  emptyLog,
  forgetAppModules,
  loadedModules,
  raw,
  rawMacrotask,
  serveSystem,
  webHeaders,
} from "@tear/host/system";
import { deserializeStructured, serializeStructured } from "./codec.ts";
import { D1Store } from "./d1.ts";
import { type BindingContext, KvStore } from "./kv.ts";
import { partialBinding } from "./partial.ts";
import { type Envelope, makeBatch, producer } from "./queues.ts";
import { encodeStructured } from "./codec.ts";
import { ShmSlots } from "./shm.ts";
import type { SqlEnv } from "./sql.ts";
import {
  type Committing,
  type DurableObjectId,
  type DurableObjectNamespace,
  type DurableObjectState,
  type DurableObjectStub,
  GatedStorage,
  type HibernatableWebSocket,
  type InputGate,
  type LetOut,
  type Op,
  type Turn,
  type WriteLog,
  endTurn,
  gateOpen,
  inCallback,
  makeState,
  newTurn,
  takeOp,
} from "./state.ts";
import { DoStore, StorageFile, storageDir, storagePath } from "./storage.ts";
import { TearWebSocket, WebSocketRequestResponsePair, frameData, installPlatformGlobals, uninstallPlatformGlobals, webSocketOf } from "./websocket.ts";
import { Wire, bytesOf, errorMessage } from "./wire.ts";
import { type WranglerConfig, compatible, duplicateBindingName, loadWrangler } from "./wrangler.ts";

/** tear's layers for one Durable Object node. */
export interface CloudflareEffectLayers {
  /** `tear.runtime`: the node's scheduler, clock, randomness and tracer. Provide with `Layer.provideMerge`. */
  readonly runtime: TearRuntimeLayer;
  /** `tear.httpClient`: an `HttpClient` whose requests are switch messages from this node. */
  readonly httpClient: TearHttpClientLayer;
  readonly node: string;
  readonly dataDir: string;
  /** The directory every host of the system trial shares (see `CloudflareContext.sharedDir`). */
  readonly sharedDir: string;
  /** Where the host may write a recording of the trial (see `CloudflareContext.recordDir`). */
  readonly recordDir?: string;
  readonly urls: Readonly<Record<string, string>>;
}

/**
 * A Durable Object class run as Effect: the app's layer built from the object's `state` and `env`
 * (as its production class builds it) with tear's layers, and the effects its handlers run.
 */
export interface EffectDurableObject<ROut = any, E = unknown, Env = any> {
  readonly layer: (tear: CloudflareEffectLayers, state: DurableObjectState, env: Env) => Layer.Layer<ROut, E, never>;
  readonly fetch: (request: Request) => Effect.Effect<Response, unknown, ROut>;
  readonly alarm?: (info: AlarmInfo) => Effect.Effect<void, unknown, ROut>;
  readonly webSocketMessage?: (ws: HibernatableWebSocket, message: string | ArrayBuffer) => Effect.Effect<void, unknown, ROut>;
  readonly webSocketClose?: (ws: HibernatableWebSocket, code: number, reason: string, wasClean: boolean) => Effect.Effect<void, unknown, ROut>;
  readonly webSocketError?: (ws: HibernatableWebSocket, error: unknown) => Effect.Effect<void, unknown, ROut>;
}

/** What `alarm()` gets: whether this run retries one that threw, and how many did. */
export interface AlarmInfo {
  readonly retryCount: number;
  readonly isRetry: boolean;
}

/** What `observe` gets: storage files, read-only, and the clock. */
export interface CloudflareObserver {
  /** The node's SQLite file, read-only: reading it never instantiates or wakes the object. */
  storageFile(node: string): StorageFile;
  /** A KV namespace's live keys and text values. */
  kv(binding: string): Record<string, string>;
  /** Rows of a query on a D1 database. */
  d1<Row = Record<string, unknown>>(binding: string, sql: string, ...params: (string | number | null)[]): Row[];
  nowNs(): bigint;
  nowMs(): number;
  /** Whether the object currently has no instance (never woken, or evicted). */
  asleep(node: string): boolean;
}

export interface CloudflareContext {
  readonly seed: bigint;
  readonly urls: Readonly<Record<string, string>>;
  readonly dataDir: string;
  /**
   * The directory every host of the system trial shares (`<trial>/shared`): empty when the trial
   * starts, kept across `env.restart`. Opened without one (outside a system), it's `dataDir`.
   */
  readonly sharedDir: string;
  /**
   * Where the host may write a recording of the trial (`tear test --record <DIR>`: `<DIR>/<host>`),
   * kept across `env.restart`; `undefined` when tear isn't recording.
   */
  readonly recordDir?: string;
  readonly bug: string | null;
}

/** An `act` on the Worker: one request through its `fetch`; the result is `{ status, body }`. */
export interface WorkerRequestAction {
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

/**
 * An `act` on the Worker: a request through its `fetch`; the redelivery of a queue's last
 * acknowledged batch (at-least-once delivery; the result is `{ redelivered: n }`); or an isolate
 * reset (`"worker"` or a Durable Object class).
 */
export type WorkerAction =
  | WorkerRequestAction
  | { readonly kind: "redeliver"; readonly queue: string }
  | { readonly kind: "reset-isolate"; readonly isolate: string }
  | { readonly kind: "scheduled"; readonly cron?: string; readonly scheduledTime?: number };

export interface CloudflareOptions {
  /** `wrangler.toml`, `wrangler.jsonc` or `wrangler.json`: `main` (relative to the file), bindings and `vars`; a string path resolves from the working directory. */
  readonly wrangler?: string | URL;
  /** The Worker's module, instead of (or overriding) `wrangler`'s `main`. A string path resolves from the working directory; must be non-empty. */
  readonly main?: string | URL;
  /** Durable Object bindings added to `wrangler`'s; names must be unique across the merged bindings. */
  readonly bindings?: readonly { readonly name: string; readonly className: string }[];
  /** The runtime adapter (default `builtins()`). */
  readonly runtime?: RuntimeAdapter;
  /** Classes run as Effect, by class name (needs the `effect()` runtime). */
  readonly durableObjects?: Readonly<Record<string, EffectDurableObject>>;
  /** More `env` entries (fake services' URLs, …), for the Worker and every object. */
  readonly env?: (ctx: CloudflareContext) => Record<string, unknown>;
  /** A node's snapshot; default: an object's key-value pairs and alarm, `{}` for the Worker. */
  readonly observe?: (node: string, cf: CloudflareObserver) => unknown;
  /** The Worker's node name (default `worker`). */
  readonly worker?: string;
  /** Settle rounds before a turn fails as `no-quiet` (default 1000). */
  readonly maxRounds?: number;
  /**
   * Complete an object's issued storage operations together while nothing waits at its gate
   * (default true). Off: one settle round per operation, always.
   */
  readonly coalesce?: boolean;
  /**
   * Hold an object's messages until its storage writes are confirmed (default true). Off only to
   * show the built-in output-gate check failing.
   */
  readonly outputGate?: boolean;
  /**
   * fsync every storage write (SQLite `synchronous = full`). Off by default: a write still
   * survives a host restart, and an fsync per write would cost more than the rest of a step.
   */
  readonly fsync?: boolean;
}

type GateEvent =
  | { readonly id: number; readonly kind: "request"; readonly msg: Extract<WireMessage, { kind: "request" | "ws-open" }>; readonly label: string }
  | { readonly id: number; readonly kind: "alarm"; readonly label: string; readonly alarmNs: bigint }
  | ({ readonly id: number; readonly label: string } & SocketInput);

/** What a frame, close or reset on a socket is to its owner. */
type SocketInput =
  | { readonly kind: "ws-message"; readonly conn: string; readonly data: string | ArrayBuffer }
  | { readonly kind: "ws-close"; readonly conn: string; readonly code: number; readonly reason: string; readonly wasClean: boolean };

/** Binding I/O waiting to complete: it never closes the gate. */
interface IoItem {
  readonly id: number;
  readonly label: string;
  readonly run: () => void;
}

interface PlainObject {
  fetch?: (r: Request) => unknown;
  alarm?: (info: AlarmInfo) => unknown;
  webSocketMessage?: (ws: HibernatableWebSocket, msg: string | ArrayBuffer) => unknown;
  webSocketClose?: (ws: HibernatableWebSocket, code: number, reason: string, wasClean: boolean) => unknown;
  webSocketError?: (ws: HibernatableWebSocket, error: unknown) => unknown;
  [method: string]: unknown;
}

type DoInstance =
  | { readonly kind: "plain"; readonly object: PlainObject }
  | { readonly kind: "effect"; readonly wiring: EffectDurableObject; readonly context: Context.Context<unknown>; readonly scope: Scope.Closeable };

interface SocketState {
  readonly conn: string;
  readonly peer: string;
  readonly tags: readonly string[];
  readonly url: string | null;
  readonly protocol: string | null;
  /** Accepted with `ws.accept()`: the object's instance (or the Worker) holds it, it never hibernates or persists. */
  readonly live?: boolean;
  /** The object closed it and waits for the peer's close (then `webSocketClose` runs). */
  closing?: boolean;
  /**
   * The peer closed a live one first and its `close` listeners are running: the platform answers with
   * this close (unless a listener closed it itself) once they're done, then the socket goes.
   */
  answering?: { readonly code: number; readonly reason: string };
  /**
   * The peer closed it first and the answer is the app's: a live one with `halfOpen`, and every
   * hibernatable one. It's open until the app closes it.
   */
  unanswered?: boolean;
  /** An unanswered hibernatable one's `webSocketClose` had its first turn: `getWebSockets()` no longer gives it. */
  unlisted?: boolean;
}

/** Who holds WebSockets: a Durable Object, or the Worker (live ones only). */
interface SocketOwner {
  readonly name: string;
  /** Its WebSockets, by connection. An object's hibernatable ones outlive the instance. */
  readonly sockets: Map<string, SocketState>;
  /** The socket objects the running code holds, by connection. */
  wrappers: Map<string, TearWebSocket>;
}

interface DoNode extends SocketOwner {
  readonly className: string;
  readonly objectName: string;
  readonly id: DurableObjectId;
  readonly store: DoStore;
  readonly gate: InputGate;
  ops: Op[];
  io: IoItem[];
  tx: { owner: Committing | null; waiters: Array<() => void>; alarmChanged: boolean };
  turn: Turn;
  readonly writes: WriteLog;
  /** Write ids dropped unconfirmed by a reset (for the output-gate check). */
  readonly lost: Array<readonly [number, number]>;
  /**
   * Messages the output gate holds: each waits for write `w`, and if `untilQuiet`, for the object's
   * code to wait. `turns`: how many turns ended since it was sent. `behind`: a reply sent while a
   * callback ran, which it waits for. `txn`: the `transaction()` it was sent in, whose commit it
   * waits for too.
   */
  held: { readonly m: Message; readonly w: number; readonly reply: boolean; readonly failed: boolean; readonly untilQuiet: boolean; readonly rpc: boolean; readonly behind: boolean; readonly txn: Committing | null; turns: number }[];
  /** Connections of RPC calls the object hasn't answered. */
  readonly calls: Set<string>;
  kick: () => void;
  unqueueAlarm: () => void;
  stored: () => void;
  letOut: (what: LetOut) => void;
  alarmQueued: () => boolean;
  hasAlarm: () => boolean;
  kickScheduled: boolean;
  /** Timers that fired together: the first has run, and the others wait for the code after it. */
  timers: (() => void)[];
  /** Goes on with them, if they wait for local work. */
  nextTimer: (() => void) | null;
  generation: number;
  /** `ctx.abort` reset the object during a run: its fibers are purged once the run is over. */
  purge: boolean;
  /** A `blockConcurrencyWhile` callback threw, or a commit failed: the object is reset once this turn of it ends. */
  failed: { readonly err: unknown } | null;
  /** An alarm fired and no event has reached the instance since: a failing constructor fails it too. */
  alarmFired: boolean;
  wire: Wire;
  instance: DoInstance | null;
  inbox: GateEvent[];
  nextEvent: number;
  readonly scheduler: StepScheduler;
  /** URL of inbound ws-open connections before they are accepted. */
  readonly pendingWsUrls: Map<string, string>;
  /** In-flight secondary handler calls (e.g. webSocketError) that must settle before quiet (#4). */
  readonly pendingCalls: Set<Promise<unknown>>;
  /** Times the object was instantiated (for tests and messages). */
  starts: number;
}

interface Trial {
  readonly req: SystemOpenRequest;
  readonly clock: VirtualClock;
  readonly runtime: RuntimeAdapter & { pendingLocalIo?(node: string): number };
  /** Optional Ring-1 `TEAR_SHM` per-node RNG slot manager. */
  readonly shm: ShmSlots | null;
  /** Each node's current wire, for a runtime other than `effect()` (`routeToWires`). */
  readonly wires: Map<string, Wire>;
  extraEnv: Record<string, unknown>;
  readonly no: number;
  /** The modules that were loaded before it. */
  readonly loadedBefore: Set<string>;
  /** One copy of the Worker's module per isolate (`worker`, or a Durable Object class). */
  readonly isolates: Map<string, Record<string, unknown>>;
  /** Each class's `env`, shared by its objects as their module is. */
  readonly isolateEnvs: Map<string, Record<string, unknown>>;
  readonly isolateGen: Map<string, number>;
  /** An isolate's copy of the Worker's module is loading. */
  loading: boolean;
  worker: Wire;
  workerEnv: Record<string, unknown>;
  readonly workerScheduler: StepScheduler;
  workerIo: IoItem[];
  workerKick: boolean;
  workerNextId: number;
  /** Invocations of the Worker in flight (requests, actions, queue batches). */
  inflight: number;
  readonly waitUntil: Set<Promise<unknown>>;
  /** The WebSockets the Worker accepted with `ws.accept()`: each keeps its request running while it's open. */
  readonly workerSockets: SocketOwner;
  /** One of them ended since the platform last looked for background work: what it left is cut. */
  socketEnded: boolean;
  /** The platform already chose whether to cut the Worker's background work since its last invocation. */
  cutAsked: boolean;
  /** Monotonic restart counter persisted in `dataDir/do/_restart_epoch` so post-restart SQLite RNG never replays (#3). */
  readonly restartEpoch: number;
  readonly dos: Map<string, DoNode>;
  /** Maps `${className}:${hexId}` -> canonical node name so `idFromString(idFromName(n))` addresses the same DO (T71). */
  readonly hexToNode: Map<string, string>;
  /** Maps `hexId` -> `className` (including unique IDs) so cross-class `idFromString` is rejected (#5). */
  readonly hexToClass: Map<string, string>;
  readonly kv: Map<string, KvStore>;
  readonly d1: Map<string, D1Store>;
  /** Delayed queue sends (and retries): due time, queue, sender and messages. */
  delayed: { readonly dueNs: bigint; readonly queue: string; readonly from: string; readonly envelopes: Envelope[] }[];
  /** Buffered partial queue batches waiting for `max_batch_timeout` or `max_batch_size` (T69). */
  readonly pendingBatches: Map<string, { dueNs: bigint; from: string; envelopes: Envelope[] }>;
  readonly lastAcked: Map<string, Envelope[]>;
  /** A Worker's proxied WebSockets: each connection and the one its frames go on to. */
  readonly wsLinks: Map<string, { readonly conn: string; readonly peer: string; closed?: boolean }>;
  /** Messages sent past the output gate, and the write each waited for (only with `outputGate: false`). */
  readonly ungated: Map<Message, { readonly node: string; readonly w: number }>;
  out: Message[];
  events: SystemEvent[];
  created: NodeInfo[];
  readonly unique: SplitMix64;
  uniqueDraws: number;
  acts: number;
  qConn: number;
}

/** The object whose code is running, also after an `await`: a binding works for whichever object uses it. */
const runningNode = packageStorage<string>("@anomaly/tear-cloudflare", "running");

/** A URL's path with id-like segments as `*` (version segments such as `v1` kept). */
function pathPattern(url: string): string {
  try {
    return new URL(url)
      .pathname.split("/")
      .map((seg) => (/\d/.test(seg) && !/^v\d+$/.test(seg) ? "*" : seg))
      .join("/");
  } catch {
    return url;
  }
}

function hex(n: bigint): string {
  return n.toString(16).padStart(16, "0");
}

function fnv(s: string, basis = 0xcbf29ce484222325n): bigint {
  let h = basis;
  for (const ch of new TextEncoder().encode(s)) h = ((h ^ BigInt(ch)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h;
}

/** Deterministic IncomingRequestCfProperties attached to Worker requests (T72). */
const DEFAULT_CF: Readonly<Record<string, unknown>> = Object.freeze({
  colo: "SJC",
  country: "US",
  httpProtocol: "HTTP/1.1",
  tlsVersion: "TLSv1.3",
  asn: 13335,
  asOrganization: "Cloudflare, Inc.",
  timezone: "UTC",
});

function attachCf(req: Request): Request {
  Object.defineProperty(req, "cf", { value: { ...DEFAULT_CF }, enumerable: true, configurable: true });
  return req;
}

/** An object's id: `name` when made by `idFromName`, else a seeded 256-bit hex string. */
class DoId implements DurableObjectId {
  readonly className: string;
  readonly hexId: string;
  readonly name?: string;
  readonly jurisdiction?: string;

  constructor(
    className: string,
    hexId: string,
    name?: string,
    jurisdiction?: string,
  ) {
    this.className = className;
    this.hexId = hexId;
    this.name = name;
    this.jurisdiction = jurisdiction;
  }
  toString(): string {
    return this.hexId;
  }
  equals(other: DurableObjectId): boolean {
    return other.toString() === this.hexId;
  }
}

function idHexFromName(className: string, name: string): string {
  return hex(fnv(name)) + hex(fnv(name, fnv(className))) + hex(fnv(className + name)) + hex(fnv(name + "/"));
}

function toRequest(msg: Extract<WireMessage, { kind: "request" | "ws-open" }>, signal?: AbortSignal, withCf = false, wire?: Wire): Request {
  if (msg.kind === "ws-open") {
    const headers = webHeaders(msg.headers ?? {});
    headers.set("upgrade", "websocket");
    headers.set("connection", "Upgrade");
    if (msg.protocols.length > 0) headers.set("sec-websocket-protocol", msg.protocols.join(", "));
    const req = new Request(msg.url, { method: "GET", headers, signal });
    return withCf ? attachCf(req) : req;
  }
  const bytes = msg.body !== null && msg.method !== "GET" && msg.method !== "HEAD" ? bytesOf(msg.body) : undefined;
  const body = bytes !== undefined && wire !== undefined ? wire.body(bytes) : bytes;
  const req = new Request(msg.url, { method: msg.method, headers: webHeaders(msg.headers), body, signal });
  return withCf ? attachCf(req) : req;
}

const TAG_UNIQUE = 0x554e4951n; // "UNIQ"
const TAG_SQL = 0x53514cn; // "SQL"
const RESERVED_RPC_METHODS = new Set(["constructor", "fetch", "alarm", "webSocketMessage", "webSocketClose", "webSocketError"]);
let trials = 0;

/** The `cloudflare()` platform adapter. */
export class CloudflarePlatform implements PlatformAdapter {
  private trial: Trial | null = null;
  private config: WranglerConfig | null = null;
  private configFailure: { readonly error: unknown } | null = null;
  readonly workerNode: string;

  readonly opts: CloudflareOptions;

  constructor(opts: CloudflareOptions) {
    this.opts = opts;
    this.workerNode = opts.worker ?? "worker";
  }

  nodes(): NodeInfo[] {
    return [{ name: this.workerNode }];
  }

  /** The Worker's `main` and bindings, from the wrangler config and the options. */
  get wrangler(): WranglerConfig {
    if (this.config !== null) return this.config;
    if (this.configFailure !== null) throw this.configFailure.error;
    try {
      this.config = this.loadConfig();
      return this.config;
    } catch (error) {
      this.configFailure = { error };
      throw error;
    }
  }

  private mainOption(): string | undefined {
    const main = this.opts.main;
    if (main === undefined) return undefined;
    if (typeof main === "string") {
      if (main.trim() === "") throw new SystemFailure("defect", "cloudflare() needs main (a non-empty string or file URL)");
      return resolve(main);
    }
    if (main instanceof URL) {
      try {
        return fileURLToPath(main);
      } catch {
        // Fall through to the clear defect below.
      }
    }
    throw new SystemFailure("defect", "cloudflare() needs main (a non-empty string or file URL)");
  }

  private loadConfig(): WranglerConfig {
    const path = (p: string | URL) => (p instanceof URL ? fileURLToPath(p) : resolve(p));
    const main = this.mainOption();
    const fromFile = this.opts.wrangler === undefined ? null : loadWrangler(path(this.opts.wrangler), main === undefined ? undefined : { main });
    const resolvedMain = main ?? fromFile?.main;
    if (resolvedMain === undefined) throw new SystemFailure("defect", "cloudflare() needs wrangler (a wrangler.toml, wrangler.jsonc or wrangler.json) or main");
    const durableObjects = [...(fromFile?.durableObjects ?? []), ...(this.opts.bindings ?? [])];
    const dup = duplicateBindingName([
      ...durableObjects.map((b) => b.name),
      ...(fromFile?.kvNamespaces ?? []).map((b) => b.binding),
      ...(fromFile?.d1Databases ?? []).map((b) => b.binding),
      ...(fromFile?.queueProducers ?? []).map((b) => b.binding),
      ...(fromFile?.services ?? []).map((b) => b.binding),
      ...(fromFile?.workflows ?? []),
    ]);
    if (dup !== null) throw new SystemFailure("defect", `binding ${dup} is declared twice`);
    return {
      name: fromFile?.name ?? null,
      main: resolvedMain,
      durableObjects,
      vars: fromFile?.vars ?? {},
      kvNamespaces: fromFile?.kvNamespaces ?? [],
      d1Databases: fromFile?.d1Databases ?? [],
      queueProducers: fromFile?.queueProducers ?? [],
      queueConsumers: fromFile?.queueConsumers ?? [],
      services: fromFile?.services ?? [],
      workflows: fromFile?.workflows ?? [],
      compatibilityDate: fromFile?.compatibilityDate ?? null,
      compatibilityFlags: fromFile?.compatibilityFlags ?? [],
    };
  }

  async open(req: SystemOpenRequest, runtime: RuntimeAdapter, clock: VirtualClock): Promise<void> {
    try {
      await this.openTrial(req, runtime, clock);
    } catch (err) {
      if (this.trial !== null) await this.close();
      else (runtime as { uninstall?: () => void }).uninstall?.();
      throw err;
    }
  }

  private async openTrial(req: SystemOpenRequest, runtime: RuntimeAdapter, clock: VirtualClock): Promise<void> {
    const cfg = this.wrangler;
    // Refused flags or dates fail here, before there is a trial to close.
    const socketDefaults = {
      binaryType: compatible(cfg, "blobMessages") ? "blob" : "arraybuffer",
      halfOpen: !compatible(cfg, "autoReplyToClose"),
    } as const;
    for (const cls of Object.keys(this.opts.durableObjects ?? {})) {
      if (!(runtime instanceof EffectRuntimeAdapter)) throw new SystemFailure("defect", `class ${cls} is wired as Effect, which needs the effect() runtime`);
      if (!cfg.durableObjects.some((b) => b.className === cls)) throw new SystemFailure("defect", `class ${cls} is wired as Effect but has no binding`);
    }
    // A fresh trial starts with no storage; a restart keeps it.
    if (!req.restart) for (const dir of ["do", "kv", "d1", "queues"]) rmSync(join(req.dataDir, dir), { recursive: true, force: true });
    // #3: Track restart epoch on disk so post-restart SQLite RNG slots never collide with pre-restart draws.
    const epochPath = join(req.dataDir, "do", "_restart_epoch");
    let restartEpoch = 0;
    if (req.restart && existsSync(epochPath)) {
      const prev = Number.parseInt(readFileSync(epochPath, "utf8").trim(), 10);
      if (Number.isFinite(prev) && prev >= 0) restartEpoch = prev + 1;
    } else if (req.restart) {
      restartEpoch = 1;
    }
    try {
      mkdirSync(join(req.dataDir, "do"), { recursive: true });
      writeFileSync(epochPath, String(restartEpoch), "utf8");
    } catch {
      // ignore if dataDir is read-only
    }
    const ctx: CloudflareContext = { seed: req.seed, urls: req.urls, dataDir: req.dataDir, sharedDir: req.sharedDir ?? req.dataDir, recordDir: req.recordDir, bug: req.bug };
    const wires = new Map<string, Wire>();
    const shm = ShmSlots.open();
    const slotOf = (node: string) => {
      const key = `${node}@${restartEpoch}`;
      return { key, seed: deriveSubseed(req.seed, fnv(key), TAG_SQL) };
    };
    const nowNs = () => clock.nowNs();
    const fireTimer: FireTimer = (node, fire, failed) => this.fireTimer(t, node, fire, failed);
    const t: Trial = {
      req,
      clock,
      runtime: runtime instanceof EffectRuntimeAdapter ? wrapEffect(runtime, shm, slotOf, nowNs, fireTimer) : routeToWires(runtime, wires, shm, slotOf, nowNs, fireTimer),
      shm,
      wires,
      extraEnv: {},
      no: ++trials,
      loadedBefore: loadedModules(),
      isolates: new Map(),
      isolateEnvs: new Map(),
      isolateGen: new Map(),
      loading: false,
      worker: null as unknown as Wire,
      workerEnv: {},
      workerScheduler: new StepScheduler(),
      workerIo: [],
      workerKick: false,
      workerNextId: 1,
      inflight: 0,
      waitUntil: new Set(),
      workerSockets: { name: this.workerNode, sockets: new Map(), wrappers: new Map() },
      socketEnded: false,
      cutAsked: false,
      restartEpoch,
      dos: new Map(),
      hexToNode: new Map(),
      hexToClass: new Map(),
      kv: new Map(),
      d1: new Map(),
      delayed: [],
      pendingBatches: new Map(),
      lastAcked: new Map(),
      wsLinks: new Map(),
      ungated: new Map(),
      out: [],
      events: [],
      created: [],
      unique: new SplitMix64(deriveSubseed(req.seed, 0n, TAG_UNIQUE)),
      uniqueDraws: 0,
      acts: 0,
      qConn: 0,
    };
    this.trial = t;
    installPlatformGlobals(() => t.clock.nowNs(), socketDefaults);
    t.worker = this.newWire(t, this.workerNode);
    if (runtime instanceof EffectRuntimeAdapter) runtime.attach(this.workerNode);
    // T73 & #13: Enter the worker node context BEFORE evaluating opts.env(ctx) so Date/Math.random/crypto
    // inside env() read the trial's virtual clock and seed instead of real OS time/entropy.
    if (this.opts.env !== undefined) {
      if (runtime instanceof EffectRuntimeAdapter) {
        t.extraEnv = await runtime.within(this.workerNode, async () => this.opts.env!(ctx));
      } else {
        const envRan = await t.runtime.run(this.workerNode, () => this.opts.env!(ctx), t.clock.nowNs());
        t.extraEnv = envRan.done ? envRan.value : await envRan.result;
      }
    }
    const mod = await this.isolate(t, "worker");
    // Traffic the module's top level started (refused: workerd allows no I/O in global scope).
    this.raiseFailures(t);
    for (const b of cfg.durableObjects) {
      if (typeof mod[b.className] !== "function") throw new SystemFailure("defect", `binding ${b.name}: ${cfg.main} exports no class ${b.className}`);
    }
    for (const b of cfg.kvNamespaces) t.kv.set(b.binding, new KvStore(b.binding, join(req.dataDir, "kv", `${encodeURIComponent(b.binding)}.sqlite`), this.opts.fsync === true));
    for (const b of cfg.d1Databases) {
      const path = join(req.dataDir, "d1", `${encodeURIComponent(b.binding)}.sqlite`);
      t.d1.set(b.binding, new D1Store(b.binding, path, this.sqlEnv(t, `d1:${b.binding}`), this.opts.fsync === true));
    }
    t.workerEnv = this.makeEnv(t);
    if (req.restart) {
      this.restoreUniqueCounter(t);
      this.loadDelayed(t);
      this.rescan(t);
    }
  }

  /** A restarted host: every object with a file under `dataDir/do/` is a node again (its alarm pending). */
  private rescan(t: Trial): void {
    const root = join(t.req.dataDir, "do");
    if (!existsSync(root)) return;
    for (const b of this.wrangler.durableObjects) {
      const dir = storageDir(t.req.dataDir, b.className);
      if (!existsSync(dir)) continue;
      // A file is named by a hash (storagePath); its object's name is inside it (createDo). Objects
      // come back in the order of the file names older versions wrote, so a restart reports its
      // nodes as before.
      const legacyFile = (name: string) => `${encodeURIComponent(name)}.sqlite`;
      const objectNames = readdirSync(dir)
        .filter((file) => file.endsWith(".sqlite"))
        .flatMap(
          (file) =>
            new StorageFile(join(dir, file)).sql<{ value: string | null }>`select coalesce(
              (select value from _tear_meta where key = 'object'),
              (select value from _tear_meta where key = 'name'),
              (select value from _tear_meta where key = 'id')) as value`,
        )
        .flatMap((row) => (row.value === null ? [] : [row.value]))
        .sort((x, y) => (legacyFile(x) < legacyFile(y) ? -1 : 1));
      for (const objectName of objectNames) {
        const node = `do:${b.className}/${objectName}`;
        if (t.dos.has(node)) continue;
        const d = this.createDo(t, b.className, objectName, node, null);
        // Its connections died with the host.
        d.store.clearSockets();
        d.sockets.clear();
      }
    }
  }

  async act(node: string, action: unknown, schedule: Schedule | undefined): Promise<ActOutcome> {
    const t = this.live();
    if (node !== this.workerNode) throw new SystemFailure("defect", `only the Worker takes actions; ${node} gets requests through the switch`);
    t.workerScheduler.begin(schedule);
    t.worker.beginTurn();
    const a = action as WorkerAction;
    if (typeof a === "object" && a !== null && "kind" in a) {
      if (a.kind === "redeliver") {
        const n = this.redeliver(t, a.queue);
        await this.settleNode(t, node);
        t.worker.flush();
        this.raiseFailures(t);
        return { kind: "done", result: { redelivered: n } };
      }
      if (a.kind === "reset-isolate") {
        this.resetIsolate(a.isolate);
        return { kind: "done", result: { reset: a.isolate } };
      }
      if (a.kind === "scheduled") {
        await this.isolate(t, "worker");
        const handler = this.handlers(t);
        if (typeof handler.scheduled !== "function") {
          throw new SystemFailure("defect", `${this.wrangler.main} has no default export with scheduled()`);
        }
        const event = {
          cron: a.cron ?? "* * * * *",
          scheduledTime: a.scheduledTime ?? Number(t.clock.nowNs() / 1_000_000n),
          noRetry() {},
        };
        this.begin(t);
        let ran: Ran<unknown>;
        try {
          ran = await t.runtime.run(this.workerNode, () => handler.scheduled!(event, t.workerEnv, this.executionContext(t)), t.clock.nowNs());
        } catch (err) {
          this.end(t);
          throw err;
        }
        let done = false;
        const settled = (ran.done ? Promise.resolve(ran.value) : ran.result)
          .then(() => ({ scheduled: event.cron, scheduledTime: event.scheduledTime }))
          .finally(() => this.end(t));
        settled.then(
          () => (done = true),
          () => {},
        );
        await this.settleNode(t, this.workerNode);
        t.worker.flush();
        this.raiseFailures(t);
        if (done) return { kind: "done", result: { scheduled: event.cron, scheduledTime: event.scheduledTime } };
        t.acts += 1;
        return { kind: "pending", id: `${node}/act-${t.acts}`, settled };
      }
    }
    const r = a as WorkerRequestAction;
    if (typeof r?.path !== "string") throw new SystemFailure("defect", "a Worker action is { method?, path, headers?, body? }, { kind: \"redeliver\", queue }, { kind: \"reset-isolate\", isolate } or { kind: \"scheduled\", cron? }");
    const base = t.req.urls[this.workerNode] ?? `http://${this.workerNode}.tear.test`;
    const body = r.body === undefined ? undefined : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    const request = attachCf(new Request(new URL(r.path, base).href, { method: r.method ?? (body === undefined ? "GET" : "POST"), headers: r.headers, body }));
    t.worker.markInbound(request);
    let finished: { value: unknown } | null = null;
    await this.isolate(t, "worker");
    this.begin(t);
    let ran: Ran<Response>;
    try {
      ran = await t.runtime.run(this.workerNode, () => this.workerFetch(t, request), t.clock.nowNs());
    } catch (err) {
      if (err instanceof SystemFailure) {
        this.end(t);
        throw err;
      }
      // Like the client-request path: a handler that threw is a 500 answer, not a failed act.
      ran = { done: false, result: Promise.reject(err) };
    }
    const settled = (ran.done ? Promise.resolve(ran.value) : ran.result)
      .then(async (res) => {
        if (!(res instanceof Response)) return { status: 500, body: "the fetch handler didn't return a Response" };
        const text = await res.text();
        let parsed: unknown = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // Plain text stays text.
        }
        return { status: res.status, body: parsed };
      })
      .catch((err: unknown) => {
        if (err instanceof SystemFailure) throw err;
        return { status: 500, body: err instanceof Error ? err.message : String(err) };
      })
      .finally(() => this.end(t));
    settled.then(
      (value) => (finished = { value }),
      () => {},
    );
    await this.settleNode(t, this.workerNode);
    t.worker.flush();
    this.raiseFailures(t);
    if (finished !== null) return { kind: "done", result: (finished as { value: unknown }).value };
    t.acts += 1;
    return { kind: "pending", id: `${node}/act-${t.acts}`, settled };
  }

  async deliver(node: string, item: WireMessage | "timers", schedule: Schedule | undefined): Promise<void> {
    await runningNode.run(node, () => this.turn(node, item, schedule));
  }

  private async turn(node: string, item: WireMessage | "timers", schedule: Schedule | undefined): Promise<void> {
    const t = this.live();
    if (node === this.workerNode) {
      t.workerScheduler.begin(schedule);
      t.worker.beginTurn();
      if (item === "timers") this.sendDelayed(t);
      else if (t.wsLinks.has(item.conn) && item.kind !== "request" && item.kind !== "ws-open") this.forward(t, item);
      else if (item.kind === "request" || item.kind === "ws-open") {
        // A peer that closed its WebSocket and restarted counts its connections from the start again,
        // and no reset says so: one still unanswered by this name was lost.
        const lost = { ...item, kind: "reset", reason: "connection lost" } as const;
        if (t.wsLinks.has(item.conn)) this.forward(t, lost);
        else if (t.workerSockets.sockets.has(item.conn)) await this.workerSocketEvent(t, lost);
        await this.workerRequest(t, item);
      }
      else if (t.workerSockets.sockets.has(item.conn)) await this.workerSocketEvent(t, item);
      else if (item.kind === "enqueue") await this.consume(t, item);
      else await this.wireDeliver(t, node, t.worker, item);
      await this.settleNode(t, node);
      t.worker.flush();
    } else {
      const d = this.doNode(t, node);
      d.scheduler.begin(schedule);
      d.wire.beginTurn();
      if (item === "timers") {
        if (this.alarmDue(t, d)) {
          d.alarmFired = true;
          await this.wake(t, d);
          // The constructor may have deleted or moved it.
          if (this.alarmDue(t, d)) this.queueAlarm(d);
        }
      } else if (item.kind === "request" || item.kind === "ws-open") {
        await this.wake(t, d);
        const method = item.kind === "ws-open" ? "WS" : item.method;
        d.inbox.push({ id: d.nextEvent++, kind: "request", msg: item, label: `gate do:${d.className}/*: ${method} ${pathPattern(item.url)}` });
      } else if (d.sockets.has(item.conn)) {
        const sock = d.sockets.get(item.conn)!;
        if (item.kind === "ws-ping") this.answerPing(t, d, sock, item);
        else if (item.kind === "ws-pong") {
          // Cloudflare's WebSocket API exposes no pong event.
        } else if (sock.live === true) {
          // A live socket's frames wait at the instance's gate like any other input, then run on it.
          this.queueInput(d, "live", item);
        } else {
          // T74: Check WebSocket auto-response BEFORE waking a hibernated Durable Object!
          let autoAnswered = false;
          if (item.kind === "ws-message" && "text" in item.body) {
            const auto = this.getAutoResponse(d);
            if (auto !== null && item.body.text === auto.request) {
              const s = d.sockets.get(item.conn)!;
              this.doSend(t, d, { conn: s.conn, from: d.name, to: s.peer, kind: "ws-message", body: { text: auto.response } });
              autoAnswered = true;
            }
          }
          if (!autoAnswered) {
            // A frame wakes a hibernated object first: its constructor's blockConcurrencyWhile closes
            // the gate before the frame can go through it, as workerd does.
            await this.wake(t, d);
            this.queueInput(d, "ws", item);
          }
        }
      } else {
        // A response (or frame) on the object's own outbound connection: never gated. The wire
        // drops late traffic on a closed connection, which a past instance may have held.
        await this.wireDeliver(t, node, d.wire, item);
      }
      await this.settleNode(t, node);
      d.wire.flush();
      this.releaseHeld(t, d, "quiet");
    }
    this.raiseFailures(t);
  }

  async observe(node: string): Promise<unknown> {
    const t = this.live();
    if (node !== this.workerNode) this.doNode(t, node);
    const cf: CloudflareObserver = {
      storageFile: (n) => this.storageFile(n),
      kv: (binding) => {
        const store = t.kv.get(binding);
        if (store === undefined) throw new SystemFailure("defect", `no KV namespace ${binding}`);
        return store.entries(t.clock.nowNs());
      },
      d1: (binding, sql, ...params) => {
        const store = t.d1.get(binding);
        if (store === undefined) throw new SystemFailure("defect", `no D1 database ${binding}`);
        return store.query(sql, ...params);
      },
      nowNs: () => t.clock.nowNs(),
      nowMs: () => Number(t.clock.nowNs() / 1_000_000n),
      asleep: (n) => t.dos.get(n)?.instance == null,
    };
    if (this.opts.observe !== undefined) return await this.opts.observe(node, cf);
    if (node === this.workerNode) return {};
    const file = cf.storageFile(node);
    const alarm = file.alarm();
    const kv: Record<string, unknown> = {};
    for (const [k, v] of file.list()) {
      const safeKey = k === "__proto__" || k.startsWith("\0") ? `\0${k}` : k;
      kv[safeKey] = encodeStructured(v);
    }
    return { kv, alarmNs: alarm === null ? null : alarm.alarmNs.toString() };
  }

  quiet(node: string): boolean {
    const t = this.trial;
    if (t === null) return true;
    if (node === this.workerNode) return !t.worker.busy && t.workerIo.length === 0;
    const d = t.dos.get(node);
    return d === undefined || this.doQuiet(d);
  }

  nextTimerNs(node: string): bigint | null {
    const t = this.trial;
    if (t === null) return null;
    if (node === this.workerNode) {
      let next: bigint | null = null;
      const take = (at: bigint | null) => {
        if (at !== null && (next === null || at < next)) next = at;
      };
      for (const x of t.delayed) take(x.dueNs);
      for (const b of t.pendingBatches.values()) take(b.dueNs);
      const now = t.clock.nowNs();
      for (const kv of t.kv.values()) take(kv.nextExpirationNs(now));
      if (t.worker.hasPausedPumps) take(now);
      return next;
    }
    const d = t.dos.get(node);
    if (d === undefined) return null;
    const alarm = this.nextAlarmNs(d);
    if (!d.wire.hasPausedPumps) return alarm;
    const now = t.clock.nowNs();
    return alarm === null || now < alarm ? now : alarm;
  }

  evict(node: string): void {
    const t = this.live();
    if (node === this.workerNode) {
      this.dropLive(t, t.workerSockets);
      t.socketEnded = false;
      t.worker.close(true);
      t.worker = this.newWire(t, node);
      return;
    }
    this.reset(t, this.doNode(t, node), null);
  }

  /**
   * Resets an isolate (`"worker"` or a Durable Object class): its module globals start over with
   * a fresh copy of the module, and every object of the class is evicted (storage kept).
   */
  resetIsolate(isolate: string): void {
    const t = this.live();
    if (isolate !== "worker" && !this.wrangler.durableObjects.some((b) => b.className === isolate)) {
      throw new SystemFailure("defect", `no isolate ${isolate}: it's "worker" or a Durable Object class`);
    }
    t.isolates.delete(isolate);
    t.isolateEnvs.delete(isolate);
    t.isolateGen.set(isolate, (t.isolateGen.get(isolate) ?? 0) + 1);
    if (isolate !== "worker") {
      for (const d of t.dos.values()) {
        if (d.className !== isolate || d.instance === null) continue;
        this.reset(t, d, null);
        // Its timers and fibers go with the old copy of the module, as an eviction's do.
        t.runtime.purge?.(d.name);
      }
    } else {
      // The Worker's live work goes with its isolate: open connections are reset, fibers and
      // timers purged, waitUntil work dropped. The next invocation loads a fresh copy of the module.
      this.dropLive(t, t.workerSockets);
      t.socketEnded = false;
      t.worker.close(true, "isolate reset");
      t.worker = this.newWire(t, this.workerNode);
      t.workerEnv = this.makeEnv(t);
      t.workerIo = [];
      t.waitUntil.clear();
      t.inflight = 0;
      t.cutAsked = false;
      t.runtime.purge?.(this.workerNode);
    }
    t.events.push({ node: this.workerNode, name: "isolate.reset", tNs: t.clock.nowNs(), data: isolate });
  }

  /**
   * Drops an object's memory and keeps its storage: eviction when `aborted` is null, else
   * `ctx.abort` or a throw in `blockConcurrencyWhile`, with its reason. Queued and open requests
   * are reset with the reason (their callers' error), as are those whose reply the gate held. Its
   * other held output is dropped with its unconfirmed writes, a fired alarm whose handler didn't finish fires again, and the
   * instance and its built context go; its Scope is dropped, not closed, so no finalizer runs. Its
   * fibers and sleeps are purged by the runtime. Hibernated WebSockets stay (an abort closes them).
   */
  private reset(t: Trial, d: DoNode, aborted: string | null): void {
    const reason = aborted ?? "evicted";
    // A handler that threw: its caller sees that error, unless what was written by then isn't stored.
    const own = d.turn.open ? [] : d.held.filter((h) => h.failed && !h.rpc);
    t.out.push(...own.map((h) => h.m));
    d.held = d.held.filter((h) => !own.includes(h));
    d.generation += 1;
    d.failed = null;
    d.alarmFired = false;
    if (d.writes.issued > d.writes.confirmed) d.lost.push([d.writes.confirmed + 1, d.writes.issued]);
    d.writes.confirmed = d.writes.issued;
    // Held output is dropped with the writes it waited for; connections it would have opened never existed.
    d.wire.forget(d.held.filter((h) => h.m.kind === "request" || h.m.kind === "ws-open").map((h) => h.m.conn));
    // A close the object sent that never left: the socket isn't closing after all. One that's already
    // gone (the close answered the peer's, or the object opened it) ends here: nothing else tells the peer.
    for (const h of d.held) {
      if (h.m.kind !== "ws-close") continue;
      const s = d.sockets.get(h.m.conn);
      if (s !== undefined) s.closing = undefined;
      else t.out.push({ ...h.m, code: 1006, reason });
    }
    // A reply that never left: its caller gets the reason, and a socket it accepted never opened.
    for (const { m } of d.held) {
      t.ungated.delete(m);
      if (m.kind !== "response" && m.kind !== "ws-accept") continue;
      d.sockets.delete(m.conn);
      t.out.push({ conn: m.conn, from: d.name, to: m.to, kind: "reset", reason });
    }
    d.held = [];
    // A close the peer began while a live socket's listeners ran still gets its answer.
    for (const s of [...d.sockets.values()]) if (s.answering !== undefined) this.answerClose(t, d, s, null);
    // Live sockets belong to the instance being dropped: they are not persisted, so they close
    // with the object (a hibernated socket stays). A close the object already sent is on its way;
    // the peer's answer to it arrives on the replacement wire, so the connection stays closed
    // there, and on every wire after it while the object is evicted again before it arrives.
    // A reset already queued at the gate ended its connection: eviction sends no close for it.
    const resetConns = new Set(d.inbox.flatMap((e) => (e.kind === "ws-close" && !e.wasClean ? [e.conn] : [])));
    this.dropLive(t, d, resetConns);
    for (const ev of d.inbox) {
      if (ev.kind === "request") t.out.push({ conn: ev.msg.conn, from: d.name, to: ev.msg.from, kind: "reset", reason });
    }
    // Queued frames go with the memory (as a handler suspended mid-frame would); a queued close
    // still closes its socket, and a peer's clean close, which no handler can answer now, ends with
    // workerd's disconnect.
    for (const ev of d.inbox) {
      if (ev.kind === "ws-close") {
        const s = d.sockets.get(ev.conn);
        if (s !== undefined && s.closing !== true && ev.wasClean) {
          t.out.push({ conn: s.conn, from: d.name, to: s.peer, kind: "ws-close", code: 1006, reason: "Connection ended" });
        }
        d.sockets.delete(ev.conn);
      }
    }
    d.inbox = [];
    d.ops = [];
    d.io = [];
    d.tx = { owner: null, waiters: [], alarmChanged: false };
    d.turn = newTurn();
    // Closing it runs the object's code that listens for `request.signal`'s abort.
    runningNode.run(d.name, () => d.wire.close(true, reason));
    d.wire = this.newWire(t, d.name);
    if (d.store.db.inTransaction) d.store.db.run("rollback");
    d.store.enforceForeignKeys();
    // Only now: the rollback would bring back the rows of the sockets dropped above.
    for (const { conn } of d.store.sockets()) if (!d.sockets.has(conn)) d.store.removeSocket(conn);
    d.gate.storage = 0;
    d.gate.blocks = 0;
    d.gate.transactions = 0;
    d.store.retryAlarm();
    d.instance = null;
    d.wrappers = new Map();
    // An abort disconnects the object's WebSockets, as workerd does; an eviction only the ones whose
    // peer still waits for an answer to its close. One whose close left is told nothing more.
    for (const s of d.sockets.values()) {
      if (aborted === null && s.unanswered !== true) continue;
      d.wire.markClosed(s.conn);
      if (s.closing !== true) t.out.push({ conn: s.conn, from: d.name, to: s.peer, kind: "ws-close", code: 1006, reason: "Connection ended" });
      d.sockets.delete(s.conn);
      d.store.removeSocket(s.conn);
    }
    t.events.push({ node: d.name, name: aborted === null ? "evicted" : "aborted", tNs: t.clock.nowNs(), ...(aborted === null ? {} : { data: aborted }) });
  }

  /** Closes `o`'s live sockets with 1006, except on connections already closing or reset. */
  private dropLive(t: Trial, o: SocketOwner, resetConns: ReadonlySet<string> = new Set()): void {
    for (const s of [...o.sockets.values()]) {
      if (s.live !== true) continue;
      o.sockets.delete(s.conn);
      (t.dos.get(o.name)?.wire ?? t.worker).markClosed(s.conn);
      const ws = o.wrappers.get(s.conn);
      o.wrappers.delete(s.conn);
      if (ws !== undefined) ws.readyState = 3;
      if (s.closing !== true && !resetConns.has(s.conn)) t.out.push({ conn: s.conn, from: o.name, to: s.peer, kind: "ws-close", code: 1006, reason: "Connection ended" });
    }
  }

  /**
   * Resets the object after a `blockConcurrencyWhile` callback threw. A fired alarm failed with it
   * and backs off, as workerd does. It counts as a retry only if `alarm()` had started, not if it
   * still waited at the gate or for the constructor.
   */
  private resetFailed(t: Trial, d: DoNode, err: unknown): void {
    // First, so the alarm read is the stored one, not one the open transaction set.
    if (d.store.db.inTransaction) d.store.db.run("rollback");
    const alarm = d.store.alarm();
    const started = alarm?.running === true && !d.alarmQueued();
    // The constructor may have failed before the alarm was queued: it still fired if it's due.
    const waited = d.alarmQueued() || (d.alarmFired && alarm !== null && alarm.alarmNs <= t.clock.nowNs());
    this.releaseHeld(t, d, "failed");
    this.reset(t, d, errorMessage(err));
    t.runtime.purge?.(d.name);
    if (!started && !waited) return;
    d.store.markRunning();
    this.alarmFailed(t, d, err, started);
  }

  /** A fired alarm failed: it's retried with workerd's backoff, up to its limit if `alarm()` had started. */
  private alarmFailed(t: Trial, d: DoNode, err: unknown, started = true): void {
    const retry = d.alarmQueued() ? null : d.store.failAlarm(t.clock.nowNs(), started);
    t.events.push({ node: d.name, name: "alarm.failed", tNs: t.clock.nowNs(), data: { error: String(err), retryAtNs: retry === null ? null : retry.toString() } });
  }

  async close(): Promise<void> {
    const t = this.trial;
    this.trial = null;
    if (t === null) return;
    t.worker?.close(false);
    for (const d of t.dos.values()) {
      d.generation += 1;
      d.wire.close(false);
      d.store.close();
    }
    for (const k of t.kv.values()) k.close();
    for (const db of t.d1.values()) db.close();
    t.shm?.close();
    uninstallPlatformGlobals();
    (t.runtime as { uninstall?: () => void }).uninstall?.();
    forgetAppModules(t.loadedBefore);
  }

  drainOut(): Message[] {
    const t = this.trial;
    if (t === null) return [];
    const out = t.out;
    t.out = [];
    return out;
  }

  drainEvents(): SystemEvent[] {
    const t = this.trial;
    if (t === null) return [];
    const out = t.events;
    t.events = [];
    return out;
  }

  drainNodes(): NodeInfo[] {
    const t = this.trial;
    if (t === null) return [];
    const out = t.created;
    t.created = [];
    return out;
  }

  drainDecisions(node: string): ScheduleLog {
    const t = this.trial;
    if (t === null) return emptyLog();
    const scheduler = node === this.workerNode ? t.workerScheduler : t.dos.get(node)?.scheduler;
    if (scheduler === undefined) return emptyLog();
    const log = scheduler.log();
    scheduler.begin(undefined);
    return log;
  }

  /** An object's SQLite file, read-only (never wakes it). */
  storageFile(node: string): StorageFile {
    const t = this.live();
    const d = t.dos.get(node);
    if (d !== undefined) return new StorageFile(d.store.path);
    const m = /^do:([^/]+)\/(.+)$/.exec(node);
    if (m === null) throw new SystemFailure("unknown-node", `${node} isn't a Durable Object node`);
    return new StorageFile(storagePath(t.req.dataDir, m[1]!, m[2]!));
  }

  /** Introspection for tests: an object's instance, gate, queue and sockets. */
  inspect(node: string): {
    instantiated: boolean;
    starts: number;
    gate: InputGate;
    queued: string[];
    connections: { inbound: string[]; outbound: string[] };
    sockets: string[];
    wrappers: string[];
  } | null {
    const d = this.trial?.dos.get(node);
    if (d === undefined) return null;
    return {
      instantiated: d.instance !== null,
      starts: d.starts,
      gate: { ...d.gate },
      queued: d.inbox.map((e) => e.label),
      connections: d.wire.openConnections(),
      sockets: [...d.sockets.keys()],
      wrappers: [...d.wrappers.keys()],
    };
  }

  // -------------------------------------------------------------------------------------------

  private live(): Trial {
    if (this.trial === null) throw new SystemFailure("not-open", "the cloudflare() platform has no open trial");
    return this.trial;
  }

  private doNode(t: Trial, node: string): DoNode {
    const d = t.dos.get(node);
    if (d === undefined) throw new SystemFailure("unknown-node", `no node '${node}' on this host`);
    return d;
  }

  /**
   * The isolate's copy of the Worker's module (imported once per isolate per trial), loaded as
   * `node`'s own code (the Worker, or the object being instantiated): under a runtime other than
   * `effect()` the node is entered first, so its top level reads the node's clock and seed, and
   * traffic it starts goes to the node's wire (which refuses it), never to the OS.
   */
  private async isolate(t: Trial, key: string, node = this.workerNode): Promise<Record<string, unknown>> {
    const have = t.isolates.get(key);
    if (have !== undefined) return have;
    const spec = `${this.wrangler.main}?tear-isolate=${t.no}.${encodeURIComponent(key)}.${t.isolateGen.get(key) ?? 0}`;
    const load = async () => {
      try {
        return (await import(spec)) as Record<string, unknown>;
      } finally {
        // An async function that the file calls without waiting for it can still get to a fetch. And
        // if the file failed, what it left unhandled is reported before the trial closes.
        await rawMacrotask();
      }
    };
    let mod: Record<string, unknown>;
    t.loading = true;
    try {
      if (t.runtime instanceof EffectRuntimeAdapter) {
        t.runtime.attach(node);
        mod = await t.runtime.within(node, load);
      } else {
        (t.runtime as Partial<WireRouting>).enterNode?.(node);
        mod = await load();
      }
    } finally {
      t.loading = false;
    }
    t.isolates.set(key, mod);
    return mod;
  }

  private sqlEnv(t: Trial, key: string): SqlEnv {
    const shm = t.shm;
    if (shm === null) return {};
    const slotKey = `${key}@${t.restartEpoch}`;
    const seed = deriveSubseed(t.req.seed, fnv(slotKey), TAG_SQL);
    return { withSlot: (fn) => shm.withNode(slotKey, seed, t.clock.nowNs(), fn) };
  }

  private newWire(t: Trial, node: string): Wire {
    const d = () => t.dos.get(node);
    const wire = new Wire({
      node,
      loading: () => t.loading,
      urls: t.req.urls,
      send: (m, failed) => this.sendFrom(t, node, m, failed),
      upgrade: (conn, to, res) => (node === this.workerNode ? this.proxyUpgrade(t, conn, to, res) : this.acceptUpgrade(t, d()!, conn, to, res)),
      accepted: (conn, _to, protocol) => {
        const end = new TearWebSocket("proxy");
        end.protocol = protocol;
        end.bind(conn, {
          send: (body) => (node === this.workerNode ? t.worker : d()!.wire).sendFrame(conn, body),
          close: (code, reason) => (node === this.workerNode ? t.worker : d()!.wire).closeSocket(conn, code, reason),
        });
        return end;
      },
      replaces: node === this.workerNode ? t.worker : d()?.wire,
      endTurn:
        node === this.workerNode
          ? undefined
          : () => {
              const o = d()!;
              return o.turn.open || o.held.length > 0 ? new GatedStorage(o, o.generation).barrier(true, false, "read", o.tx.owner) : null;
            },
    });
    if (t.runtime instanceof EffectRuntimeAdapter) t.runtime.bindFetch(node, wire.fetch);
    else t.wires.set(node, wire);
    return wire;
  }

  /** A node's outgoing message: an object's goes through its output gate. */
  private sendFrom(t: Trial, node: string, m: Message, failed = false): void {
    const d = t.dos.get(node);
    if (d === undefined) t.out.push(m);
    else this.doSend(t, d, m, failed);
  }

  /**
   * An object's outgoing message, through its output gate. As in workerd, a reply also waits for
   * `blockConcurrencyWhile` and `transaction`: if that resets the object, the caller gets the error. An error the handler threw
   * (`failed`) doesn't wait for that. An RPC call's answer waits no longer than a request does.
   */
  private doSend(t: Trial, d: DoNode, m: Message, failed = false): void {
    const pending = d.writes.issued > d.writes.confirmed ? d.writes.issued : 0;
    const rpc = m.kind === "response" && d.calls.delete(m.conn);
    const reply = (m.kind === "response" && !failed && !rpc) || m.kind === "ws-accept";
    const gated = this.opts.outputGate !== false;
    if (pending > 0 && !gated) t.ungated.set(m, { node: d.name, w: pending });
    // The code that runs on can still fail the object, or what it wrote: until it waits, nothing leaves.
    const untilQuiet = reply || failed || rpc || (gated && m.kind !== "reset");
    // What follows a held reply, such as its body, waits with it.
    if (untilQuiet || (gated && pending > 0) || d.held.some((h) => h.m.conn === m.conn)) d.held.push({ m, w: pending, reply, failed, untilQuiet, rpc, behind: reply && inCallback(d.gate), txn: d.tx.owner, turns: 0 });
    else t.out.push(m);
  }

  /**
   * Releases the held messages that wait for nothing any more, in order (see `leaves` for `state`).
   * Returns whether there was one.
   */
  private releaseHeld(t: Trial, d: DoNode, state?: LetOut | "failed" | "quiet"): boolean {
    const waiting = new Set<string>();
    const held = d.held.splice(0);
    for (const h of held) {
      const blocked = h.behind ? inCallback(d.gate) : h.reply && d.gate.blocks > 0 && !(h.w > 0 && h.turns > 1);
      if (Math.max(h.w, h.txn?.commitId ?? 0) <= d.writes.confirmed && !blocked && (!h.untilQuiet || this.leaves(d, h, state)) && !waiting.has(h.m.conn)) t.out.push(h.m);
      else {
        d.held.push(h);
        waiting.add(h.m.conn);
      }
    }
    return d.held.length < held.length;
  }

  /**
   * Whether a held message leaves, as measured on workerd: when the object's code is `quiet`, when
   * the object `failed` (not if it aborted), or for what let it out. `h.w > 0`: it waited for a write.
   */
  private leaves(d: DoNode, h: DoNode["held"][number], state?: LetOut | "failed" | "quiet"): boolean {
    if (state === "quiet") return true;
    const socket = h.m.kind === "ws-message" || h.m.kind === "ws-close";
    const answer = (h.failed || (h.rpc && d.store.foreignKeys)) && h.w === 0;
    if (state === "failed" || state === "transaction") return socket;
    if (h.turns === 0) return false;
    if (socket || answer) return true;
    // An abort right after a `sync()` still catches the reply to a `fetch`.
    if (h.reply && h.m.kind === "response") return h.w > 0 && (h.turns > 1 || state === "broken");
    if (h.m.kind === "ws-accept") return state === "broken" || (state === "sync" && h.w > 0);
    return state === "read" ? h.w === 0 : state !== undefined;
  }

  /** The node whose code is running. What a file sets up as it loads has none of its own: it runs for the node whose turn it is. */
  private running(): string {
    return runningNode.getStore() ?? currentTimeHandler()?.node ?? this.workerNode;
  }

  /** The env a Worker or object sees: namespaces, KV, D1, queues, vars, extras. */
  private makeEnv(t: Trial): Record<string, unknown> {
    const cfg = this.wrangler;
    const wire = () => t.dos.get(this.running())?.wire ?? t.worker;
    // A failure of the trial as well as an error, so the reason is shown even when the app catches it.
    const unsupported = (what: string) => (use: string): never => {
      const message = `tear doesn't support ${what} (${use}) yet`;
      t.worker.failures.push(new SystemFailure("defect", message));
      throw new Error(message);
    };
    const env: Record<string, unknown> = { ...cfg.vars };
    for (const binding of cfg.workflows) env[binding] = partialBinding(binding, {}, unsupported("Workflows"));
    for (const s of cfg.services) {
      const supported = {
        fetch: (input: string | URL | Request, init?: RequestInit) => wire().request(s.service, input, init),
      };
      env[s.binding] = partialBinding(s.binding, supported, unsupported("a service binding's methods"));
    }
    // After those two, so a test can give a fake one that has what tear doesn't.
    Object.assign(env, t.extraEnv);
    for (const b of cfg.durableObjects) env[b.name] = this.namespace(t, b.className, wire);
    const ctx = this.bindingContext(t);
    for (const [binding, store] of t.kv) env[binding] = store.namespace(ctx);
    for (const [binding, store] of t.d1) env[binding] = store.database(ctx);
    for (const p of cfg.queueProducers) {
      env[p.binding] = producer(p.queue, {
        ...ctx,
        // The spread would keep whichever node is running now.
        get node() {
          return ctx.node;
        },
        newId: () => hex(this.nextUnique(t)) + hex(this.nextUnique(t)),
        enqueue: (queue, envelopes, delaySeconds) => this.enqueue(t, this.running(), queue, envelopes, delaySeconds),
      });
    }
    return env;
  }

  /** What KV, D1 and Queues need from the platform for the node running. */
  private bindingContext(t: Trial): BindingContext {
    const self = this;
    return {
      get node() {
        return self.running();
      },
      nowNs: () => t.clock.nowNs(),
      io<T>(label: string, fn: () => T | Promise<T>): Promise<T> {
        return new Promise<T>((resolve, reject) => {
          const run = () => {
            try {
              Promise.resolve(fn()).then(resolve, reject);
            } catch (err) {
              reject(err);
            }
          };
          const d = t.dos.get(self.running());
          if (d === undefined) {
            t.workerIo.push({ id: t.workerNextId++, label, run });
            self.kickWorker(t);
          } else {
            const gen = d.generation;
            d.io.push({ id: d.nextEvent++, label: `io do:${d.className}/*: ${label}`, run: () => (gen === d.generation ? runningNode.run(d.name, run) : undefined) });
            d.kick();
          }
        });
      },
      choose(labels: readonly string[]): number {
        const d = t.dos.get(self.running());
        const scheduler = d?.scheduler ?? t.workerScheduler;
        const ids = labels.map(() => String(d !== undefined ? d.nextEvent++ : t.workerNextId++));
        const chosen = scheduler.pick(labels.map((label, i) => ({ id: ids[i]!, label })));
        return ids.indexOf(chosen.id);
      },
    };
  }

  /** The Worker's binding I/O completes on the next microtask, in order. */
  private kickWorker(t: Trial): void {
    if (t.workerKick) return;
    t.workerKick = true;
    raw.queueMicrotask(() => {
      t.workerKick = false;
      while (t.workerIo.length > 0) t.workerIo.shift()!.run();
    });
  }

  private uniquePath(t: Trial): string {
    return join(t.req.dataDir, "do", "_unique_draws");
  }

  private nextUnique(t: Trial): bigint {
    const val = t.unique.nextU64();
    t.uniqueDraws += 1;
    try {
      const p = this.uniquePath(t);
      mkdirSync(join(t.req.dataDir, "do"), { recursive: true });
      writeFileSync(p, String(t.uniqueDraws), "utf8");
    } catch {
      // ignore if dataDir is read-only
    }
    return val;
  }

  private restoreUniqueCounter(t: Trial): void {
    const p = this.uniquePath(t);
    if (!existsSync(p)) return;
    const n = Number.parseInt(readFileSync(p, "utf8").trim(), 10);
    if (!Number.isFinite(n) || n <= 0) return;
    for (let i = 0; i < n; i++) t.unique.nextU64();
    t.uniqueDraws = n;
  }

  private namespace(t: Trial, className: string, wire: () => Wire, scopedJurisdiction?: string): DurableObjectNamespace {
    const idFromName = (name: string) => {
      const id = new DoId(className, idHexFromName(className, name), name, scopedJurisdiction);
      const node = `do:${className}/${name}`;
      t.hexToNode.set(`${className}:${id.hexId}`, node);
      t.hexToClass.set(id.hexId, className);
      return id;
    };
    const idFromString = (s: string) => {
      if (typeof s !== "string" || !/^[0-9a-fA-F]{64}$/.test(s)) {
        throw new Error(`Invalid Durable Object ID: "${String(s)}" (must be 64 hex characters)`);
      }
      const canonical = s.toLowerCase();
      const ownerClass = t.hexToClass.get(canonical);
      if (ownerClass !== undefined && ownerClass !== className) {
        throw new Error(`Durable Object ID ${canonical} belongs to a different class (${ownerClass})`);
      }
      return new DoId(className, canonical, undefined, scopedJurisdiction);
    };
    const get = (id: DurableObjectId): DurableObjectStub => {
      if (!(id instanceof DoId) || id.className !== className) {
        throw new TypeError(`DurableObjectNamespace(${className}).get() requires an ID created for class ${className}`);
      }
      if (scopedJurisdiction !== undefined && id.jurisdiction !== scopedJurisdiction) {
        throw new TypeError(`DurableObjectNamespace(${className}) jurisdiction "${scopedJurisdiction}" does not match ID jurisdiction "${id.jurisdiction ?? "none"}"`);
      }
      const mapped = t.hexToNode.get(`${className}:${id.toString()}`);
      const objectName = mapped !== undefined ? mapped.slice(`do:${className}/`.length) : (id.name ?? id.toString());
      const node = mapped ?? `do:${className}/${objectName}`;
      if (!t.dos.has(node)) this.createDo(t, className, objectName, node, id);
      const base: DurableObjectStub = {
        id,
        ...(id.name === undefined ? {} : { name: id.name }),
        fetch: (input, init) => wire().request(node, input, init),
      };
      // T71: Workers RPC — calling any custom method on the stub dispatches an RPC request through the switch & DO gate.
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (typeof prop !== "string" || prop in target || prop === "name" || prop === "then" || prop === "catch" || prop === "finally" || prop === "toJSON") {
            return Reflect.get(target, prop, receiver);
          }
          return async (...args: unknown[]) => {
            const res = await wire().request(node, `http://do.internal/__tear_rpc/${encodeURIComponent(prop)}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: serializeStructured(args),
            });
            const text = await res.text();
            if (!res.ok) throw new Error(text || `RPC ${prop} failed with status ${res.status}`);
            return deserializeStructured(text);
          };
        },
      });
    };
    return {
      idFromName,
      idFromString,
      newUniqueId: (options) => {
        const hexId = [0, 1, 2, 3].map(() => hex(this.nextUnique(t))).join("");
        t.hexToClass.set(hexId, className);
        return new DoId(className, hexId, undefined, options?.jurisdiction ?? scopedJurisdiction);
      },
      jurisdiction: (j) => this.namespace(t, className, wire, j),
      get,
      getByName: (name) => get(idFromName(name)),
    };
  }

  private createDo(t: Trial, className: string, objectName: string, node: string, id: DurableObjectId | null): DoNode {
    const store = new DoStore(storagePath(t.req.dataDir, className, objectName), this.sqlEnv(t, node), this.opts.fsync === true);
    const known =
      id ??
      new DoId(
        className,
        store.meta("id") ?? idHexFromName(className, objectName),
        store.meta("name") ?? undefined,
        store.meta("jurisdiction") ?? undefined,
      );
    if (store.meta("id") === null) {
      // The node's object name, for a restarted host, only where `name` or `id` doesn't already hold
      // it (an id from idFromString that reached a named node): every write shows in the object's
      // own `total_changes()` and `last_insert_rowid()`.
      if (objectName !== (known.name ?? known.toString())) store.setMeta("object", objectName);
      store.setMeta("id", known.toString());
      if (known.name !== undefined) store.setMeta("name", known.name);
      if (known.jurisdiction !== undefined) store.setMeta("jurisdiction", known.jurisdiction);
    }
    t.hexToNode.set(`${className}:${known.toString()}`, node);
    t.hexToClass.set(known.toString(), className);
    const d: DoNode = {
      name: node,
      className,
      objectName,
      id: known,
      store,
      gate: { storage: 0, blocks: 0, transactions: 0 },
      ops: [],
      io: [],
      tx: { owner: null, waiters: [], alarmChanged: false },
      turn: newTurn(),
      writes: { issued: 0, confirmed: 0 },
      lost: [],
      held: [],
      calls: new Set(),
      kick: () => {},
      unqueueAlarm: () => {},
      stored: () => {},
      letOut: () => {},
      alarmQueued: () => false,
      hasAlarm: () => true,
      kickScheduled: false,
      timers: [],
      nextTimer: null,
      generation: 0,
      purge: false,
      failed: null,
      alarmFired: false,
      wire: null as unknown as Wire,
      instance: null,
      inbox: [],
      nextEvent: 1,
      scheduler: new StepScheduler(),
      sockets: new Map(store.sockets().map((r) => [r.conn, { conn: r.conn, peer: r.peer, tags: r.tags, url: r.url, protocol: r.protocol }])),
      wrappers: new Map(),
      pendingWsUrls: new Map(),
      pendingCalls: new Set(),
      starts: 0,
    };
    d.kick = () => this.kick(t, d);
    d.alarmQueued = () => d.inbox.some((e) => e.kind === "alarm");
    d.stored = () => {
      for (const h of d.held) h.turns += 1;
    };
    d.letOut = (what) => void this.releaseHeld(t, d, what);
    d.unqueueAlarm = () => {
      const stored = d.store.alarm()?.alarmNs;
      d.inbox = d.inbox.filter((e) => e.kind !== "alarm" || e.alarmNs === stored);
    };
    d.hasAlarm = () => {
      const wiring = this.opts.durableObjects?.[className];
      if (wiring !== undefined) return wiring.alarm !== undefined;
      const Cls = t.isolates.get(className)?.[className] as { prototype?: { alarm?: unknown } } | undefined;
      return typeof Cls?.prototype?.alarm === "function";
    };
    t.dos.set(node, d);
    d.wire = this.newWire(t, node);
    t.created.push({ name: node });
    return d;
  }

  /**
   * Storage-operation coalescing: while nothing waits at the object's gate, the operations and
   * binding I/O already issued complete on the next microtask, together, instead of one settle
   * round each (nothing could get in between them anyway). Held output is released as writes
   * are confirmed.
   */
  private kick(t: Trial, d: DoNode): void {
    this.releaseHeld(t, d);
    if (this.opts.coalesce === false || d.kickScheduled || d.inbox.length > 0) return;
    d.kickScheduled = true;
    const free = () => d.failed === null && d.inbox.length === 0;
    const complete = () => {
      d.kickScheduled = false;
      // Binding I/O comes after the turn and what it sent, which wait until the object is quiet.
      while (free() && (d.ops.length > 0 || (d.io.length > 0 && !d.turn.open && d.held.length === 0))) {
        if (d.ops.length > 0 && d.ops.every((op) => op.ends)) {
          // Only the end of the turn is left, if one is open: it waits for the code that still runs, but not for a timer.
          d.kickScheduled = true;
          process.nextTick(() => {
            d.kickScheduled = false;
            // That code waits for local work (a digest), so the turn ends once the object is quiet.
            if ((t.runtime.pendingLocalIo?.(d.name) ?? 0) > 0) return;
            if (free() && d.ops.length > 0) this.runOp(t, d);
            d.kickScheduled = true;
            raw.queueMicrotask(complete);
          });
          return;
        }
        if (d.ops.length > 0) this.runOp(t, d);
        else d.io.shift()!.run();
      }
    };
    raw.queueMicrotask(complete);
  }

  private runOp(t: Trial, d: DoNode): void {
    (takeOp(d) ?? d.ops.shift()!)();
    this.releaseHeld(t, d);
  }

  /**
   * Ends the turns of objects that carried on during `node`'s run (they waited for a promise it
   * settled), and lets out what they sent. Returns whether there was one.
   */
  private endOthers(t: Trial, node: string): boolean {
    let any = false;
    for (const d of t.dos.values()) {
      if (d.name === node || (d.failed === null && d.ops.length > 0)) continue;
      if (d.failed === null) {
        const ended = d.turn.open;
        if (ended) endTurn(d);
        const released = d.failed === null && this.releaseHeld(t, d, "quiet");
        if (!ended && !released) continue;
      }
      any = true;
      if (d.failed !== null) this.resetFailed(t, d, d.failed.err);
      else this.kick(t, d);
    }
    return any;
  }

  /** Ends the turn before a timer of the object fires. If it fails, the timer doesn't. */
  private beforeTimer(t: Trial, node: string): boolean {
    const d = t.dos.get(node);
    if (d === undefined || !d.turn.open) return true;
    if (d.failed === null) endTurn(d);
    return d.failed === null;
  }

  /**
   * Fires a timer. Those due together can fire in one go, where workerd runs the code after one
   * before it fires the next, so with foreign keys each waits its turn. So does one due while a
   * blockConcurrencyWhile() callback is about to start. Replies that are ready
   * leave first: the timer can't hold or fail them.
   */
  private fireTimer(t: Trial, node: string, fire: () => void, failed: (err: unknown) => void): void {
    const d = t.dos.get(node);
    if (d === undefined || (!d.store.foreignKeys && d.held.length === 0 && d.ops.length === 0)) return fire();
    const gen = d.generation;
    d.timers.push(() => {
      if (d.generation !== gen || !this.beforeTimer(t, node)) return;
      this.releaseHeld(t, d, d.tx.owner === null ? "quiet" : undefined);
      try {
        fire();
      } catch (err) {
        failed(err);
      }
    });
    if (d.timers.length > 1) return;
    const later = (f: () => void) => raw.queueMicrotask(() => process.nextTick(f));
    const next = () => {
      // A call that ends the turn goes first, and the code after it, such as a blockConcurrencyWhile() callback.
      const ends = d.ops.some((op) => op.ends);
      // Code that waits for local work (a digest) does too: `goOnWithTimers` goes on once it's done.
      if ((t.runtime.pendingLocalIo?.(d.name) ?? 0) > 0 || (ends && !d.kickScheduled)) return void (d.nextTimer = next);
      if (ends) return later(() => later(next));
      later(() => {
        d.timers.shift();
        if (d.timers.length > 0) next();
      });
      d.timers[0]!();
    };
    next();
  }

  /** Goes on with the timers that waited for local work, if any. */
  private async goOnWithTimers(t: Trial, d: DoNode): Promise<boolean> {
    const next = d.nextTimer;
    if (next === null || d.ops.length > 0) return false;
    d.nextTimer = null;
    await t.runtime.run(d.name, next, t.clock.nowNs());
    return true;
  }

  /**
   * When the next alarm fires. Not while one waits at the gate, and not one an open transaction
   * set: like workerd's, it can only fire once that commits.
   */
  private nextAlarmNs(d: DoNode): bigint | null {
    const undecided = d.store.db.inTransaction && d.tx.alarmChanged;
    return undecided || d.alarmQueued() ? null : d.store.pendingAlarmNs();
  }

  private alarmDue(t: Trial, d: DoNode): boolean {
    const at = this.nextAlarmNs(d);
    return at !== null && at <= t.clock.nowNs();
  }

  /** The alarm fired: it's no longer pending and waits at the gate, once. */
  private queueAlarm(d: DoNode): void {
    d.store.markRunning();
    d.inbox.push({ id: d.nextEvent++, kind: "alarm", label: `alarm do:${d.className}/*`, alarmNs: d.store.alarm()!.alarmNs });
  }

  private doQuiet(d: DoNode): boolean {
    return !d.wire.busy && d.ops.length === 0 && d.io.length === 0 && d.pendingCalls.size === 0 && (d.inbox.length === 0 || !gateOpen(d.gate));
  }

  /** Instantiates the object if it has no instance (first event, or after eviction). */
  private async wake(t: Trial, d: DoNode): Promise<void> {
    if (d.instance !== null) return;
    const env = t.isolateEnvs.get(d.className) ?? this.makeEnv(t);
    t.isolateEnvs.set(d.className, env);
    const state = makeState(d, d.id, {
      waitUntil: (p) => void p.catch(() => {}),
      abort: (reason) => {
        // Inside the object's own run: reset now (callers see the reason), purge its fibers after the run.
        this.reset(t, d, reason);
        d.purge = true;
      },
      fail: (err) => {
        d.failed ??= { err };
      },
      acceptWebSocket: (ws, tags) => {
        if (!(ws instanceof TearWebSocket) || ws.role !== "pair") throw new TypeError("acceptWebSocket() takes the server end of a WebSocketPair");
        // An end accepted with ws.accept() (or before) can't also be accepted for hibernation.
        if (ws.hibernatable !== null || ws.accepted || ws.bound) throw new TypeError("this WebSocket was already accepted");
        if (tags.length > 10) throw new Error("A WebSocket can have at most 10 tags.");
        ws.hibernatable = { tags: [...tags], owner: d };
      },
      getWebSockets: (tag) =>
        [...d.sockets.values()]
          .filter((s) => s.live !== true && s.closing !== true && s.unlisted !== true && (tag === undefined || s.tags.includes(tag)))
          .map((s) => this.socketFor(t, d, s)),
      getTags: (ws) => {
        if (!(ws instanceof TearWebSocket)) throw new TypeError("getTags() takes a WebSocket");
        if (ws.hibernatable !== null) return [...ws.hibernatable.tags];
        const s = ws.conn === null ? undefined : d.sockets.get(ws.conn);
        if (s === undefined) throw new TypeError("getTags() takes a WebSocket this object accepted");
        return [...s.tags];
      },
      setWebSocketAutoResponse: (pair) => {
        if (pair === undefined || pair === null) d.store.deleteMeta("ws_auto_response");
        else d.store.setMeta("ws_auto_response", JSON.stringify({ request: pair.request, response: pair.response }));
      },
      getWebSocketAutoResponse: () => this.getAutoResponse(d),
    });
    const wiring = this.opts.durableObjects?.[d.className];
    d.starts += 1;
    t.events.push({ node: d.name, name: "instantiated", tNs: t.clock.nowNs() });
    if (wiring !== undefined) {
      const rt = t.runtime as EffectRuntimeAdapter;
      rt.attach(d.name);
      const layers: CloudflareEffectLayers = {
        runtime: rt.runtimeLayer(d.name),
        httpClient: tearHttpClientLayer(d.wire.fetch),
        node: d.name,
        dataDir: t.req.dataDir,
        sharedDir: t.req.sharedDir ?? t.req.dataDir,
        recordDir: t.req.recordDir,
        urls: t.req.urls,
      };
      const scope = Scope.makeUnsafe();
      const build = Layer.buildWithScope(wiring.layer(layers, state, env), scope);
      const ran = await rt.runEffect(d.name, build, t.clock.nowNs());
      // Building may read storage: its operations complete as the object settles.
      const context = ran.done ? ran.value : await this.until(t, d, ran.result);
      // The layer awaited a blockConcurrencyWhile that threw: the reset at the end of the turn is next.
      if (d.failed !== null) return;
      d.instance = { kind: "effect", wiring, context: context as Context.Context<unknown>, scope };
      return;
    }
    const mod = await this.isolate(t, d.className, d.name);
    const Cls = mod[d.className] as new (state: DurableObjectState, env: unknown) => object;
    let object: object | null = null;
    await t.runtime.run(d.name, () => void (object = new Cls(state, env)), t.clock.nowNs());
    d.instance = { kind: "plain", object: object! as PlainObject };
  }

  private getAutoResponse(d: DoNode): WebSocketRequestResponsePair | null {
    const rawPair = d.store.meta("ws_auto_response");
    if (rawPair === null) return null;
    const parsed = JSON.parse(rawPair) as { request: string; response: string };
    return new WebSocketRequestResponsePair(parsed.request, parsed.response);
  }

  /** The socket object the object's current instance holds for `s` (made once per instance). */
  private socketFor(t: Trial, d: DoNode, s: SocketState): TearWebSocket {
    const have = d.wrappers.get(s.conn);
    if (have !== undefined) return have;
    const ws = new TearWebSocket("hibernated");
    ws.hibernatable = { tags: [...s.tags], owner: d };
    ws.url = s.url;
    ws.protocol = s.protocol;
    this.bindSocket(t, d, ws, s);
    d.wrappers.set(s.conn, ws);
    return ws;
  }

  private bindSocket(t: Trial, d: DoNode, ws: TearWebSocket, s: SocketState): void {
    ws.bind(s.conn, {
      send: (body) => {
        if (d.sockets.has(s.conn)) this.doSend(t, d, { conn: s.conn, from: d.name, to: s.peer, kind: "ws-message", body });
      },
      close: (code, reason) => {
        // The close handshake: the socket stays until the peer's close comes back (webSocketClose).
        const live = d.sockets.get(s.conn);
        if (live === undefined || live.closing === true) return;
        live.closing = true;
        this.doSend(t, d, { conn: s.conn, from: d.name, to: s.peer, kind: "ws-close", code, reason });
        // The peer closed it first, so this answer ends it.
        if (live.unanswered === true) d.sockets.delete(s.conn);
      },
      attachment: {
        get: () => {
          const row = d.store.sockets().find((r) => r.conn === s.conn);
          return row?.attachment == null ? null : (JSON.parse(row.attachment) as unknown);
        },
        set: (value) => d.store.setAttachment(s.conn, JSON.stringify(value)),
      },
    });
  }

  /** An object answered a `ws-open` with `101` and a WebSocket it accepted: the socket is its now. */
  private acceptUpgrade(t: Trial, d: DoNode, conn: string, to: string, res: Response): boolean {
    const server = webSocketOf(res)?.partner;
    if (server === undefined || server === null) return false;
    const hibernatable = server.hibernatable;
    const live = hibernatable === null && server.accepted && server.role === "pair";
    if (hibernatable === null && !live) return false;
    const url = d.pendingWsUrls.get(conn) ?? null;
    const protocol = res.headers.get("sec-websocket-protocol");
    d.pendingWsUrls.delete(conn);
    server.url = url;
    server.protocol = protocol;
    if (hibernatable === null) {
      this.acceptLive(t, d, conn, to, server);
      return true;
    }
    const s: SocketState = { conn, peer: to, tags: hibernatable.tags, url, protocol };
    d.sockets.set(conn, s);
    d.store.addSocket(conn, to, s.tags, url, protocol);
    this.doSend(t, d, { conn, from: d.name, to, kind: "ws-accept", protocol });
    this.bindSocket(t, d, server, s);
    d.wrappers.set(conn, server);
    return true;
  }

  /**
   * Accepts a live socket and binds it to its connection: `o`'s running code holds it, so there is
   * no attachment store, and it never hibernates or persists.
   */
  private acceptLive(t: Trial, o: SocketOwner, conn: string, peer: string, ws: TearWebSocket): void {
    const s: SocketState = { conn, peer, tags: [], url: ws.url, protocol: ws.protocol, live: true };
    o.sockets.set(conn, s);
    o.wrappers.set(conn, ws);
    this.sendFrom(t, o.name, { conn, from: o.name, to: peer, kind: "ws-accept", protocol: ws.protocol });
    ws.bind(conn, {
      send: (body) => {
        if (o.sockets.has(conn)) this.sendFrom(t, o.name, { conn, from: o.name, to: peer, kind: "ws-message", body });
      },
      close: (code, reason) => {
        if (!o.sockets.has(conn) || s.closing === true) return;
        s.closing = true;
        this.sendFrom(t, o.name, { conn, from: o.name, to: peer, kind: "ws-close", code, reason });
        if (s.unanswered !== true) return;
        // The peer closed it first, so this answer ends it.
        o.sockets.delete(conn);
        o.wrappers.delete(conn);
        if (o === t.workerSockets) t.socketEnded = true;
      },
    });
  }

  /**
   * The Worker answered its caller's `ws-open` with a `101`: it serves the socket itself when it
   * accepted the other end of the pair, or proxies the frames of a stub's.
   */
  private proxyUpgrade(t: Trial, conn: string, to: string, res: Response): boolean {
    const end = webSocketOf(res);
    if (end === null) return false;
    const server = end.partner;
    if (server !== null && server.accepted && !server.bound && !end.accepted) {
      server.protocol = res.headers.get("sec-websocket-protocol");
      this.acceptLive(t, t.workerSockets, conn, to, server);
      return true;
    }
    if (end.role !== "proxy" || end.conn === null) return false;
    const inner = t.worker.release(end.conn);
    if (inner === null) return false;
    t.wsLinks.set(conn, { conn: end.conn, peer: inner.to });
    t.wsLinks.set(end.conn, { conn, peer: to });
    t.out.push({ conn, from: this.workerNode, to, kind: "ws-accept", protocol: res.headers.get("sec-websocket-protocol") });
    return true;
  }

  /** A frame on a socket the Worker proxies: on to the other side. */
  private forward(t: Trial, item: WireMessage): void {
    const link = t.wsLinks.get(item.conn)!;
    const base = { conn: link.conn, from: this.workerNode, to: link.peer };
    if (item.kind === "ws-message") t.out.push({ ...base, kind: "ws-message", body: item.body });
    else if (item.kind === "ws-ping" || item.kind === "ws-pong") {
      t.out.push({ ...base, kind: item.kind, ...(item.body === undefined ? {} : { body: item.body }) });
    } else if (item.kind === "ws-close" || item.kind === "reset") {
      // A close goes on and the other side answers it: the link ends once both sides closed.
      link.closed = true;
      if (item.kind === "reset" || t.wsLinks.get(link.conn)?.closed === true) {
        t.worker.markClosed(link.conn);
        t.worker.markClosed(item.conn);
        t.wsLinks.delete(item.conn);
        t.wsLinks.delete(link.conn);
      }
      // A reset stays a reset: the other end reports an abnormal close (1006, wasClean false), and
      // a dead connection is never answered with a close.
      t.out.push(item.kind === "ws-close" ? { ...base, kind: "ws-close", code: item.code, reason: item.reason } : { ...base, kind: "reset", reason: item.reason });
    }
  }

  /** The platform answers a ping on an open socket; the app never sees it. */
  private answerPing(t: Trial, o: SocketOwner, s: SocketState, item: Extract<WireMessage, { kind: "ws-ping" }>): void {
    if (item.from !== s.peer || s.closing === true || s.answering !== undefined || s.unanswered === true) return;
    this.sendFrom(t, o.name, { conn: s.conn, from: o.name, to: s.peer, kind: "ws-pong", ...(item.body === undefined ? {} : { body: item.body }) });
  }

  /** A frame or close on one of the object's sockets: an event at its gate. */
  private queueInput(d: DoNode, how: "live" | "ws", item: WireMessage): void {
    const input = socketInput(item);
    if (input !== null) d.inbox.push({ id: d.nextEvent++, label: `${how} do:${d.className}/*: ${input.kind === "ws-message" ? "message" : "close"}`, ...input });
  }

  /**
   * A frame or close on a socket the Worker accepted: its listeners run at once (a Worker has no
   * input gate). As on workerd, a `message` listener that throws gets its socket an `error` event and
   * ends the connection without a close.
   */
  private async workerSocketEvent(t: Trial, item: WireMessage): Promise<void> {
    const w = t.workerSockets;
    const s = w.sockets.get(item.conn)!;
    if (item.kind === "ws-ping") this.answerPing(t, w, s, item);
    const input = socketInput(item);
    if (input === null) return;
    const ws = w.wrappers.get(s.conn)!;
    const threw = await this.liveSocketDispatch(t, w, s, input);
    if (threw.length > 0 && input.kind === "ws-message") {
      t.worker.markClosed(s.conn);
      await this.endThrown(t, w, s, ws, threw[0]);
    }
    if (!w.sockets.has(s.conn)) t.socketEnded = true;
  }

  /** A live socket's listener threw `err`: its connection ends without a close, and it gets an `error` event. */
  private async endThrown(t: Trial, o: SocketOwner, s: SocketState, ws: TearWebSocket, err: unknown): Promise<void> {
    o.sockets.delete(s.conn);
    o.wrappers.delete(s.conn);
    ws.readyState = 3;
    if (s.closing !== true) this.sendFrom(t, o.name, { conn: s.conn, from: o.name, to: s.peer, kind: "reset", reason: errorMessage(err) });
    await this.liveCall(t, o, "webSocketError", ws, () => ws.errored(err));
  }

  /**
   * A frame or close on a live socket: its listeners run on the owner's runtime, as an object's
   * `webSocketMessage`/`webSocketClose` do, so the timers and fibers they start are the owner's
   * and go with its eviction; the platform answers a peer's clean close, and nothing answers a
   * reset. Returns what the listeners threw.
   */
  private async liveSocketDispatch(t: Trial, o: SocketOwner, s: SocketState, ev: SocketInput): Promise<unknown[]> {
    const ws = o.wrappers.get(s.conn);
    if (ws === undefined) return [];
    // Once the peer closed it, only the app's answer is left. What can still come is that the connection
    // was lost: the socket ends here, with no second event.
    if (s.unanswered === true) {
      o.sockets.delete(s.conn);
      o.wrappers.delete(s.conn);
      ws.readyState = 3;
      return [];
    }
    if (ev.kind === "ws-message") {
      const data = typeof ev.data === "string" ? { text: ev.data } : { bytes: Buffer.from(new Uint8Array(ev.data)).toString("base64") };
      return this.liveCall(t, o, "webSocketMessage", ws, () => ws.receive(data));
    }
    // The peer closed first: the socket stays the owner's while its listener runs, and the platform
    // answers for it if the listener doesn't (the handshake ends either way). A reply to the
    // owner's own close, and a lost connection (a reset, or 1006), end the socket here; nothing
    // answers either. A `halfOpen` one is left to the app, whenever it answers, unless its listener throws.
    const peerFirst = ev.wasClean && s.closing !== true;
    if (peerFirst && ws.halfOpen) s.unanswered = true;
    else if (peerFirst) s.answering = { code: ev.code, reason: ev.reason };
    else {
      o.sockets.delete(s.conn);
      ws.readyState = 3;
    }
    const threw = await this.liveCall(t, o, "webSocketClose", ws, () => ws.closed(ev.code, ev.reason, ev.wasClean, s.unanswered));
    if (s.answering !== undefined) this.answerClose(t, o, s, ws);
    else if (s.unanswered !== true) o.wrappers.delete(s.conn);
    else if (threw.length > 0) await this.endThrown(t, o, s, ws, threw[0]);
    return threw;
  }

  /**
   * A message for `node`'s own outbound connection. What a listener of a stub's WebSocket throws, or
   * rejects with later, fails the turn. Not once the app closed it: then a relay may pass on a
   * message to a client that left, which throws on workerd too, without harm. That's recorded, as
   * for a live socket.
   */
  private async wireDeliver(t: Trial, node: string, wire: Wire, item: WireMessage): Promise<void> {
    const sock = wire.sockets.get(item.conn);
    // The app may keep the socket, and with it this reporter, which mustn't keep a replaced wire.
    const { failures } = wire;
    if (sock !== undefined) {
      const name = item.kind === "ws-message" ? "webSocketMessage" : "webSocketClose";
      sock.end.reportListenerError =
        sock.closedBy === "app" ? (err) => t.events.push({ node, name: `${name}.failed`, tNs: t.clock.nowNs(), data: String(err) }) : (err) => failures.push(err);
    }
    await t.runtime.run(node, wire.deliver.bind(wire, item), t.clock.nowNs());
  }

  /**
   * Runs a live socket's EventTarget listeners on the owner's runtime. A throw is recorded as the
   * event's failure: a live socket has no `webSocketError` handler to hand it to. Bun reports a
   * throw from a listener outside `dispatchEvent`, so the socket keeps those and they're recorded
   * here too. The socket keeps this reporter after the call, so an async listener that rejects
   * later is still this event's failure. Returns what they threw.
   */
  private async liveCall(t: Trial, o: SocketOwner, name: string, ws: TearWebSocket, run: () => void): Promise<unknown[]> {
    const failed = (err: unknown) => t.events.push({ node: o.name, name: `${name}.failed`, tNs: t.clock.nowNs(), data: String(err) });
    const ran = await this.invoke<void>(() =>
      t.runtime.run(
        o.name,
        () => {
          ws.captureListenerErrors(failed);
          run();
        },
        t.clock.nowNs(),
      ),
    );
    follow(ran, () => {}, failed);
    const threw = ws.takeListenerErrors();
    for (const err of threw) failed(err);
    return threw;
  }

  /** Runs the node until it's quiet, delivering queued events through the gate as it opens. */
  private async settleNode(t: Trial, node: string): Promise<void> {
    const d = node === this.workerNode ? null : this.doNode(t, node);
    const max = this.opts.maxRounds ?? 1000;
    for (let round = 0; ; round++) {
      await t.runtime.run(node, () => undefined, t.clock.nowNs());
      if (d !== null && d.purge) {
        d.purge = false;
        t.runtime.purge?.(d.name);
      }
      const wire = d === null ? t.worker : d.wire;
      await wire.settleLocal();
      if (d !== null && d.failed !== null) {
        this.resetFailed(t, d, d.failed.err);
        continue;
      }
      if (d !== null && d.pendingCalls.size > 0) {
        await Promise.allSettled([...d.pendingCalls]);
        continue;
      }
      if (d !== null) this.releaseHeld(t, d, d.ops.length === 0 && !d.turn.open ? "quiet" : undefined);
      if (d !== null && (await this.goOnWithTimers(t, d))) continue;
      if (d !== null && d.turn.open && d.ops.length === 0) {
        endTurn(d);
        continue;
      }
      if (d !== null) {
        // The gate, not this order, keeps queued events out while a storage operation is in flight.
        if (gateOpen(d.gate) && d.inbox.length > 0) {
          const next = this.nextItem(d);
          if ("run" in next) next.run();
          else await this.dispatch(t, d, next);
          continue;
        }
        if (d.ops.length > 0) {
          this.runOp(t, d);
          continue;
        }
        if (d.io.length > 0) {
          d.io.shift()!.run();
          continue;
        }
      } else if (t.workerIo.length > 0) {
        t.workerIo.shift()!.run();
        continue;
      }
      if (!wire.busy && t.runtime.quiet(node).idle && (d === null || this.doQuiet(d))) {
        if (this.endOthers(t, node)) continue;
        if (d === null && this.maybeCut(t)) continue;
        return;
      }
      if (round >= max) throw new SystemFailure("no-quiet", `${node} didn't go quiet within ${max} rounds`);
    }
  }

  /** Settles the object (completing its storage operations) until `p` settles, or the object failed. */
  private async until<A>(t: Trial, d: DoNode, p: Promise<A>): Promise<A | undefined> {
    let out: { ok: true; value: A } | { ok: false; err: unknown } | null = null;
    p.then(
      (value) => (out = { ok: true, value }),
      (err: unknown) => (out = { ok: false, err }),
    );
    const max = this.opts.maxRounds ?? 1000;
    for (let round = 0; ; round++) {
      // Before the next operation: what the object wrote just before it failed is dropped.
      if (d.failed !== null) return undefined;
      if (d.ops.length > 0) this.runOp(t, d);
      else if (await this.goOnWithTimers(t, d)) continue;
      else if (d.turn.open) endTurn(d);
      else if (d.io.length > 0) d.io.shift()!.run();
      await t.runtime.run(d.name, () => undefined, t.clock.nowNs());
      await d.wire.settleLocal();
      if (out !== null) break;
      if (d.failed !== null) return undefined;
      const stuck = d.ops.length === 0 && d.io.length === 0 && !d.wire.busy && t.runtime.quiet(d.name).idle;
      if (stuck || round >= max) {
        throw new SystemFailure("no-quiet", `${d.name}'s constructor didn't finish at quiet: it waits on a timer or a peer`);
      }
    }
    const r = out as unknown as { ok: true; value: A } | { ok: false; err: unknown };
    if (!r.ok) throw r.err;
    return r.value;
  }

  /**
   * What goes next through the open gate: a queued event, or binding I/O completing. The platform
   * stream decides when two or more could (oldest first by default).
   */
  private nextItem(d: DoNode): GateEvent | IoItem {
    const items: (GateEvent | IoItem)[] = [...d.inbox, ...d.io].sort((a, b) => a.id - b.id);
    // One connection's frames and its close are ordered, so only its oldest queued event is offered:
    // the scheduler chooses among connections and other inputs, never within one connection.
    const firstOf = new Set<string>();
    const offered = items.filter((e) => {
      if (!("kind" in e) || (e.kind !== "ws-message" && e.kind !== "ws-close")) return true;
      if (firstOf.has(e.conn)) return false;
      firstOf.add(e.conn);
      return true;
    });
    const chosen = this.pickOf(d, offered);
    if ("run" in chosen) d.io.splice(d.io.indexOf(chosen), 1);
    else d.inbox.splice(d.inbox.indexOf(chosen), 1);
    return chosen;
  }

  private pickOf(d: DoNode, items: (GateEvent | IoItem)[]): GateEvent | IoItem {
    const chosen = d.scheduler.pick(items.map((e) => ({ id: String(e.id), label: e.label })));
    return items.find((e) => String(e.id) === chosen.id)!;
  }

  private async dispatch(t: Trial, d: DoNode, ev: GateEvent): Promise<void> {
    d.alarmFired = false;
    if (ev.kind === "ws-message" || ev.kind === "ws-close") {
      const s = d.sockets.get(ev.conn);
      if (s === undefined) return;
      await this.wake(t, d);
      if (s.live === true) {
        await this.liveSocketDispatch(t, d, s, ev);
        return;
      }
      if (s.unanswered === true) {
        // All that can come after the peer's close is that the connection was lost, which runs no handler.
        d.sockets.delete(s.conn);
        return;
      }
      const ws = this.socketFor(t, d, s);
      let after: (() => void) | undefined;
      if (ev.kind === "ws-close") {
        // The peer closed first: as on workerd, whatever the date, only the app answers. The peer waits
        // until it calls ws.close(), or until the object is evicted or reset.
        const peerFirst = s.closing !== true && ev.wasClean;
        TearWebSocket.closedByPeer(ws, peerFirst);
        d.store.removeSocket(s.conn);
        if (peerFirst) {
          s.unanswered = true;
          after = () => this.noteUnanswered(t, d, s);
        } else d.sockets.delete(s.conn);
      }
      await this.call(
        t,
        d,
        ev.kind === "ws-message" ? "webSocketMessage" : "webSocketClose",
        (inst) =>
          ev.kind === "ws-message"
            ? inst.kind === "effect"
              ? inst.wiring.webSocketMessage?.(ws, ev.data)
              : inst.object.webSocketMessage?.(ws, ev.data)
            : inst.kind === "effect"
              ? inst.wiring.webSocketClose?.(ws, ev.code, ev.reason, ev.wasClean)
              : inst.object.webSocketClose?.(ws, ev.code, ev.reason, ev.wasClean),
        after,
        ev.kind === "ws-message" ? ws : undefined,
      );
      // workerd stops listing it after the handler's first turn, even if the handler goes on.
      if (s.unanswered === true) s.unlisted = true;
      return;
    }
    await this.wake(t, d);
    const inst = d.instance!;
    const gen = d.generation;
    const now = t.clock.nowNs();
    if (ev.kind === "request") {
      const conn = ev.msg.conn;
      const signal = d.wire.accept(conn, ev.msg.from);
      if (ev.msg.kind === "ws-open") d.pendingWsUrls.set(conn, ev.msg.url);
      const request = toRequest(ev.msg, signal, ev.msg.cf === true, d.wire);
      if (ev.msg.cf === true) d.wire.markInbound(request);
      // T71: Workers RPC dispatch when called via stub.<method>(...args).
      const rpcMatch = ev.msg.kind === "request" ? /^http:\/\/do\.internal\/__tear_rpc\/(.+)$/.exec(ev.msg.url) : null;
      const respond = (res: Response): void => {
        if (gen === d.generation) d.wire.respond(conn, res);
      };
      const respondError = (err: unknown): void => {
        if (gen === d.generation) d.wire.respondError(conn, err);
      };
      /** Answers as the handler ends, so a timer that's due can't hold or fail the reply. */
      const answering = async (handler: () => Promise<Response>): Promise<Response> => {
        try {
          const res = await handler();
          respond(res);
          return res;
        } catch (err) {
          respondError(err);
          throw err;
        }
      };
      const ran = await this.invoke<Response>(() => {
        if (rpcMatch !== null) {
          d.calls.add(conn);
          const method = decodeURIComponent(rpcMatch[1]!);
          if (inst.kind === "effect") {
            return Promise.resolve({ done: false, result: Promise.reject(new TypeError(`Workers RPC is not supported on Effect-wired Durable Object '${d.className}'`)) });
          }
          if (RESERVED_RPC_METHODS.has(method)) {
            return Promise.resolve({ done: false, result: Promise.reject(new TypeError(`Cannot invoke reserved lifecycle method '${method}' via RPC on ${d.className}`)) });
          }
          return t.runtime.run(
            d.name,
            () => answering(async () => {
              const fn = inst.object[method];
              if (typeof fn !== "function") throw new TypeError(`${d.className} has no RPC method '${method}'`);
              const rawArgs = await request.text();
              const args = deserializeStructured(rawArgs) as unknown[];
              const value = await (fn as (...a: unknown[]) => unknown).apply(inst.object, args);
              return new Response(serializeStructured(value), { status: 200, headers: { "content-type": "application/json" } });
            }),
            now,
          );
        }
        return inst.kind === "effect"
          ? (t.runtime as EffectRuntimeAdapter).runEffect(d.name, inst.wiring.fetch(request).pipe(Effect.tap((res) => Effect.sync(() => respond(res))), Effect.provideContext(inst.context)), now)
          : t.runtime.run(d.name, () => answering(async () => {
              if (typeof inst.object.fetch !== "function") throw new Error(`${d.className} has no fetch handler`);
              return (await inst.object.fetch(request)) as Response;
            }), now);
      });
      follow(
        ran,
        respond,
        respondError,
      );
      return;
    }
    const row = d.store.alarm();
    // Queued at a closed gate, it may have been deleted or moved since: only the stored alarm, due, fires.
    if (row === null || row.alarmNs > now) return;
    if (!row.running) d.store.markRunning();
    const info: AlarmInfo = { retryCount: row.retries, isRetry: row.retries > 0 };
    t.events.push({ node: d.name, name: "alarm", tNs: now, ...(info.isRetry ? { data: info } : {}) });
    const ran = await this.invoke<void>(() =>
      inst.kind === "effect"
        ? (t.runtime as EffectRuntimeAdapter).runEffect(d.name, (inst.wiring.alarm?.(info) ?? Effect.void).pipe(Effect.provideContext(inst.context)), now)
        : t.runtime.run(d.name, () => inst.object.alarm?.(info) as void | Promise<void>, now),
    );
    follow(
      ran,
      () => {
        // When one waits at the gate, the stored alarm is that one, which this handler set.
        if (gen === d.generation && !d.alarmQueued()) d.store.finishAlarm();
      },
      (err) => {
        if (gen === d.generation) this.alarmFailed(t, d, err);
      },
    );
  }

  /**
   * Runs one of the object's other handlers (WebSocket events); a throw is recorded, not fatal.
   * `after` runs once the handler is done, whether it returned or threw.
   */
  private async call(t: Trial, d: DoNode, name: string, run: (inst: DoInstance) => unknown, after?: () => void, wsForError?: TearWebSocket): Promise<void> {
    const inst = d.instance!;
    const now = t.clock.nowNs();
    const ran = await this.invoke<unknown>(() =>
      inst.kind === "effect"
        ? (t.runtime as EffectRuntimeAdapter).runEffect(d.name, ((run(inst) as Effect.Effect<unknown, unknown, unknown> | undefined) ?? Effect.void).pipe(Effect.provideContext(inst.context)), now)
        : t.runtime.run(d.name, () => run(inst) as Promise<unknown>, now),
    );
    follow(
      ran,
      () => after?.(),
      (err) => {
        t.events.push({ node: d.name, name: `${name}.failed`, tNs: t.clock.nowNs(), data: String(err) });
        if (wsForError !== undefined && d.instance !== null) {
          const cur = d.instance;
          const hasErr = cur.kind === "effect" ? cur.wiring.webSocketError !== undefined : typeof cur.object.webSocketError === "function";
          if (hasErr) {
            const p = this.call(t, d, "webSocketError", (i) =>
              i.kind === "effect" ? i.wiring.webSocketError?.(wsForError, err) : i.object.webSocketError?.(wsForError, err),
            );
            d.pendingCalls.add(p);
            void p.finally(() => d.pendingCalls.delete(p));
          } else if (wsForError.conn !== null) {
            const s = d.sockets.get(wsForError.conn);
            if (s !== undefined && s.closing !== true && s.unanswered !== true) {
              s.closing = true;
              wsForError.readyState = 2;
              this.doSend(t, d, { conn: s.conn, from: d.name, to: s.peer, kind: "ws-close", code: 1011, reason: "Internal Error" });
            }
          }
        }
        after?.();
      },
    );
  }

  /**
   * `webSocketClose` is done and didn't close the socket, so the peer waits. That may be all a trial
   * shows of it, so an event names the peer's connection (the client's, when a Worker passes the socket on).
   */
  private noteUnanswered(t: Trial, d: DoNode, s: SocketState): void {
    if (d.sockets.get(s.conn) !== s) return;
    const conn = t.wsLinks.get(s.conn)?.conn ?? s.conn;
    t.events.push({
      node: d.name,
      name: "webSocketClose.unanswered",
      tNs: t.clock.nowNs(),
      data: `${conn} closed its WebSocket and webSocketClose didn't answer with ws.close(), so ${conn} waits until ${d.name} closes it, or is evicted or reset (1006)`,
    });
  }

  /**
   * Ends a live socket the peer closed first, once its `close` listeners are done (or the object was
   * reset while they ran): the platform's answering close goes out, unless a listener sent one, then
   * the socket is gone.
   */
  private answerClose(t: Trial, o: SocketOwner, s: SocketState, ws: TearWebSocket | null): void {
    if (o.sockets.get(s.conn) !== s || s.answering === undefined) return;
    if (s.closing !== true) {
      s.closing = true;
      this.sendFrom(t, o.name, { conn: s.conn, from: o.name, to: s.peer, kind: "ws-close", code: s.answering.code, reason: s.answering.reason });
    }
    s.answering = undefined;
    o.sockets.delete(s.conn);
    if (ws !== null) ws.readyState = 3;
    // A closed live pair and its listeners go now, not with the next eviction.
    o.wrappers.delete(s.conn);
  }

  /** Runs a handler; a failure that isn't tear's (the app threw) settles it as a rejection. */
  private async invoke<A>(run: () => Promise<Ran<A>>): Promise<Ran<A>> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof SystemFailure) throw err;
      return { done: false, result: Promise.reject(err) };
    }
  }

  /** An invocation of the Worker starts (it may make background work cuttable again once it ends). */
  private begin(t: Trial): void {
    t.inflight += 1;
    t.cutAsked = false;
  }

  private end(t: Trial): void {
    t.inflight -= 1;
  }

  private async workerRequest(t: Trial, msg: Extract<WireMessage, { kind: "request" | "ws-open" }>): Promise<void> {
    await this.isolate(t, "worker");
    const signal = t.worker.accept(msg.conn, msg.from);
    const request = toRequest(msg, signal, true);
    t.worker.markInbound(request);
    this.begin(t);
    let ran: Ran<Response>;
    try {
      ran = await t.runtime.run(this.workerNode, () => this.workerFetch(t, request), t.clock.nowNs());
    } catch (err) {
      this.end(t);
      if (err instanceof SystemFailure) throw err;
      t.worker.respondError(msg.conn, err);
      return;
    }
    const wire = t.worker;
    follow(
      ran,
      (res) => {
        this.end(t);
        if (msg.kind === "request" && res instanceof Response && webSocketOf(res) !== null) {
          // workerd's words.
          wire.respondError(msg.conn, new TypeError('Worker tried to return a WebSocket in a response to a request which did not contain the header "Upgrade: websocket".'));
        } else wire.respond(msg.conn, res);
      },
      (err) => {
        this.end(t);
        wire.respondError(msg.conn, err);
      },
    );
  }

  private handlers(t: Trial): {
    fetch?: (r: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
    queue?: (batch: unknown, env: unknown, ctx: unknown) => unknown;
    scheduled?: (event: { cron: string; scheduledTime: number; noRetry(): void }, env: unknown, ctx: unknown) => unknown;
  } {
    const mod = t.isolates.get("worker");
    if (mod === undefined) throw new SystemFailure("defect", "the Worker's isolate isn't loaded");
    const handler = mod["default"] as ReturnType<CloudflarePlatform["handlers"]> | undefined;
    return handler ?? {};
  }

  private executionContext(
    t: Trial,
    onPassThrough?: () => void,
  ): { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void; props: Record<string, never> } {
    return {
      waitUntil: (p) => {
        const tracked = Promise.resolve(p).then(
          () => undefined,
          () => undefined,
        );
        t.waitUntil.add(tracked);
        void tracked.then(() => t.waitUntil.delete(tracked));
      },
      passThroughOnException: () => {
        onPassThrough?.();
      },
      props: {},
    };
  }

  private workerFetch(t: Trial, request: Request): Promise<Response> | Response {
    const handler = this.handlers(t);
    if (typeof handler.fetch !== "function") throw new SystemFailure("defect", `${this.wrangler.main} has no default export with fetch`);
    let passThrough = false;
    const ctx = this.executionContext(t, () => {
      passThrough = true;
    });
    const fallback = () => new Response("passThroughOnException: origin unavailable", { status: 502, headers: { "x-tear-passthrough": "1" } });
    try {
      const out = handler.fetch(request, t.workerEnv, ctx);
      if (out instanceof Promise) {
        return out.catch((err) => {
          if (err instanceof SystemFailure) throw err;
          if (passThrough) return fallback();
          throw err;
        });
      }
      return out;
    } catch (err) {
      if (err instanceof SystemFailure) throw err;
      if (passThrough) return fallback();
      throw err;
    }
  }

  /**
   * Once every invocation of the Worker is done (responses sent, `waitUntil` work finished),
   * work still running is background work workerd may cut: the platform picks `keep` (the
   * default) or `cut` (its connections reset, its fibers and timers dropped). A WebSocket the Worker
   * accepted keeps its request running while it's open, and workerd always drops what that request
   * left as soon as the socket ends. tear doesn't know which request left what, so it waits for the
   * Worker's last socket, then cuts without a choice. Returns whether it cut.
   */
  private maybeCut(t: Trial): boolean {
    if (t.cutAsked || t.inflight > 0 || t.waitUntil.size > 0 || t.worker.serving > 0 || t.workerSockets.sockets.size > 0) return false;
    const ended = t.socketEnded;
    // On workerd the peer's answer to a close the Worker sent still gets there, so the cut waits for it.
    if (ended && [...t.worker.sockets.values()].some((s) => s.closedBy === "app")) return false;
    t.socketEnded = false;
    const background = (ended && t.worker.holdsSockets) || t.worker.waiting > 0 || t.worker.streaming > 0 || t.runtime.quiet(this.workerNode).nextTimerNs !== null;
    if (!background) return false;
    // A turn that already failed has nothing to choose, and a cut would lose the failure.
    this.raiseFailures(t);
    t.cutAsked = true;
    if (!ended) {
      const keep = String(t.workerNextId++);
      const cut = String(t.workerNextId++);
      const chosen = t.workerScheduler.pick([
        { id: keep, label: `keep ${this.workerNode}: background work` },
        { id: cut, label: `cut ${this.workerNode}: background work` },
      ]);
      if (chosen.id !== cut) return false;
    }
    t.worker.close(true, "cut");
    t.worker = this.newWire(t, this.workerNode);
    t.runtime.purge?.(this.workerNode);
    t.events.push({ node: this.workerNode, name: "background.cut", tNs: t.clock.nowNs() });
    return true;
  }

  // ---- Queues --------------------------------------------------------------------------------

  private consumer(queue: string) {
    return this.wrangler.queueConsumers.find((c) => c.queue === queue) ?? null;
  }

  private delayedPath(t: Trial): string {
    return join(t.req.dataDir, "queues", "delayed.json");
  }

  private saveDelayed(t: Trial): void {
    try {
      const dir = join(t.req.dataDir, "queues");
      mkdirSync(dir, { recursive: true });
      const delayed = t.delayed.map((x) => ({ dueNs: x.dueNs.toString(), queue: x.queue, from: x.from, envelopes: x.envelopes }));
      const pendingBatches = [...t.pendingBatches.entries()].map(([queue, b]) => ({
        queue,
        dueNs: b.dueNs.toString(),
        from: b.from,
        envelopes: b.envelopes,
      }));
      writeFileSync(this.delayedPath(t), JSON.stringify({ delayed, pendingBatches }), "utf8");
    } catch {
      // ignore if dataDir is read-only
    }
  }

  private loadDelayed(t: Trial): void {
    const p = this.delayedPath(t);
    if (!existsSync(p)) return;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as
        | { dueNs: string; queue: string; from: string; envelopes: Envelope[] }[]
        | {
            delayed?: { dueNs: string; queue: string; from: string; envelopes: Envelope[] }[];
            pendingBatches?: { queue: string; dueNs: string; from: string; envelopes: Envelope[] }[];
          };
      const delayed = Array.isArray(parsed) ? parsed : (parsed.delayed ?? []);
      t.delayed = delayed.map((x) => ({ dueNs: BigInt(x.dueNs), queue: x.queue, from: x.from, envelopes: x.envelopes }));
      t.pendingBatches.clear();
      if (!Array.isArray(parsed) && Array.isArray(parsed.pendingBatches)) {
        for (const b of parsed.pendingBatches) {
          t.pendingBatches.set(b.queue, { dueNs: BigInt(b.dueNs), from: b.from, envelopes: b.envelopes });
        }
      }
    } catch {
      t.delayed = [];
      t.pendingBatches.clear();
    }
  }

  private emitBatches(t: Trial, from: string, queue: string, envelopes: readonly Envelope[], maxBatchSize: number): void {
    for (let i = 0; i < envelopes.length; i += maxBatchSize) {
      const batch = envelopes.slice(i, i + maxBatchSize);
      t.out.push({ conn: `${from}/q${++t.qConn}`, from, to: this.workerNode, kind: "enqueue", queue, body: { text: JSON.stringify({ messages: batch }) } });
    }
  }

  /** Sends envelopes to the queue's consumer (the Worker), now or after a delay. */
  private enqueue(t: Trial, from: string, queue: string, envelopes: readonly Envelope[], delaySeconds: number): void {
    if (envelopes.length === 0) return;
    t.events.push({ node: from, name: "queue.sent", tNs: t.clock.nowNs(), data: { queue, ids: envelopes.map((e) => e.id) } });
    const c = this.consumer(queue);
    if (c === null) return; // No consumer on this host: the queue keeps them, nobody reads them.
    if (delaySeconds > 0) {
      t.delayed.push({ dueNs: t.clock.nowNs() + BigInt(Math.round(delaySeconds * 1000)) * 1_000_000n, queue, from, envelopes: [...envelopes] });
      this.saveDelayed(t);
      return;
    }
    if (c.maxBatchTimeout > 0) {
      let buf = t.pendingBatches.get(queue);
      if (buf === undefined) {
        buf = { dueNs: t.clock.nowNs() + BigInt(Math.round(c.maxBatchTimeout * 1000)) * 1_000_000n, from, envelopes: [] };
        t.pendingBatches.set(queue, buf);
      }
      buf.envelopes.push(...envelopes);
      while (buf.envelopes.length >= c.maxBatchSize) {
        const ready = buf.envelopes.splice(0, c.maxBatchSize);
        this.emitBatches(t, buf.from, queue, ready, c.maxBatchSize);
      }
      if (buf.envelopes.length === 0) t.pendingBatches.delete(queue);
      this.saveDelayed(t);
      return;
    }
    this.emitBatches(t, from, queue, envelopes, c.maxBatchSize);
  }

  private sendDelayed(t: Trial): void {
    const now = t.clock.nowNs();
    const due = t.delayed.filter((x) => x.dueNs <= now);
    if (due.length > 0) {
      t.delayed = t.delayed.filter((x) => x.dueNs > now);
      this.saveDelayed(t);
      for (const x of due) this.enqueue(t, x.from, x.queue, x.envelopes, 0);
    }
    let flushedBatch = false;
    for (const [queue, buf] of [...t.pendingBatches.entries()]) {
      if (buf.dueNs <= now) {
        t.pendingBatches.delete(queue);
        flushedBatch = true;
        const c = this.consumer(queue);
        if (c !== null && buf.envelopes.length > 0) this.emitBatches(t, buf.from, queue, buf.envelopes, c.maxBatchSize);
      }
    }
    if (flushedBatch) this.saveDelayed(t);
  }

  /** The model redelivers a queue's last acknowledged batch (at-least-once delivery). */
  private redeliver(t: Trial, queue: string): number {
    const acked = t.lastAcked.get(queue) ?? [];
    if (acked.length > 0) this.enqueue(t, this.workerNode, queue, acked.map((e) => ({ ...e, attempts: e.attempts + 1 })), 0);
    return acked.length;
  }

  /** A batch reaches the Worker's `queue()` handler; its outcome acknowledges or retries each message. */
  private async consume(t: Trial, msg: Extract<WireMessage, { kind: "enqueue" }>): Promise<void> {
    const c = this.consumer(msg.queue);
    if (c === null) throw new SystemFailure("defect", `${this.workerNode} got a batch of queue ${msg.queue}, which it doesn't consume`);
    await this.isolate(t, "worker");
    const handler = this.handlers(t);
    if (typeof handler.queue !== "function") throw new SystemFailure("defect", `${this.wrangler.main} consumes ${msg.queue} but its default export has no queue()`);
    const { messages } = JSON.parse("text" in msg.body ? msg.body.text : "") as { messages: Envelope[] };
    const { batch, outcome } = makeBatch(msg.queue, messages, c.retryDelay);
    t.events.push({ node: this.workerNode, name: "queue.delivered", tNs: t.clock.nowNs(), data: { queue: msg.queue, ids: messages.map((m) => m.id), attempts: messages.map((m) => m.attempts) } });
    this.begin(t);
    const done = (threw: boolean) => {
      this.end(t);
      const o = outcome(threw);
      if (o.acked.length > 0) {
        t.lastAcked.set(msg.queue, o.acked);
        t.events.push({ node: this.workerNode, name: "queue.acked", tNs: t.clock.nowNs(), data: { queue: msg.queue, ids: o.acked.map((e) => e.id) } });
      }
      for (const r of o.retried) {
        const next = { ...r.envelope, attempts: r.envelope.attempts + 1 };
        if (r.envelope.attempts > c.maxRetries) {
          t.events.push({ node: this.workerNode, name: "queue.dead", tNs: t.clock.nowNs(), data: { queue: msg.queue, id: r.envelope.id } });
          if (c.deadLetterQueue !== null) this.enqueue(t, this.workerNode, c.deadLetterQueue, [{ ...r.envelope, attempts: 1 }], 0);
          continue;
        }
        t.events.push({ node: this.workerNode, name: "queue.retried", tNs: t.clock.nowNs(), data: { queue: msg.queue, id: r.envelope.id } });
        this.enqueue(t, this.workerNode, msg.queue, [next], r.delaySeconds);
      }
    };
    let ran: Ran<unknown>;
    try {
      ran = await t.runtime.run(this.workerNode, () => handler.queue!(batch, t.workerEnv, this.executionContext(t)), t.clock.nowNs());
    } catch (err) {
      if (err instanceof SystemFailure) {
        this.end(t);
        throw err;
      }
      done(true);
      return;
    }
    follow(
      ran,
      () => done(false),
      () => done(true),
    );
  }

  /**
   * Traffic outside the system fails the request, whatever the app made of the rejected fetch;
   * and the output-gate check: a message that left ahead of a write that was then lost.
   */
  private raiseFailures(t: Trial): void {
    for (const wire of [t.worker, ...[...t.dos.values()].map((d) => d.wire)]) {
      // A listener may have thrown `undefined`.
      if (wire.failures.length > 0) throw wire.failures.splice(0)[0];
    }
    // A message stays tracked until its write is confirmed or lost: a transaction may roll back
    // turns after the message left.
    for (const [m, tag] of t.ungated) {
      const d = t.dos.get(tag.node);
      if (d !== undefined && d.lost.some(([a, b]) => tag.w >= a && tag.w <= b)) {
        t.ungated.delete(m);
        throw new SystemFailure(
          "defect",
          `output-gate violation: ${tag.node} sent a ${m.kind} on ${m.conn} to ${m.to} before its storage write was confirmed, and the write was lost`,
        );
      }
      if (d === undefined || tag.w <= d.writes.confirmed) t.ungated.delete(m);
    }
  }
}

type FireTimer = (node: string, fire: () => void, failed: (err: unknown) => void) => void;

/**
 * Has `fireTimer` fire each timer set on `h`. A node can wait for a promise of another's, and carry
 * on during that one's turn: a timer it sets then is still its own.
 */
function wrapTimers(h: NonNullable<ReturnType<typeof currentTimeHandler>>, node: string, fireTimer: FireTimer): void {
  const timer = h.timer.bind(h);
  const clear = h.clear.bind(h);
  /** Timers that are due and wait for the code of the one before, by id. They can still be cleared. */
  const due = new Map<unknown, ReturnType<typeof timer>>();
  h.timer = (kind, fn, delayMs, repeat, queue) => {
    const owner = runningNode.getStore() ?? node;
    let cleared = false;
    const fire = () => {
      due.delete(Number(handle));
      if (cleared) return;
      if (owner === node) fn();
      else runningNode.run(owner, fn);
    };
    const handle = timer(
      kind,
      () => {
        // As in workerd, a `MessageChannel` message is no timer: the code that waits for it is still running.
        if (kind === "macrotask") return fire();
        due.set(Number(handle), handle);
        fireTimer(owner, fire, (err) => h.onMicrotaskError?.(err));
      },
      delayMs,
      repeat,
      queue,
    );
    const close = handle.close.bind(handle);
    handle.close = () => {
      cleared = true;
      return close();
    };
    return handle;
  };
  h.clear = (id) => {
    if (clear(id)) return true;
    const handle = due.get(id);
    handle?.close();
    return handle !== undefined;
  };
}

/**
 * Wraps `EffectRuntimeAdapter` so `run` and `runEffect` swap `TEAR_SHM`'s active node slot and sync
 * the clock (#3), and `fireTimer` fires each of an object's timers.
 */
function wrapEffect(
  runtime: EffectRuntimeAdapter,
  shm: ShmSlots | null,
  slotOf: (node: string) => { key: string; seed: bigint },
  nowNsFn: () => bigint,
  fireTimer: FireTimer,
): EffectRuntimeAdapter {
  const bound = new WeakSet<object>();
  const bind = (node: string) => {
    const h = currentTimeHandler();
    if (h === null || h.mode !== "patch" || bound.has(h)) return;
    bound.add(h);
    wrapTimers(h, node, fireTimer);
  };
  return new Proxy(runtime, {
    get(target, key) {
      if (key === "run") {
        return async <A>(node: string, invoke: () => A | Promise<A>, nowNs: bigint) => {
          const slot = slotOf(node);
          shm?.enter(slot.key, slot.seed, nowNs);
          try {
            return await target.run(
              node,
              () => {
                bind(node);
                return invoke();
              },
              nowNs,
            );
          } finally {
            shm?.syncClock(nowNsFn());
            shm?.leave();
          }
        };
      }
      if (key === "runEffect") {
        return async (...[node, eff, nowNs, opts]: Parameters<EffectRuntimeAdapter["runEffect"]>) => {
          const slot = slotOf(node);
          shm?.enter(slot.key, slot.seed, nowNs);
          try {
            return await target.runEffect(node, Effect.suspend(() => (bind(node), eff)), nowNs, opts);
          } finally {
            shm?.syncClock(nowNsFn());
            shm?.leave();
          }
        };
      }
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

interface WireRouting {
  /** Makes `node` the one the patched globals serve, bound to its wire, outside any run (loading its module). */
  enterNode(node: string): void;
}

/**
 * `runtime` (`builtins()`, any runtime but `effect()`) with each node's patched globals going to
 * the node's current wire, as `effect()`'s `bindFetch` does: `fetch` to a node or fake service of
 * the system is a message, anywhere else it fails the request as `unhooked-traffic`, never
 * reaching the OS; and a refused way out (a socket, a process) fails the request too, even when
 * the app catches the error. The node's handler is bound as the node is entered, before the run
 * fires its due timers, and looks the wire up on every call, so it follows an eviction's new one.
 */
function routeToWires(
  runtime: RuntimeAdapter,
  wires: ReadonlyMap<string, Wire>,
  shm: ShmSlots | null,
  slotOf: (node: string) => { key: string; seed: bigint },
  nowNsFn: () => bigint,
  fireTimer: FireTimer,
): RuntimeAdapter & WireRouting {
  type Handler = NonNullable<ReturnType<typeof currentTimeHandler>> & { fetch?: typeof globalThis.fetch };
  const bound = new WeakSet<object>();
  const bind = (node: string) => {
    const h = currentTimeHandler() as Handler | null;
    if (h === null || h.mode !== "patch" || h.node !== node || bound.has(h)) return;
    bound.add(h);
    h.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const wire = wires.get(node);
      return wire === undefined ? Promise.reject(new SystemFailure("unhooked-traffic", `${node} has no connections to send on`)) : wire.fetch(input, init);
    }) as typeof globalThis.fetch;
    wrapTimers(h, node, fireTimer);
    h.escape = (e) => {
      wires.get(node)?.failures.push(new SystemFailure(e.kind, `${node}: ${e.api} ${e.site}: it escapes tear's network (only fetch reaches the system's nodes and fake services)`));
    };
  };
  const enter = (target: RuntimeAdapter, node: string) => {
    (target as { enter?: (node: string) => void }).enter?.(node);
    bind(node);
  };
  return new Proxy(runtime as RuntimeAdapter & WireRouting, {
    get(target, key) {
      if (key === "enterNode") return (node: string) => enter(target, node);
      if (key === "run") {
        return async <A>(node: string, invoke: () => A | Promise<A>, nowNs: bigint) => {
          enter(target, node);
          if (shm !== null) {
            const slot = slotOf(node);
            shm.enter(slot.key, slot.seed, nowNs);
          }
          try {
            return await target.run(
              node,
              () => {
                bind(node);
                return invoke();
              },
              nowNs,
            );
          } finally {
            shm?.syncClock(nowNsFn());
            shm?.leave();
          }
        };
      }
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** `item` as its socket's owner takes it, or null for a ping or pong (Cloudflare's API exposes neither). */
function socketInput(item: WireMessage): SocketInput | null {
  if (item.kind === "ws-message") return { kind: "ws-message", conn: item.conn, data: frameData(item.body) };
  if (item.kind === "ws-close") return { kind: "ws-close", conn: item.conn, code: item.code, reason: item.reason, wasClean: item.code !== 1006 };
  if (item.kind === "reset") return { kind: "ws-close", conn: item.conn, code: 1006, reason: "", wasClean: false };
  return null;
}

function follow<A>(ran: Ran<A>, ok: (a: A) => unknown, bad: (err: unknown) => unknown): void {
  if (ran.done) ok(ran.value);
  else ran.result.then(ok, bad);
}

/** A `cloudflare()` host: its platform, its runtime, its static node, and how to serve them. */
export interface CloudflareHost {
  readonly kind: "tear-cloudflare";
  readonly platform: () => CloudflarePlatform;
  /** The platform adapter itself (tests and in-process harnesses). */
  readonly adapter: CloudflarePlatform;
  readonly runtime: RuntimeAdapter;
  /** The static node (`worker`); Durable Object nodes are created on demand. */
  readonly nodes: readonly string[];
  /** Patterns of the Durable Object nodes it creates on demand: `do:<Class>/*` per bound class. */
  readonly dynamic: readonly string[];
  readonly preload?: readonly string[];
  serve(): Promise<void>;
}

/**
 * A Cloudflare Worker and its Durable Objects as one host (plan §14.5, §14.6).
 *
 * ```ts
 * export const edge = cloudflare({
 *   wrangler: "./wrangler.toml",
 *   runtime: effect(),
 *   durableObjects: { Inventory: { layer: (tear, state, env) => …, fetch: handle, alarm: expire } },
 *   observe: (node, cf) => node.startsWith("do:") ? { seats: cf.storageFile(node).sql\\`select * from seats\\` } : {},
 * })
 * ```
 */
export function cloudflare(opts: CloudflareOptions): CloudflareHost {
  const runtime = opts.runtime ?? builtins();
  const platform = new CloudflarePlatform(opts);
  let dynamic: string[] = [];
  try {
    dynamic = [...new Set(platform.wrangler.durableObjects.map((b) => `do:${b.className}/*`))];
  } catch {
    // A bad wrangler file or options fails each open() as a defect; the host can still be described.
  }
  return {
    kind: "tear-cloudflare",
    platform: () => platform,
    adapter: platform,
    runtime,
    nodes: [platform.workerNode],
    dynamic,
    // On every runtime: the Worker's static `import { randomUUID } from "node:crypto"` (or
    // `node:net`, `node:child_process`) binds the built-ins for good on first import, so they're
    // wrapped before anything loads: seeded on a patching runtime, watched on a pure one.
    preload: ["@tear/host/preload", "@tear/host/preload-builtins"],
    serve: () => serveSystem(platform, runtime),
  };
}
