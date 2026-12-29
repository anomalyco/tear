/**
 * The `js()` platform adapter (plan §14.2), thin per spike S1: a host with one node, whose
 * `fetch` to peers and fake services goes through tear's switch, whose `Bun.serve` handler is
 * the node's inbound side, and which fails on every other way out (`node:http`, raw sockets,
 * `WebSocket`, child processes) as `unhooked-traffic`.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, resolve } from "node:path";
import { type ActOutcome, type PlatformAdapter, type Ran, type RuntimeAdapter, SystemFailure, type VirtualClock } from "../system/contract.ts";
import { importApp } from "../system/preload.ts";
import { nodeLoader } from "../system/runtime-state.ts";
import { raw, rawMacrotask } from "../system/raw.ts";
import { isRing1Active } from "../system/tear-shm.ts";
import { thrownMessage } from "../system/thrown.ts";
import { type HeaderMap, type Message, type NodeInfo, type Schedule, type ScheduleLog, type SystemEvent, type SystemOpenRequest, type WireMessage, emptyLog } from "../system/protocol.ts";
import { serveSystem, SystemHostDispatcher } from "../system/dispatcher.ts";
import { headerMapOf, headerOf, webHeaders } from "../system/headers.ts";
import { NULL_BODY, bodyOf, bytesOf, concat } from "./body.ts";
import { fetchResetError } from "./http-reset.ts";
import { type InterceptTarget, installIntercept, uninstallIntercept } from "./intercept.ts";
import { type SpawnApi, currentNetTarget, isBunRuntime, trackLocalIo, withNetTarget, wrapWs } from "../system/hooks.ts";
import { type SpawnPort, type TrackedProcess, spawnThrough } from "./spawn.ts";
import { type BunRoute, bunRoutes, matchRoute, withCookies } from "./bun-routes.ts";
import { webFetch } from "./web-fetch.ts";
import { type HttpPort, TearHttpServer, clientRequest, incoming } from "./node-http.ts";
import { builtins } from "../builtins/runtime.ts";
import { nodeUpgrade } from "./node-upgrade.ts";
import {
  type BunWebSocketHandlers,
  type WsPort,
  type WsServerHost,
  WsServer,
  WsSocket,
  TearBunClientWebSocket,
  TearClientWebSocket,
  TearServerWebSocket,
  Topics,
  setWsServerHostLookup,
  wsServerHandlers,
} from "./ws.ts";

/** The JavaScript engine a `js()` host process runs on. */
export type JsEngine = "bun" | "node";

/** What a host's hooks get about the node and the trial. */
export interface JsContext {
  readonly node: string;
  /** Every peer's and fake service's base URL, by name (`{ server: "http://server.tear.test" }`). */
  readonly urls: Readonly<Record<string, string>>;
  readonly dataDir: string;
  /**
   * The directory every host of the system trial shares (`<trial>/shared`, the same path for all
   * of them): empty when the trial starts, kept across `env.restart`. Two clients and a server
   * working on one project put it here. Opened without one (outside a system), it's `dataDir`.
   */
  readonly sharedDir: string;
  /**
   * Where the host may write a recording of the trial (`tear test --record <DIR>` gives each host
   * `<DIR>/<host>`), kept across `env.restart`; `undefined` when tear isn't recording. Hand it to
   * `@tear/host/record`'s recorders, which do nothing without one.
   */
  readonly recordDir?: string;
  /** The planted bug this trial runs with, if any. */
  readonly bug: string | null;
  readonly seed: bigint;
  readonly restart: boolean;
  /** Requests this node sent that haven't had their response head (or a reset) yet. */
  readonly inFlight: number;
  /** Records a history event on the node, stamped with tear's clock. */
  emit(name: string, data?: unknown): void;
}

export interface JsOptions<App = unknown, Action = unknown, Snap = unknown, Name extends string = string> {
  /**
   * The engine the host process runs on: `"bun"` (the default) or `"node"`, real Node.js
   * (`TEAR_NODE`, else `node`), started with `--import @tear/host/node-loader` first.
   */
  engine?: JsEngine;
  /** The runtime adapter (default `builtins()`, for plain apps). */
  runtime?: RuntimeAdapter;
  /**
   * The node's name (default: the one node tear's `open` names for this host, named after its
   * key). A name that is definitely one literal is kept in the type, so `SnapshotsOf` keys the
   * snapshot by it; a name that may be `undefined` or is the broad `string` is not known
   * statically, so snapshots fall back to `unknown`.
   */
  node?: Name;
  /**
   * The app's entry module, by path or URL: imported after the hooks are installed, once per
   * trial (a fresh module instance each time, unless `keepModules`), so its `Bun.serve` is captured. Relative paths
   * resolve from the working directory; prefer `new URL("../app/server.ts", import.meta.url)`.
   */
  main?: string | URL;
  /**
   * Starts the app yourself (after `main`, if both are given; its module is the second
   * argument). Import app code dynamically in here, never statically in the host file.
   */
  start?: (ctx: JsContext, main: Record<string, unknown> | undefined) => App | Promise<App>;
  /**
   * Environment variables set before the app loads, and restored at close. `undefined` unsets
   * one the host process inherited.
   */
  env?: (ctx: JsContext) => Record<string, string | undefined>;
  /** Runs one model action against the app; its result is the action's reply. */
  act?: (app: App, action: Action, ctx: JsContext) => unknown;
  /** The node's snapshot. Observe only. */
  observe?: (app: App, ctx: JsContext) => Snap | Promise<Snap>;
  /**
   * Tears the app down when the trial closes (or a warm host re-opens): close its pools, files and
   * servers. It runs on the node, hooks still in place, before the app's modules are forgotten; if
   * it throws, the close fails with its error and the teardown still finishes.
   */
  stop?: (app: App, ctx: JsContext) => void | Promise<void>;
  /**
   * Modules the host process preloads before tear's own (`JS_PRELOAD`): a `URL`
   * (`new URL("./my-preload.ts", import.meta.url)`) is its file, and a relative path resolves like
   * tear's from the system file's directory. They run before tear captures the raw primitives, so they must
   * not start app work.
   */
  preload?: readonly (string | URL)[];
  /** An escape hatch for idleness the adapters can't see: `false` keeps the node not quiet. */
  quiet?: (app: App, ctx: JsContext) => boolean;
  /**
   * The HTTP adapter checks (plan §13.3), each on by default: a response sent twice on one
   * connection (`responseTwice`), a streamed response (SSE) the server closed without ending it
   * (`streamWithoutEnd`), and a request still unanswered when the node is observed while it waits
   * on nothing tear could deliver (`unansweredAtQuiet`; turn it off for long polls answered by
   * another node's traffic). `false` turns them all off.
   */
  checks?: false | { responseTwice?: boolean; streamWithoutEnd?: boolean; unansweredAtQuiet?: boolean };
  /**
   * The fake service (or peer) that runs the node's subprocesses. Given, `Bun.spawn` and
   * `node:child_process` `spawn`, `exec` and `execFile` become `POST http://<spawn>.tear.test/spawn`
   * requests through the switch (so `links` must let the node reach it), answered with the
   * process's output and exit; child PIDs count from 60000 each trial, and `process.kill` on one
   * (or on `-pid`, its process group) kills it through the switch. Synchronous spawns, `fork`
   * and spawns between turns still fail as `unhooked-traffic`. Default: every subprocess does.
   */
  spawn?: string;
  /**
   * How many trials one host process serves before tear stops it after its `close` and starts a
   * fresh one for the next trial: `1` for a new process every trial. For apps that can't load
   * their modules again and again in one process. A whole number >= 1; default: one warm process
   * for every trial.
   */
  maxTrials?: number;
  /**
   * Keep the app's modules loaded between the trials of a warm host process (default `false`: each
   * trial forgets every app module the last one loaded, so the whole graph evaluates afresh). Each
   * trial still runs the full lifecycle: `stop` at close, the hooks reinstalled, tear's clock, the
   * seeded randomness and child PIDs reset, and `start(ctx)` called with the new trial's `dataDir`,
   * `sharedDir` and `recordDir`. Only module top-level code runs once per process, so this is for
   * apps whose `start` builds all their state (a factory: `start: async (ctx) =>
   * (await import("../app/server.ts")).createServer(ctx)`): a `main` is imported once and isn't
   * evaluated again, so its top-level `Bun.serve` and module state don't come back in later trials.
   */
  keepModules?: boolean;
}

/** The HTTP adapter checks, by id. */
export type HttpCheck = "response-twice" | "stream-without-end" | "unanswered-at-quiet";

const CHECK_OPTION: Record<HttpCheck, "responseTwice" | "streamWithoutEnd" | "unansweredAtQuiet"> = {
  "response-twice": "responseTwice",
  "stream-without-end": "streamWithoutEnd",
  "unanswered-at-quiet": "unansweredAtQuiet",
};

type Slot = () => Message[];

interface ClientConn {
  readonly conn: string;
  readonly to: string;
  /** Whether it's a `HEAD` request: its response has no body, whatever the server sent. */
  readonly head: boolean;
  state: "waiting" | "streaming" | "closed";
  /** Whether the request went out (its body was read): only then does an abort send a reset. */
  sent(): boolean;
  /** Drops the body read in progress, if any. */
  forget?: () => void;
  resolve(res: Response): void;
  reject(err: unknown): void;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  detach?: () => void;
}

interface ServerConn {
  readonly conn: string;
  readonly peer: string;
  readonly abort: AbortController;
  state: "handling" | "responding" | "streaming" | "closed";
  status: number;
  headers: HeaderMap;
  parts: Uint8Array[];
  ended: boolean;
  error: unknown;
  failed: boolean;
  /** The stream-without-end check already ran on it. */
  checked?: boolean;
  reader?: { cancel(reason?: unknown): Promise<void> };
}

interface ServeOptions {
  fetch?: (this: unknown, req: Request, server: unknown) => Response | Promise<Response>;
  error?: (this: unknown, err: unknown) => Response | Promise<Response>;
  websocket?: BunWebSocketHandlers;
  routes?: object;
}

/** A captured `Bun.serve`. */
interface BunHandler {
  readonly kind: "bun";
  readonly options: ServeOptions;
  readonly routes: readonly BunRoute[];
  readonly server: object;
}

/** The node's inbound side: a captured `Bun.serve`, or a listening `node:http` server. */
type Handler =
  | BunHandler
  | { readonly kind: "node"; readonly server: TearHttpServer };

/** A `ws-open` being handled by the fetch handler, until it upgrades or answers. */
interface PendingUpgrade {
  readonly conn: string;
  readonly from: string;
  readonly protocols: readonly string[];
  upgraded: { data: unknown; protocol: string | null } | null;
  /** Reset by the peer (or its connection name reused) before the handler answered: its answer is dropped. */
  cancelled: boolean;
  /** Aborts the upgrade request's `signal` when it's cancelled. */
  readonly abort: AbortController;
}

const encoder = new TextEncoder();

/** How long (real time) a start-up may wait on module loading and other I/O tear can't see. */
const BOOT_TIMEOUT_MS = 10_000;
const BOOT_MAX_TURNS = 20_000;

/**
 * How long (real time) a start-up that waits on nothing but a virtual timer keeps being waited
 * for: a background timer (a heartbeat `main` armed) mustn't cut short a dynamic `import()` in
 * `start`, but a start-up that really sleeps on the virtual clock can only finish once tear
 * moves time, in a later turn.
 */
const BOOT_TIMER_GRACE_MS = 500;
const BOOT_TIMER_GRACE_TURNS = 2_000;

/** Where a trial's child PIDs start (`js({ spawn })`): above every host's virtual PID (10000..59999). */
const FIRST_CHILD_PID = 60000;

/** How long (real time) a request may wait on the app's `quiet` hook. */
const APP_QUIET_TIMEOUT_MS = 10_000;
const APP_QUIET_MAX_TURNS = 5_000;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `main` as an absolute path. */
function mainPath(main: string | URL): string {
  return main instanceof URL || main.startsWith("file:") ? fileURLToPath(main) : isAbsolute(main) ? main : resolve(main);
}

/**
 * Bun's module registry: in Bun it holds ESM modules as well as CommonJS ones, by path, so
 * deleting an entry makes the next import evaluate that module afresh.
 */
const moduleCache = createRequire(import.meta.url).cache as Record<string, unknown>;

/** tear's own sources: never reset with the app (their state is per process by design). */
const HOST_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Whether a module loaded during a trial belongs to the app, and is reset with it. */
function appModule(path: string): boolean {
  return !path.endsWith(".node") && !path.includes("/node_modules/") && !path.startsWith(HOST_SRC);
}

export class JsPlatform<App = unknown, Action = unknown, Snap = unknown> implements PlatformAdapter, InterceptTarget {
  readonly runtime: RuntimeAdapter;
  private node: string | null;
  private clock: VirtualClock | null = null;
  private opened: SystemOpenRequest | null = null;
  private routes: { name: string; base: URL }[] = [];
  private app: App | undefined;
  private started = false;
  private trial = 0;
  private handler: Handler | null = null;
  private readonly wsClients = new Map<string, TearClientWebSocket>();
  private readonly wsServers = new Map<string, TearServerWebSocket>();
  private readonly upgrades = new WeakMap<Request, PendingUpgrade>();
  /** Upgrades the fetch handler hasn't answered yet, by connection. */
  private readonly pendingUpgrades = new Map<string, PendingUpgrade>();
  private readonly pendingWsChecks = new Map<string, { server: WsServer; refuse: (reason: string) => void; cancel: (silent?: boolean) => void }>();
  private topics = new Topics();
  private wsShimServers: WsServer[] = [];
  private manualUpgrade: { upgrade: ReturnType<typeof nodeUpgrade>; accept: (selected: ReturnType<ReturnType<typeof nodeUpgrade>["choose"]>) => void } | null = null;
  /** Connections this node closed: messages crossing the close are dropped. */
  private readonly closedConns = new Set<string>();
  private checkFailures: SystemFailure[] = [];
  private readonly wsPort: WsPort;
  private readonly httpPort: HttpPort;
  private outbox: Slot[] = [];
  private events: SystemEvent[] = [];
  private escapes: SystemFailure[] = [];
  private readonly clientConns = new Map<string, ClientConn>();
  private readonly serverConns = new Map<string, ServerConn>();
  private nextConn = 0;
  private nextAct = 0;
  /** The next child PID (`js({ spawn })`): per node, from 60000 every trial (above every host's `process.pid`). */
  private nextPid = FIRST_CHILD_PID;
  /** Async subprocesses through the spawn service, when the host names one. */
  readonly spawn?: (api: SpawnApi, args: unknown[], destination: string) => unknown;
  /** Subprocesses still running, by PID: dropped at close, so none reaches the next trial. */
  private readonly processes = new Map<number, TrackedProcess>();
  /** PIDs of this trial's subprocesses that ended: `process.kill` on one is `ESRCH`. */
  private readonly exitedPids = new Set<number>();
  /** The module registry's keys before this trial loaded the app: what `close` keeps. */
  private moduleBaseline: Set<string> | null = null;
  /** Start-ups that failed after `open` replied: the request they failed in fails with them. */
  private lateFailures: unknown[] = [];
  /** Request bodies being read, so the request can go out. */
  private readonly bodies = new Set<{ what: string; fail(err: unknown): void }>();
  private savedEnv: [string, string | undefined][] = [];
  private readonly ctx: JsContext;

  readonly options: JsOptions<App, Action, Snap>;

  constructor(options: JsOptions<App, Action, Snap>) {
    this.options = options;
    if (options.keepModules === true && options.main !== undefined && options.start === undefined) {
      throw new Error(
        "js({ keepModules: true }) needs start: a main is imported once per process, so its top-level Bun.serve and state wouldn't come back after the first trial (build the app in start(ctx), or drop keepModules)",
      );
    }
    this.runtime = options.runtime ?? builtins();
    this.node = options.node ?? null;
    const self = this;
    this.wsPort = {
      node: () => this.nodeName(),
      send: (m) => this.send(m),
      fail: (err) => this.lateFailures.push(err),
    };
    this.httpPort = {
      fetch: (input, init) => this.fetch(input, init, false),
      routes: (url) => this.route(url) !== undefined,
      escape: (api, destination) => this.escape(api, destination),
      listen: (server) => this.captureNodeServer(server),
      unlisten: (server) => {
        if (this.handler?.kind === "node" && this.handler.server === server) this.handler = null;
      },
      check: (id, detail) => this.checkFailed(id as HttpCheck, detail),
      fail: (err) => this.lateFailures.push(err),
    };
    const service = options.spawn;
    if (service !== undefined) this.spawn = (api, args, destination) => this.spawnVia(service, api, args, destination);
    this.ctx = {
      get node() {
        return self.nodeName();
      },
      get urls() {
        return self.opened?.urls ?? {};
      },
      get dataDir() {
        return self.opened?.dataDir ?? "";
      },
      get sharedDir() {
        return self.opened?.sharedDir ?? self.opened?.dataDir ?? "";
      },
      get recordDir() {
        return self.opened?.recordDir;
      },
      get bug() {
        return self.opened?.bug ?? null;
      },
      get seed() {
        return self.opened?.seed ?? 0n;
      },
      get restart() {
        return self.opened?.restart ?? false;
      },
      get inFlight() {
        return self.inFlight();
      },
      emit(name: string, data?: unknown) {
        self.events.push({ node: self.nodeName(), name, tNs: self.now(), ...(data === undefined ? {} : { data }) });
      },
    };
  }

  /** The shared hook table's network target owner: this platform. */
  get owner(): object {
    return this;
  }

  /** The node this platform runs, once a trial named it. */
  currentNode(): string | null {
    return this.node;
  }

  /** The context the hooks get (live: `inFlight` reads the current count). */
  get context(): JsContext {
    return this.ctx;
  }

  /** The started app (the `start` result, else `main`'s module). */
  get appInstance(): App | undefined {
    return this.app;
  }

  /**
   * Requests this node sent that have no response yet. A request stops counting when its
   * `response` arrives: for a buffered body that's the whole response (it comes in one message),
   * for a streamed one (`stream: true`, an SSE connection) it's the head, so an open stream
   * never keeps the node in flight. Resets, aborts and failed bodies stop it counting too.
   */
  inFlight(): number {
    let n = 0;
    for (const c of this.clientConns.values()) if (c.state === "waiting") n++;
    for (const w of this.wsClients.values()) if (w.readyState === 0) n++;
    return n;
  }

  /** Streams this node has open, either way (an SSE connection or a WebSocket counts until it ends). */
  openStreams(): number {
    let n = 0;
    for (const c of this.clientConns.values()) if (c.state === "streaming") n++;
    for (const s of this.serverConns.values()) if (s.state === "streaming") n++;
    for (const w of this.wsClients.values()) if (w.readyState === 1 || w.readyState === 2) n++;
    for (const w of this.wsServers.values()) if (!w.closed) n++;
    return n;
  }

  private nodeName(): string {
    if (this.node === null) throw new Error("js(): the host has no node until tear opens a trial");
    return this.node;
  }

  private now(): bigint {
    if (this.clock === null) throw new Error("js(): no trial is open");
    return this.clock.nowNs();
  }

  nodes(): NodeInfo[] {
    return this.node === null ? [] : [{ name: this.node }];
  }

  async open(req: SystemOpenRequest, runtime: RuntimeAdapter, clock: VirtualClock): Promise<void> {
    if (runtime !== this.runtime) throw new Error("js(): opened with a runtime other than its own");
    if (this.opened !== null) {
      // Closing uninstalls the runtime: a warm re-open installs it again for this trial.
      await this.close();
      runtime.install(req.seed, clock);
    }
    if (this.options.node === undefined) {
      if (req.nodes.length !== 1) {
        throw new SystemFailure("unknown-node", `js() hosts one node; open names ${req.nodes.length} (${req.nodes.join(", ")})`);
      }
      this.node = req.nodes[0]!;
    }
    try {
      await this.openIn(req, clock);
    } catch (err) {
      // Self-cleaning: a failed open leaves no hooks, environment or target behind.
      await this.close().catch(() => {});
      throw err;
    }
  }

  private async openIn(req: SystemOpenRequest, clock: VirtualClock): Promise<void> {
    this.opened = req;
    this.clock = clock;
    this.trial += 1;
    this.exitedPids.clear();
    this.routes = Object.entries(req.urls).map(([name, url]) => ({ name, base: new URL(url) }));
    installIntercept(this);
    for (const [k, v] of Object.entries(this.options.env?.(this.ctx) ?? {})) {
      this.savedEnv.push([k, process.env[k]]);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const { main, start } = this.options;
    if (main === undefined && start === undefined) throw new Error("js() needs main or start");
    const trial = this.trial;
    this.moduleBaseline = new Set(Object.keys(moduleCache));
    const loader = nodeLoader();
    if (loader !== undefined) {
      // Node: app modules first resolved from here on load afresh, unless the host keeps them.
      loader.inTrial = true;
      loader.isolateTag = this.options.keepModules === true ? null : String(++loader.epoch);
    }
    await this.request(async () => {
      const ran = await this.run(async () => {
        const mod = main === undefined ? undefined : await importApp(mainPath(main), { track: false });
        const app = start === undefined ? (mod as App) : await start(this.ctx, mod);
        if (this.trial !== trial) return;
        this.app = app;
        this.started = true;
      });
      if (!ran.done) await this.boot(ran.result);
    });
  }

  /**
   * Waits out a start-up that isn't finished once the node is quiet. Loading modules (`main`, a
   * dynamic `import()` in `start`) is real I/O the runtime can't see, so while the start-up waits
   * on nothing tear knows about (no request in flight, no open stream, no timer), it's waiting on
   * that: let it finish, draining the node as it goes. Once it waits on tear (a request to a peer
   * at boot), it stays pending and finishes in a later turn.
   */
  private async boot(result: Promise<void>): Promise<void> {
    const state: { done: boolean; error: unknown; returned: boolean } = { done: false, error: undefined, returned: false };
    const trial = this.trial;
    const settled = result.then(
      () => void (state.done = true),
      (err: unknown) => {
        state.done = true;
        state.error = err;
        // Failed after open replied: fail the request it failed in (never swallowed).
        if (state.returned && this.trial === trial) this.lateFailures.push(err);
      },
    );
    const node = this.nodeName();
    const ring1 = isRing1Active();
    let timedOut = false;
    let bootTimer: ReturnType<typeof setTimeout> | undefined;
    const bootDeadline = ring1
      ? null
      : new Promise<void>((resolve) => {
          bootTimer = raw.setTimeout(() => {
            timedOut = true;
            resolve();
          }, BOOT_TIMEOUT_MS);
        });
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let graceExpired = false;
    const clearGrace = () => {
      if (graceTimer !== undefined) {
        raw.clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      graceExpired = false;
    };
    try {
      let turns = 0;
      let timerOnlyTurns = 0;
      while (!state.done) {
        if (this.inFlight() > 0 || this.openStreams() > 0) {
          state.returned = true;
          return;
        }
        const q = this.runtime.quiet(node);
        // Only treat the boot as waiting on a timer when local I/O (including importApp) is idle.
        if (q.idle && q.nextTimerNs !== null) {
          if (ring1) {
            if (++timerOnlyTurns > BOOT_TIMER_GRACE_TURNS) {
              state.returned = true;
              return;
            }
          } else {
            if (graceTimer === undefined) {
              graceTimer = raw.setTimeout(() => {
                graceExpired = true;
              }, BOOT_TIMER_GRACE_MS);
            }
            if (graceExpired) {
              state.returned = true;
              return;
            }
          }
        } else {
          timerOnlyTurns = 0;
          clearGrace();
        }
        if (timedOut || (ring1 && turns >= BOOT_MAX_TURNS)) {
          throw new SystemFailure(
            "defect",
            ring1
              ? `js(): node ${node}'s start-up didn't finish after ${BOOT_MAX_TURNS} macrotask turns and waits on nothing tear sees`
              : `js(): node ${node}'s start-up didn't finish in ${BOOT_TIMEOUT_MS} ms and waits on nothing tear sees`,
          );
        }
        turns++;
        if (bootDeadline !== null) await Promise.race([settled, rawMacrotask(), bootDeadline]);
        else await Promise.race([settled, rawMacrotask()]);
        await this.poll();
      }
    } finally {
      if (bootTimer !== undefined) raw.clearTimeout(bootTimer);
      clearGrace();
    }
    if (state.error !== undefined) throw state.error;
  }

  async act(node: string, action: unknown, _schedule: Schedule | undefined): Promise<ActOutcome> {
    this.check(node);
    const run = this.options.act;
    if (run === undefined) throw new SystemFailure("defect", `js(): host ${node} has no act`);
    if (!this.started) throw new SystemFailure("defect", `js(): node ${node}'s app hasn't finished starting`);
    return this.request(async (): Promise<ActOutcome> => {
      const ran = await this.run(() => run(this.app as App, action as Action, this.ctx));
      if (ran.done) return { kind: "done", result: ran.value };
      // Handled now: if the request fails below, the act fails, and its result must not surface.
      ran.result.catch(() => {});
      return { kind: "pending", id: `${node}/act-${this.nextAct++}`, settled: ran.result };
    });
  }

  async deliver(node: string, item: WireMessage | "timers", _schedule: Schedule | undefined): Promise<void> {
    this.check(node);
    await this.request(async () => {
      if (item === "timers") {
        await this.run(() => undefined);
      } else if (item.kind === "request") {
        await this.cancelUpgrade(item.conn);
        await this.inbound(item);
      } else if (item.kind === "ws-open") {
        await this.cancelUpgrade(item.conn);
        await this.inboundWs(item);
      } else if ((item.kind === "reset" || item.kind === "ws-close") && this.pendingWsChecks.has(item.conn)) {
        this.closedConns.add(item.conn);
        await this.cancelUpgrade(item.conn);
      } else if (item.kind === "reset" && this.pendingUpgrades.has(item.conn)) {
        // The peer went away (a restart's cut) while the fetch handler was deciding: drop its answer.
        await this.cancelUpgrade(item.conn);
      } else {
        const client = this.clientConns.get(item.conn);
        const server = this.serverConns.get(item.conn);
        const wsClient = this.wsClients.get(item.conn);
        const wsServer = this.wsServers.get(item.conn);
        if (client !== undefined) await this.run(() => this.toClient(client, item));
        else if (server !== undefined) await this.run(() => this.toServer(server, item));
        else if (wsClient !== undefined) await this.run(() => this.toWsClient(wsClient, item));
        else if (wsServer !== undefined) await this.run(() => this.toWsServer(wsServer, item));
        else if (item.kind !== "reset" && !this.closedConns.has(item.conn)) {
          throw new SystemFailure("protocol", `node ${node} has no connection ${item.conn} for a ${item.kind}`);
        }
      }
    });
  }

  async observe(node: string): Promise<unknown> {
    this.check(node);
    const observe = this.options.observe;
    if (observe === undefined) {
      this.takeOutOfTurn();
      this.checkUnanswered();
      return null;
    }
    return this.request(async () => {
      this.checkUnanswered();
      const ran = await this.run(() => observe(this.app as App, this.ctx), { observe: true });
      if (!ran.done) {
        ran.result.catch(() => {});
        throw new SystemFailure("defect", `js(): observe on ${node} didn't finish once the node was quiet (it waits on something)`);
      }
      return ran.value;
    }, { observe: true });
  }

  quiet(node: string): boolean {
    if (node !== this.node) return true;
    const quiet = this.options.quiet;
    return quiet === undefined || !this.started ? true : quiet(this.app as App, this.ctx);
  }

  evict(node: string): void {
    throw new SystemFailure("protocol", `js() nodes can't be evicted (${node})`);
  }

  async close(): Promise<void> {
    let failure: unknown;
    try {
      await this.stopApp();
    } catch (err) {
      failure = err;
    } finally {
      this.teardown();
    }
    if (failure !== undefined) throw failure;
  }

  /**
   * Runs the host's `stop` on the app this trial started, once, on the node (a teardown that
   * waits on something tear would have to deliver isn't waited for). Traffic left over from
   * between turns fails it too.
   */
  private async stopApp(): Promise<void> {
    const stop = this.options.stop;
    const started = this.started;
    this.started = false;
    let failure: unknown;
    if (this.opened !== null && stop !== undefined && started) {
      // Observe-only, so a timer already due (an unref'd one tear moved time past) doesn't fire
      // before `stop` can clear it. A failure the node had pending (an unhandled rejection) is
      // reported, and `stop` still runs after it.
      let invoked = false;
      for (let attempt = 0; attempt < 2 && !invoked; attempt++) {
        try {
          const ran = await this.run(
            () => {
              invoked = true;
              return stop(this.app as App, this.ctx);
            },
            { observe: true },
          );
          if (!ran.done) ran.result.catch(() => {});
        } catch (err) {
          failure ??= err;
        }
      }
    }
    // Like a request: an escape is reported over the error it led to.
    this.takeOutOfTurn();
    if (failure === undefined) return;
    if (failure instanceof SystemFailure) throw failure;
    throw new SystemFailure("defect", `js(): stop on node ${this.nodeName()} failed: ${thrownMessage(failure)}`, { cause: failure });
  }

  /** Fails with traffic the node started while no request of its own ran, if any. */
  private takeOutOfTurn(): void {
    const escape = this.escapes[0];
    this.escapes = [];
    if (escape !== undefined) throw escape;
  }

  private teardown(): void {
    // First, while the hooks still clear the processes' virtual timers.
    for (const p of [...this.processes.values()]) p.drop();
    this.processes.clear();
    this.exitedPids.clear();
    uninstallIntercept(this);
    for (const [k, v] of this.savedEnv.reverse()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    this.savedEnv = [];
    for (const c of this.clientConns.values()) c.detach?.();
    this.clientConns.clear();
    for (const w of this.wsClients.values()) w.drop();
    for (const w of this.wsServers.values()) w.drop();
    this.wsClients.clear();
    this.wsServers.clear();
    // Silently: the app's code doesn't run once the trial is over, so no abort listener either.
    for (const p of this.pendingUpgrades.values()) p.cancelled = true;
    this.pendingUpgrades.clear();
    for (const pending of this.pendingWsChecks.values()) pending.cancel(true);
    this.pendingWsChecks.clear();
    this.manualUpgrade = null;
    this.topics = new Topics();
    this.wsShimServers = [];
    this.closedConns.clear();
    this.checkFailures = [];
    this.bodies.clear();
    for (const s of this.serverConns.values()) s.state = "closed";
    this.serverConns.clear();
    this.outbox = [];
    this.events = [];
    this.escapes = [];
    this.handler = null;
    this.app = undefined;
    this.started = false;
    this.nextConn = 0;
    this.nextAct = 0;
    this.nextPid = FIRST_CHILD_PID;
    this.lateFailures = [];
    this.resetModules();
    const loader = nodeLoader();
    if (loader !== undefined) {
      loader.inTrial = false;
      loader.isolateTag = null;
    }
    this.opened = null;
    this.clock = null;
    this.routes = [];
    if (this.options.node === undefined) this.node = null;
    (this.runtime as { uninstall?: () => void }).uninstall?.();
  }

  /**
   * Never throws (the dispatcher drains after the request, outside its error handling): every
   * request body was read, or its request failed, before the request that sent it returned.
   */
  drainOut(): Message[] {
    const out: Message[] = [];
    // Slots are filled as late as possible: a request's body or a response's first chunks
    // finish reading while the node drains, but keep the place they were sent in.
    const slots = this.outbox;
    this.outbox = [];
    for (const slot of slots) out.push(...slot());
    // Each open stream's writes this turn, merged into one chunk, after everything else.
    for (const s of this.serverConns.values()) if (s.state === "streaming") out.push(...this.flushStream(s));
    return out;
  }

  drainEvents(): SystemEvent[] {
    const e = this.events;
    this.events = [];
    return e;
  }

  drainNodes(): NodeInfo[] {
    return [];
  }

  drainDecisions(_node: string): ScheduleLog {
    return emptyLog();
  }

  /**
   * Forgets every app module this trial loaded (`main`, what it imports, what `start` imported),
   * so the next trial on this warm host evaluates the whole graph afresh. tear's own modules,
   * `node_modules` and native addons stay; with `keepModules`, so does everything else.
   */
  private resetModules(): void {
    const baseline = this.moduleBaseline;
    this.moduleBaseline = null;
    if (baseline === null || this.options.keepModules === true) return;
    for (const key of Object.keys(moduleCache)) if (!baseline.has(key) && appModule(key)) delete moduleCache[key];
  }

  // -------------------------------------------------------------------------------------------
  // Interception

  escape(api: string, destination: string): SystemFailure {
    const node = this.node ?? "(no node)";
    const allowed = this.routes.map((r) => r.base.origin).join(", ") || "none";
    const err = new SystemFailure(
      "unhooked-traffic",
      `${node}: ${api} to ${destination} escapes tear's network (this host hooks fetch to ${allowed} and Bun.serve)`,
    );
    this.escapes.push(err);
    return err;
  }

  outOfTurn(api: string, destination: string): SystemFailure {
    const err = new SystemFailure(
      "unhooked-traffic",
      `${this.node ?? "(no node)"}: outbound ${api} to ${destination} while no turn is active (the app's code ran between tear's requests, a leaked callback or a late import): tear refuses it rather than let it reach the real network`,
    );
    this.escapes.push(err);
    return err;
  }

  /** `web` is the global `fetch`; without it, the peer's answer comes back as it was sent. */
  fetch(input: Request | string | URL, init: RequestInit | undefined, web = true): Promise<Response> {
    let req: Request;
    try {
      req = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    } catch (err) {
      return Promise.reject(err);
    }
    // T34: data: and blob: URLs are pure in-memory decodings with no network traffic.
    if (req.url.startsWith("data:") || req.url.startsWith("blob:")) {
      return trackLocalIo(raw.fetch(req));
    }
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const blob = init?.body instanceof Blob ? init.body : null;
    if (!web) return this.exchange(req, signal, blob);
    const decompress = (init as { decompress?: boolean } | undefined)?.decompress !== false || process.versions["bun"] === undefined;
    return webFetch(req, decompress, (hop, onBody) => this.exchange(hop, signal, hop === req ? blob : null, onBody));
  }

  /** One request and its response. `blob` is the request's body, if it was given one. */
  private exchange(req: Request, signal: AbortSignal | undefined, blob: Blob | null, onBody?: (body: Uint8Array | null) => void): Promise<Response> {
    const route = this.route(req.url);
    if (route === undefined) return Promise.reject(this.escape("fetch", `${req.method} ${req.url}`));
    if (signal?.aborted) return Promise.reject(signal.reason);
    const node = this.nodeName();
    const conn = `${node}/${this.nextConn++}`;
    const entry: { msg: Message | null } = { msg: null };
    // Empty until the body is read; a request whose body never is fails before the reply.
    this.outbox.push(() => (entry.msg === null ? [] : [entry.msg]));
    const headers = headerMapOf(req.headers);
    const finish = (body: Uint8Array | null) => {
      onBody?.(body);
      entry.msg = {
        conn,
        from: node,
        to: route.name,
        kind: "request",
        method: req.method,
        url: req.url,
        headers,
        body: body === null || body.length === 0 ? null : bodyOf(body),
      };
    };
    let c!: ClientConn;
    const response = new Promise<Response>((resolve, reject) => {
      c = { conn, to: route.name, head: req.method === "HEAD", state: "waiting", resolve, reject, sent: () => entry.msg !== null };
    });
    this.clientConns.set(conn, c);
    if (signal !== undefined && signal !== null) {
      const onAbort = () => this.abortClient(c, signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      c.detach = () => signal.removeEventListener("abort", onAbort);
    }
    if (req.body === null) {
      finish(null);
    } else {
      const pending = { what: `${req.method} ${req.url}`, fail: (err: unknown) => this.failRequest(c, err) };
      this.bodies.add(pending);
      c.forget = () => this.bodies.delete(pending);
      // A `Blob` body (`Bun.file`) is read natively, past the patched readers: it's the node's
      // local I/O, which the runtime waits for. A stream body stays untracked, so one that never
      // ends fails the request instead of holding the node.
      (blob === null ? req.arrayBuffer() : trackLocalIo(Blob.prototype.arrayBuffer.call(blob))).then(
        (b) => {
          this.bodies.delete(pending);
          if (c.state !== "closed") finish(new Uint8Array(b));
        },
        (err: unknown) => {
          this.bodies.delete(pending);
          pending.fail(err);
        },
      );
    }
    return response;
  }

  /** `process.kill` on one of this trial's subprocesses (`pid` or `-pid`); `false` for any other PID. */
  killProcess(pid: number, name: string | null): boolean {
    const target = Math.abs(pid);
    const p = this.processes.get(target);
    if (p !== undefined) {
      if (name !== null) p.kill(name);
      return true;
    }
    if (this.exitedPids.has(target)) {
      throw Object.assign(new Error(`kill ESRCH ${pid}`), { code: "ESRCH", errno: -3, syscall: "kill" });
    }
    return false;
  }

  /** A subprocess as a request to `service`'s `/spawn`; an escape when the system has no such node or service. */
  private spawnVia(service: string, api: SpawnApi, args: unknown[], destination: string): unknown {
    const base = this.opened?.urls[service] ?? `http://${service}.tear.test`;
    const url = `${base.replace(/\/$/, "")}/spawn`;
    if (this.route(url) === undefined) {
      throw this.escape(api, `${destination} (its spawn service ${JSON.stringify(service)} is no node or service of the system)`);
    }
    const port: SpawnPort = {
      url,
      pid: () => this.nextPid++,
      fetch: (input, init) => this.fetch(input, init, false),
      fail: (err) => this.lateFailures.push(err),
      track: (p) => {
        this.processes.set(p.pid, p);
        return () => {
          if (this.processes.get(p.pid) !== p) return;
          this.processes.delete(p.pid);
          this.exitedPids.add(p.pid);
        };
      },
    };
    return spawnThrough(port, api, args);
  }

  /** A request that never went out: its fetch rejects, and it no longer counts as in flight. */
  private failRequest(c: ClientConn, err: unknown): void {
    if (c.state === "closed") return;
    c.state = "closed";
    c.detach?.();
    this.clientConns.delete(c.conn);
    c.reject(err);
  }

  /** The route a URL goes to: a peer or fake service whose base it's under (`ws:` as `http:`). */
  route(url: string): { name: string; base: URL } | undefined {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return undefined;
    }
    if (u.protocol === "ws:") u.protocol = "http:";
    else if (u.protocol === "wss:") u.protocol = "https:";
    return this.routes.find((r) => {
      if (r.base.origin !== u.origin) return false;
      const base = r.base.pathname.replace(/\/$/, "");
      return base === "" || u.pathname === base || u.pathname.startsWith(`${base}/`);
    });
  }

  /** What `Bun.serve(next)` sets, or `reload(next)`, which keeps the `old` routes and `fetch` it doesn't replace. */
  private bunHandler(next: ServeOptions, server: object, old?: BunHandler): BunHandler {
    const options = old === undefined ? next : { ...old.options, ...next, fetch: next.fetch ?? old.options.fetch };
    const routes =
      old !== undefined && next.routes === undefined
        ? old.routes
        : bunRoutes(next.routes ?? {}, (path) =>
            this.escape("Bun.serve routes", `${this.nodeName()}'s ${path} (only a Response, a handler or false is hooked: handle this path in fetch instead)`),
          );
    if (typeof options.fetch !== "function" && routes.every((r) => r.answer === false)) throw new TypeError("Bun.serve() needs either routes or a fetch handler");
    return { kind: "bun", options, routes, server };
  }

  /** The app's answer to `req`: from the route that matches, as in Bun, else from `fetch`. */
  private answer({ options, routes, server }: BunHandler, req: Request, upgrade = false): unknown {
    const handler = matchRoute(routes, req, upgrade) || options.fetch;
    return handler ? handler.call(server, req, server) : new Response(null, { status: 404 });
  }

  captureServe(options: unknown): unknown {
    const node = this.nodeName();
    const o = (options ?? {}) as ServeOptions;
    if (this.handler !== null) throw new Error(`js(): node ${node} called Bun.serve twice`);
    const base = new URL(this.opened?.urls[node] ?? `http://${node}.tear.test`);
    const self = this;
    const server = {
      port: 0,
      hostname: base.hostname,
      url: base,
      id: node,
      development: false,
      pendingRequests: 0,
      get pendingWebSockets() {
        return self.wsServers.size;
      },
      stop(_closeActive?: boolean) {
        if (self.handler?.server === server) self.handler = null;
        return Promise.resolve();
      },
      reload(next: ServeOptions) {
        if (self.handler?.server === server) self.handler = current = self.bunHandler(next, server, current);
        return server;
      },
      requestIP: () => null,
      timeout: () => {},
      /** The stand-in `server.upgrade()`: accepts the `ws-open` this request carries. */
      upgrade(req: Request, opts: { data?: unknown; headers?: ConstructorParameters<typeof Headers>[0] } = {}) {
        const pending = self.upgrades.get(req);
        if (pending === undefined || pending.cancelled || pending.upgraded !== null) return false;
        if ((self.handler as { options: ServeOptions } | null)?.options.websocket === undefined) {
          throw new TypeError("server.upgrade() needs Bun.serve's websocket handlers");
        }
        const chosen = new Headers(opts.headers).get("sec-websocket-protocol");
        pending.upgraded = { data: opts.data, protocol: chosen ?? (pending.protocols.length > 0 ? pending.protocols[0]! : null) };
        return true;
      },
      publish: (topic: string, data: string | ArrayBufferView | ArrayBuffer) => self.topics.publish(topic, data, null),
      subscriberCount: (topic: string) => self.topics.count(topic),
      ref() {},
      unref() {},
      fetch(req: Request) {
        const { fetch } = current.options;
        if (!fetch) throw new Error("fetch() requires the server to have a fetch handler");
        return fetch.call(server, req, server);
      },
      [Symbol.dispose]() {
        void server.stop();
      },
    };
    let current = this.bunHandler(o, server);
    this.handler = current;
    return server;
  }

  /** `node:http(s)` `request`/`get` in-band. */
  httpRequest(module: "node:http" | "node:https", get: boolean, args: unknown[]): unknown {
    return clientRequest(this.httpPort, module, get, args);
  }

  /** `node:http(s)` `createServer`: a stand-in whose `listen` makes it the node's inbound side. */
  httpServer(module: "node:http" | "node:https", args: unknown[]): unknown {
    return new TearHttpServer(this.httpPort, module, args);
  }

  private captureNodeServer(server: TearHttpServer): void {
    const node = this.nodeName();
    if (this.handler !== null && this.handler.server !== server) throw new Error(`js(): node ${node} listens twice (Bun.serve or listen)`);
    this.handler = { kind: "node", server };
  }

  /** `new WebSocket(url, protocols)` in-band, or an escape for a destination outside the system. */
  webSocket(url: string, protocols: string[]): object {
    const route = this.route(url);
    if (route === undefined || !/^wss?:/.test(url)) throw this.escape("WebSocket", url);
    const conn = `${this.nodeName()}/${this.nextConn++}`;
    // The configured engine's default; without one, that of the runtime this host runs on.
    const engine = this.options.engine ?? (isBunRuntime ? "bun" : "node");
    const ws =
      engine === "node"
        ? new TearClientWebSocket(this.wsPort, conn, route.name, url, protocols, "blob")
        : new TearBunClientWebSocket(this.wsPort, conn, route.name, url, protocols, "nodebuffer");
    this.wsClients.set(conn, ws);
    return ws;
  }

  /** The `ws` package's `WebSocketServer`, as the shim. */
  wsServer(args: unknown[]): object {
    return new WsServer(args[0] as ConstructorParameters<typeof WsServer>[0], args[1] as (() => void) | undefined);
  }

  /** The `ws` package's `WebSocket` client, as the shim over the in-band `WebSocket`. */
  wsClient(args: unknown[]): object {
    return new WsSocket(args[0] as string, args[1] as string | string[] | undefined);
  }

  captureWsServer(server: WsServer): void {
    if (server.options.verifyClient && typeof server.options.verifyClient !== "function") throw this.refuseCheck("verifyClient");
    this.wsShimServers.push(server);
  }

  releaseWsServer(server: WsServer): void {
    this.wsShimServers = this.wsShimServers.filter((s) => s !== server);
    for (const [conn, pending] of this.pendingWsChecks) {
      if (pending.server !== server) continue;
      this.pendingWsChecks.delete(conn);
      pending.refuse(`${this.nodeName()} closed during verification`);
    }
  }

  handleWsUpgrade(server: WsServer, args: unknown[]): void {
    if (this.manualUpgrade === null) throw this.refuseCheck("handleUpgrade() outside an active noServer upgrade");
    if (!server.options.noServer || !this.wsShimServers.includes(server)) this.manualUpgrade.upgrade.invalidate("handleUpgrade() on an unavailable noServer WebSocketServer");
    this.manualUpgrade.accept(this.manualUpgrade.upgrade.choose(server, args));
  }

  refuseCheck(check: string): SystemFailure {
    return this.escape("ws WebSocketServer", `${this.nodeName()}'s ${check} (not hooked: it would never check a client)`);
  }

  // -------------------------------------------------------------------------------------------
  // Internals

  private check(node: string): void {
    if (this.opened === null) throw new SystemFailure("not-open", "js(): no trial is open");
    if (node !== this.node) throw new SystemFailure("unknown-node", `js(): this host's node is ${this.node}, not ${node}`);
  }

  /**
   * Runs app code on the node, with this platform as the network target for exactly as long:
   * between its requests the target is cleared, so a sibling host in the same process (an
   * `effectHost`) never sends through this one or has its escapes reported here. An observation
   * uses the runtime's observe-only run where it has one (it fires no timer already due).
   */
  private run<A>(invoke: () => A | Promise<A>, opts: { observe?: boolean } = {}): Promise<Ran<A>> {
    const rt = this.runtime as RuntimeAdapter & { observe?: <B>(node: string, invoke: () => B | Promise<B>, nowNs: bigint) => Promise<Ran<B>> };
    const node = this.nodeName();
    return withNetTarget(this, () =>
      opts.observe === true && rt.observe !== undefined ? rt.observe(node, invoke, this.now()) : rt.run(node, invoke, this.now()),
    );
  }

  /**
   * Drains the node without running app code, for the loops that wait on wall-clock time (start-up,
   * the app's `quiet` hook): on a runtime with `poll` it starts no task, so how many times a loop
   * polls never shifts the app's task ids.
   */
  private poll(): Promise<unknown> {
    const rt = this.runtime as RuntimeAdapter & { poll?: (node: string, nowNs: bigint) => Promise<void> };
    if (rt.poll === undefined) return this.run(() => undefined);
    const node = this.nodeName();
    return withNetTarget(this, () => rt.poll!(node, this.now()));
  }

  /**
   * Runs one request's work and finishes it before the reply: waits while `options.quiet` says
   * the app is busy, makes sure every request body sent was read, and reports an escape the app
   * caused (cleared either way, and reported over any error it led to: an app that catches the
   * escape and throws its own error still fails as `unhooked-traffic`).
   */
  private request<T>(work: () => Promise<T>, opts: { observe?: boolean } = {}): Promise<T> {
    // The network target for the whole request: start-up I/O (`main` loading) lands between runs.
    return withNetTarget(this, () => this.requestIn(work, opts));
  }

  private async requestIn<T>(work: () => Promise<T>, opts: { observe?: boolean } = {}): Promise<T> {
    let value: T | undefined;
    let error: unknown;
    let failed = false;
    try {
      value = await work();
      if (opts.observe !== true) await this.awaitAppQuiet();
      await this.settleBodies();
    } catch (err) {
      failed = true;
      error = err;
    }
    this.checkStreams();
    const escape = this.escapes[0];
    this.escapes = [];
    const late = this.lateFailures[0];
    this.lateFailures = [];
    const check = this.checkFailures[0];
    this.checkFailures = [];
    if (escape !== undefined) throw escape;
    if (check !== undefined) throw check;
    if (failed) throw error;
    if (late !== undefined) throw late;
    return value as T;
  }

  /** While the app's own `quiet` hook says it's busy, let its work land and drain the node. */
  private async awaitAppQuiet(): Promise<void> {
    if (this.options.quiet === undefined) return;
    const node = this.nodeName();
    const ring1 = isRing1Active();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = ring1
      ? null
      : new Promise<void>((resolve) => {
          timer = raw.setTimeout(() => {
            timedOut = true;
            resolve();
          }, APP_QUIET_TIMEOUT_MS);
        });
    try {
      let turns = 0;
      while (!this.quiet(node)) {
        if (timedOut || (ring1 && turns >= APP_QUIET_MAX_TURNS)) {
          throw new SystemFailure(
            "no-quiet",
            ring1
              ? `js(): node ${node}'s quiet hook still says busy after ${APP_QUIET_MAX_TURNS} macrotask turns`
              : `js(): node ${node}'s quiet hook still says busy after ${APP_QUIET_TIMEOUT_MS} ms`,
          );
        }
        turns++;
        if (deadline !== null) await Promise.race([rawMacrotask(), deadline]);
        else await rawMacrotask();
        await this.poll();
      }
    } finally {
      if (timer !== undefined) raw.clearTimeout(timer);
    }
  }

  /**
   * Request bodies still being read once the node is quiet: give them one more drain, then fail
   * the requests whose bodies never end (their fetches reject) and the request that sent them.
   */
  private async settleBodies(): Promise<void> {
    if (this.bodies.size === 0) return;
    await this.poll();
    if (this.bodies.size === 0) return;
    const stuck = [...this.bodies];
    this.bodies.clear();
    for (const b of stuck) b.fail(new TypeError(`fetch failed: the body of ${b.what} never finished`));
    throw new SystemFailure("defect", `${this.nodeName()}: the body of ${stuck.map((b) => b.what).join(", ")} wasn't read by the time the node was quiet`);
  }

  private send(m: Message): void {
    this.outbox.push(() => [m]);
  }

  private abortClient(c: ClientConn, reason: unknown): void {
    if (c.state === "closed") return;
    const was = c.state;
    c.state = "closed";
    c.detach?.();
    c.forget?.();
    this.clientConns.delete(c.conn);
    this.closedConns.add(c.conn);
    // Aborted before its body was read, the request never went out: there's no connection to reset.
    if (c.sent()) this.send({ conn: c.conn, from: this.nodeName(), to: c.to, kind: "reset", reason: "aborted" });
    if (was === "waiting") c.reject(reason);
    else c.controller?.error(reason);
  }

  /** A message to one of this node's own requests. */
  private toClient(c: ClientConn, m: WireMessage): void {
    if (c.state === "closed") return;
    switch (m.kind) {
      case "response": {
        const init = { status: m.status, headers: webHeaders(m.headers) };
        const empty = c.head || NULL_BODY.has(m.status);
        if ("stream" in m && !empty) {
          c.state = "streaming";
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              c.controller = controller;
            },
            cancel: () => {
              if (c.state !== "streaming") return;
              c.state = "closed";
              c.detach?.();
              this.send({ conn: c.conn, from: this.nodeName(), to: c.to, kind: "reset", reason: "cancelled" });
            },
          });
          c.resolve(new Response(stream, init));
        } else {
          c.state = "closed";
          c.detach?.();
          c.resolve(new Response("stream" in m || empty ? null : bytesOf(m.body), init));
        }
        return;
      }
      case "chunk":
        if (c.state === "streaming") c.controller?.enqueue(bytesOf(m.body));
        return;
      case "end":
        if (c.state === "streaming") {
          c.state = "closed";
          c.detach?.();
          c.controller?.close();
        }
        return;
      case "reset": {
        const engine = this.options.engine ?? (isBunRuntime ? "bun" : "node");
        const err = fetchResetError(`fetch failed: ${c.to} reset the connection (${m.reason})`, engine);
        const was = c.state;
        c.state = "closed";
        c.detach?.();
        if (was === "waiting") c.reject(err);
        else c.controller?.error(err);
        return;
      }
      default:
        throw new SystemFailure("protocol", `a ${m.kind} on HTTP connection ${m.conn}`);
    }
  }

  /** A message from a peer on a connection it opened to this node's server. */
  private toServer(s: ServerConn, m: WireMessage): void {
    if (m.kind !== "reset") throw new SystemFailure("protocol", `a ${m.kind} from the client on ${m.conn}`);
    if (s.state === "closed") return;
    s.state = "closed";
    this.serverConns.delete(s.conn);
    s.abort.abort(new DOMException("The client reset the connection", "AbortError"));
    s.reader?.cancel(m.reason).catch(() => {});
  }

  private async inbound(m: Extract<WireMessage, { kind: "request" }>): Promise<void> {
    const node = this.nodeName();
    const handler = this.handler;
    const s: ServerConn = {
      conn: m.conn,
      peer: m.from,
      abort: new AbortController(),
      state: "handling",
      status: 0,
      headers: {},
      parts: [],
      ended: false,
      error: undefined,
      failed: false,
    };
    this.serverConns.set(m.conn, s);
    if (handler === null) {
      s.state = "closed";
      this.serverConns.delete(m.conn);
      this.send({ conn: m.conn, from: node, to: m.from, kind: "reset", reason: `${node} isn't serving (no Bun.serve)` });
      return;
    }
    const init: RequestInit = { method: m.method, headers: webHeaders(m.headers), signal: s.abort.signal };
    if (m.body !== null && m.method !== "GET" && m.method !== "HEAD") init.body = bytesOf(m.body);
    const req = new Request(m.url, init);
    const ran = await this.run(async () => {
      let res: unknown;
      if (handler.kind === "node") {
        res = await handler.server.handle(m.conn, req);
      } else {
        const { options, server } = handler;
        try {
          res = await this.answer(handler, req);
        } catch (err) {
          try {
            res = await options.error?.call(server, err);
          } catch {
            // Answered below, as without `error`.
          }
          if (!(res instanceof Response)) return this.respond(s, new Response(`Internal Server Error: ${messageOf(err)}`, { status: 500 }));
        }
        if (res instanceof Response) res = withCookies(req, res);
      }
      this.respond(s, res);
    });
    if (!ran.done) ran.result.catch(() => {});
  }

  /**
   * A `ws-open` from a peer: a `ws` `WebSocketServer` takes it if one listens on its path, else
   * `Bun.serve`'s route or fetch handler gets it as an upgrade request; `server.upgrade()` accepts it
   * (`ws-accept`, then the `open` handler), and any other answer refuses it (a `reset`).
   */
  private async inboundWs(m: Extract<WireMessage, { kind: "ws-open" }>): Promise<void> {
    const node = this.nodeName();
    const refuse = (reason: string) => {
      this.closedConns.add(m.conn);
      this.send({ conn: m.conn, from: node, to: m.from, kind: "reset", reason });
    };
    const httpUrl = m.url.replace(/^ws(s?):/, "http$1:");
    const key = Buffer.from(m.conn.padEnd(16, "=").slice(0, 16)).toString("base64");
    const parsedUrl = new URL(httpUrl);
    const headers: Record<string, string> = {
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-version": "13",
      "sec-websocket-key": key,
      host: parsedUrl.host,
    };
    if (m.protocols.length > 0) headers["sec-websocket-protocol"] = m.protocols.join(", ");
    const handlerForUpgrade = this.handler;
    if (handlerForUpgrade?.kind === "node" && handlerForUpgrade.server.listenerCount("upgrade") > 0) {
      const server = handlerForUpgrade.server;
      // An attached ws server would upgrade automatically alongside the app's listener.
      // Until ordering and collisions are faithfully modeled, refuse that combination.
      if (this.wsShimServers.some((w) => !w.options.noServer) || server.listenerCount("upgrade") !== 1)
        throw this.refuseCheck("upgrade listener");
      // The request and raw socket share a lifetime (destroying the incoming request denies the upgrade).
      let upgrade: ReturnType<typeof nodeUpgrade>;
      const req = incoming({ method: "GET", url: parsedUrl.pathname + parsedUrl.search, headers: new Headers(headers) }, () => { if (!req.readableEnded || !req.complete) upgrade.socket.destroy(); });
      req.complete = true;
      req.push(null);
      upgrade = nodeUpgrade(req, server.module === "node:https", (check) => this.refuseCheck(check));
      await this.run(() => {
        let answered = false;
        const accept = (selected: ReturnType<typeof upgrade.choose>) => {
          if (!selected.server.accepts(parsedUrl)) {
            upgrade.close();
            answered = true;
            refuse(`${node} refused the upgrade`);
            return;
          }
          const check = selected.server.ownCheck();
          if (check !== null && check !== "upgrade listener") {
            upgrade.close();
            throw this.refuseCheck(check);
          }
          this.completeWsHandshake(selected.server, m, req, (reason) => {
            answered = true;
            refuse(reason);
            upgrade.close();
          }, (ws, bind) => {
            answered = true;
            selected.server.connected(ws, req, (socket, request) => {
              socket.on("close", () => upgrade.close());
              selected.callback(socket, request);
            }, (socket) => bind(ws, socket));
          }, upgrade);
        };
        this.manualUpgrade = { upgrade, accept };
        try {
          // rawListeners preserves EventEmitter's once wrapper and its return value.
          if (server.listeners("upgrade")[0]?.constructor.name === "AsyncFunction") throw this.refuseCheck("asynchronous upgrade listener");
          const returned = server.rawListeners("upgrade")[0]!.call(server, req, upgrade.socket, upgrade.head);
          if (returned !== null && typeof returned === "object" && typeof (returned as { then?: unknown }).then === "function") {
            Promise.resolve(returned).catch(() => {});
            throw this.refuseCheck("asynchronous upgrade listener");
          }
        } catch (err) {
          this.manualUpgrade = null;
          const pending = this.pendingWsChecks.get(m.conn);
          if (pending !== undefined) {
            this.pendingWsChecks.delete(m.conn);
            this.closedConns.add(m.conn);
            pending.cancel();
          } else if (answered && upgrade.handedOff()) {
            // A listener can fail after a synchronous callback already opened the socket.
            const ws = this.wsServers.get(m.conn);
            try {
              ws?.terminate();
            } finally {
              this.wsServers.delete(m.conn);
              this.closedConns.add(m.conn);
              upgrade.close();
            }
          } else if (!upgrade.handedOff()) upgrade.close();
          throw err;
        } finally {
          this.manualUpgrade = null;
        }
        if (!upgrade.handedOff() && !answered) {
          // A noServer listener which simply returns might still authenticate later via a callback.
          // Do not turn an unsupported asynchronous handshake into a successful denial.
          const deferred = upgrade.awaitingHandoff() && this.wsShimServers.some((w) => w.options.noServer);
          upgrade.close();
          if (deferred) throw this.refuseCheck("upgrade listener did not synchronously hand off or reject the request");
          refuse(`${node} ${upgrade.reason()}`);
        }
      });
      return;
    }
    const shim = this.wsShimServers.find((w) => !w.options.noServer && w.accepts(parsedUrl));
    if (shim !== undefined) {
      const check = shim.ownCheck();
      if (check !== null) throw this.refuseCheck(check);
      const req = incoming({
        method: "GET",
        url: parsedUrl.pathname + parsedUrl.search,
        headers: new Headers(headers),
      });
      // An attached node server supplies the transport, not the client's URL.
      // With only a simulated ws port there is no underlying HTTP server.
      (req.socket as { encrypted: boolean }).encrypted = shim.options.server instanceof TearHttpServer
        ? shim.options.server.module === "node:https"
        : parsedUrl.protocol === "https:";
      req.complete = true;
      req.push(null);
      await this.run(() => this.completeWsHandshake(shim, m, req, refuse));
      return;
    }
    const abort = new AbortController();
    const req = new Request(httpUrl, { method: "GET", headers, signal: abort.signal });
    const handler = this.handler;
    if (handler === null || handler.kind !== "bun" || handler.options.websocket === undefined) {
      refuse(`${node} serves no WebSockets`);
      return;
    }
    const { options } = handler;
    const pending: PendingUpgrade = { conn: m.conn, from: m.from, protocols: m.protocols, upgraded: null, cancelled: false, abort };
    this.upgrades.set(req, pending);
    this.pendingUpgrades.set(m.conn, pending);
    const ran = await this.run(async () => {
      let res: unknown;
      try {
        res = await this.answer(handler, req, true);
      } catch (err) {
        res = err;
      } finally {
        if (this.pendingUpgrades.get(m.conn) === pending) this.pendingUpgrades.delete(m.conn);
      }
      // Reset before the handler answered: the connection's name may be a restarted peer's now.
      if (pending.cancelled) return;
      const up = pending.upgraded;
      if (up === null) {
        refuse(`${node} refused the upgrade${res instanceof Response ? ` (${res.status})` : res instanceof Error ? ` (${res.message})` : ""}`);
        return;
      }
      if (res instanceof Response) this.checkFailed("response-twice", `${m.conn}: the fetch handler upgraded the request and also returned a Response`);
      const ws = new TearServerWebSocket(this.wsPort, m.conn, m.from, up.data, options.websocket!, this.topics, up.protocol);
      this.wsServers.set(m.conn, ws);
      this.send({ conn: m.conn, from: node, to: m.from, kind: "ws-accept", protocol: up.protocol });
      await ws.opened();
    });
    if (!ran.done) ran.result.catch(() => {});
  }

  /** A ws handshake's pending verdict is bound to this attempt and server, not just its conn name. */
  private completeWsHandshake(
    shim: WsServer,
    m: Extract<WireMessage, { kind: "ws-open" }>,
    req: ReturnType<typeof incoming>,
    refuse: (reason: string) => void,
    connected: (ws: TearServerWebSocket, bind: ReturnType<typeof wsServerHandlers>["bind"]) => void = (ws, bind) => { shim.connected(ws, req, undefined, (socket) => bind(ws, socket)); },
    manual?: ReturnType<typeof nodeUpgrade>,
  ): void {
    const cancel = (silent = false) => manual?.close(silent);
    const pending = { server: shim, refuse, cancel };
    this.pendingWsChecks.set(m.conn, pending);
    const active = () => this.pendingWsChecks.get(m.conn) === pending;
    const trial = this.trial;
    let completed = false;
    const fail = (err: unknown) => {
      if (active()) {
        this.pendingWsChecks.delete(m.conn);
        this.closedConns.add(m.conn);
        try {
          cancel();
        } catch (closeError) {
          this.wsPort.fail(closeError);
        }
      } else if (!completed || this.trial !== trial || this.opened === null) {
        return;
      }
      this.wsPort.fail(err);
    };
    const reject = () => {
      if (!active()) return;
      this.pendingWsChecks.delete(m.conn);
      refuse(`${this.nodeName()} closed during verification`);
    };
    if (manual !== undefined) {
      manual.onReject(reject);
    } else {
      const socket = req.socket as { destroy(...args: unknown[]): unknown; destroyed?: boolean };
      const destroy = socket.destroy;
      socket.destroy = (...args) => {
        if (active()) {
          socket.destroyed = true;
          reject();
        }
        return destroy.apply(socket, args);
      };
      const destroyReq = req.destroy;
      req.destroy = (err) => {
        if (!req.readableEnded || !req.complete) socket.destroy();
        return destroyReq.call(req, err);
      };
    }
    try {
      shim.verify(req, (accepted, status) => {
        if (!active()) return;
        try {
          if (!accepted) {
            completed = true;
            this.pendingWsChecks.delete(m.conn);
            refuse(`${this.nodeName()} refused the upgrade (${status || 401})`);
            return;
          }
          if (manual !== undefined && !manual.canAccept()) throw this.refuseCheck("handleUpgrade() after an unsupported socket operation");
          const protocol = shim.pick(m.protocols, req);
          // A protocol picker can itself close the server.
          if (!active()) return;
          if (protocol !== null && !m.protocols.includes(protocol)) throw this.refuseCheck("handleProtocols() chose an unoffered protocol");
          manual?.markAccepted();
          const { handlers, bind } = wsServerHandlers();
          const ws = new TearServerWebSocket(this.wsPort, m.conn, m.from, undefined, handlers, this.topics, protocol);
          completed = true;
          this.pendingWsChecks.delete(m.conn);
          this.wsServers.set(m.conn, ws);
          this.send({ conn: m.conn, from: this.nodeName(), to: m.from, kind: "ws-accept", protocol: ws.protocol });
          try {
            connected(ws, bind);
          } finally {
            if (ws.closed) {
              this.wsServers.delete(m.conn);
              this.closedConns.add(m.conn);
            }
          }
        } catch (err) {
          // verify routes deferred errors to fail; synchronous ones unwind handleUpgrade.
          if (active()) throw err;
          // A handler may throw after acceptance, which must still fail the node.
          this.wsPort.fail(err);
        }
      }, fail);
    } catch (err) {
      if (manual !== undefined && active()) {
        // Drop late verdicts, but let the listener catch the error and reject the socket itself.
        this.pendingWsChecks.delete(m.conn);
        this.closedConns.add(m.conn);
        manual.verificationFailed();
        throw err;
      }
      if (active()) fail(err);
      else throw err;
    }
  }

  /**
   * Cancels the upgrade pending on `conn`, if any. Its request's `signal` aborts on the node, so
   * the app's abort listeners run (and what they start drains) like any other app code.
   */
  private async cancelUpgrade(conn: string): Promise<void> {
    const wsCheck = this.pendingWsChecks.get(conn);
    if (wsCheck !== undefined) {
      this.pendingWsChecks.delete(conn);
      this.closedConns.add(conn);
      const ran = await this.run(() => wsCheck.cancel());
      if (!ran.done) ran.result.catch(() => {});
    }
    const pending = this.pendingUpgrades.get(conn);
    if (pending === undefined) return;
    this.pendingUpgrades.delete(conn);
    pending.cancelled = true;
    const ran = await this.run(() => pending.abort.abort(new DOMException("The peer reset the connection.", "AbortError")));
    if (!ran.done) ran.result.catch(() => {});
  }

  private toWsClient(ws: TearClientWebSocket, m: WireMessage): void {
    ws.deliver(m);
    if (ws.closed) {
      this.wsClients.delete(ws.conn);
      this.closedConns.add(ws.conn);
    }
  }

  private async toWsServer(ws: TearServerWebSocket, m: WireMessage): Promise<void> {
    const out = ws.deliver(m);
    if (ws.closed) {
      this.wsServers.delete(ws.conn);
      this.closedConns.add(ws.conn);
    }
    await out;
  }

  /** Streamed responses (SSE) the server's app closed abnormally during this request. */
  private checkStreams(): void {
    for (const s of this.serverConns.values()) {
      if (!s.failed || s.checked) continue;
      const sse = (headerOf(s.headers, "content-type") ?? "").startsWith("text/event-stream");
      if (s.state !== "streaming" && s.parts.length === 0 && !sse) continue;
      s.checked = true;
      this.checkFailed("stream-without-end", `${s.conn}: the server closed its streamed response without ending it (${messageOf(s.error)})`);
    }
  }

  /** An adapter check failed: the request fails with it (once per request). */
  checkFailed(id: HttpCheck, detail: string): void {
    const checks = this.options.checks;
    if (checks === false || checks?.[CHECK_OPTION[id]] === false) return;
    this.checkFailures.push(new SystemFailure("defect", `http check ${id} on ${this.node ?? "(no node)"}: ${detail}`));
  }

  /**
   * At observe (after global quiet): a request the node's server hasn't answered while the node
   * waits on nothing tear could deliver (no request of its own in flight, no open stream, no
   * timer) will never be answered.
   */
  private checkUnanswered(): void {
    const node = this.nodeName();
    const waiting = [...this.serverConns.values()].filter((s) => s.state === "handling");
    if (waiting.length === 0 || this.inFlight() > 0 || this.runtime.quiet(node).nextTimerNs !== null) return;
    for (const c of this.clientConns.values()) if (c.state === "streaming") return;
    for (const w of this.wsClients.values()) if (!w.closed) return;
    for (const w of this.wsServers.values()) if (!w.closed) return;
    const checks = this.options.checks;
    if (checks === false || checks?.unansweredAtQuiet === false) return;
    throw new SystemFailure(
      "defect",
      `http check unanswered-at-quiet on ${node}: ${waiting.map((s) => s.conn).join(", ")} still unanswered at quiet, and the server waits on nothing tear could deliver`,
    );
  }

  private respond(s: ServerConn, value: unknown): void {
    if (s.state !== "handling") return;
    const res = value instanceof Response ? value : new Response("the fetch handler didn't return a Response", { status: 500 });
    s.state = "responding";
    s.status = res.status;
    s.headers = headerMapOf(res.headers);
    const node = this.nodeName();
    this.outbox.push(() => {
      if (s.state !== "responding") return [];
      const head = { conn: s.conn, from: node, to: s.peer, status: s.status, headers: s.headers };
      if (s.ended || (s.failed && s.parts.length === 0)) {
        if (s.failed) return this.close_(s, [{ conn: s.conn, from: node, to: s.peer, kind: "reset", reason: messageOf(s.error) }]);
        const body = bodyOf(concat(s.parts));
        return this.close_(s, [{ ...head, kind: "response", body }]);
      }
      s.state = "streaming";
      return [{ ...head, kind: "response", stream: true }];
    });
    const body = res.body;
    if (body === null) {
      s.ended = true;
      return;
    }
    const reader = body.getReader();
    s.reader = reader;
    const pump = (): void => {
      reader.read().then(
        ({ done, value: chunk }) => {
          if (s.state === "closed") return;
          if (done) {
            s.ended = true;
            return;
          }
          s.parts.push(typeof chunk === "string" ? encoder.encode(chunk) : chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBuffer));
          pump();
        },
        (err: unknown) => {
          if (s.state === "closed") return;
          s.failed = true;
          s.error = err;
        },
      );
    };
    pump();
  }

  private close_(s: ServerConn, msgs: Message[]): Message[] {
    s.state = "closed";
    this.serverConns.delete(s.conn);
    return msgs;
  }

  private flushStream(s: ServerConn): Message[] {
    const node = this.nodeName();
    const out: Message[] = [];
    if (s.parts.length > 0) {
      out.push({ conn: s.conn, from: node, to: s.peer, kind: "chunk", body: bodyOf(concat(s.parts)) });
      s.parts = [];
    }
    if (s.failed) {
      return this.close_(s, [...out, { conn: s.conn, from: node, to: s.peer, kind: "reset", reason: messageOf(s.error) }]);
    }
    if (s.ended) return this.close_(s, [...out, { conn: s.conn, from: node, to: s.peer, kind: "end" }]);
    return out;
  }
}

/** What `tear test` loads with `--preload` before a `js()` host: raw primitives, then the built-ins wrapped. */
export const JS_PRELOAD = ["@tear/host/preload", "@tear/host/js"] as const;

/**
 * A `js()` host, shaped as `tear test`'s `SystemHost`: the platform adapter (made on demand, so
 * a host read before it starts reports one node named after the host), its runtime, the modules
 * to preload, and how to serve them. `nodes` is there only when the host names its node.
 */
export class JsHost<App = unknown, Action = unknown, Snap = unknown, Name extends string = string> {
  readonly kind = "tear-js-host" as const;
  /** The model's actions (type-level only; never set at runtime), read by `ActionOf`. */
  declare readonly actionType?: Action;
  /** The node's snapshot (type-level only; never set at runtime), read by `SnapshotsOf`. */
  declare readonly snapshotType?: Snap;
  /**
   * The node's name when it fixes one: a literal, `""` when it names none, or the broad `string`
   * when the name isn't known statically (type-level only; never set at runtime), read by
   * `SnapshotsOf`.
   */
  declare readonly nodeName?: Name;
  readonly engine: JsEngine;
  readonly preload: readonly string[];
  readonly nodes?: readonly string[];
  readonly runtime: RuntimeAdapter;
  /** The trials a host process serves before a fresh one starts (`JsOptions.maxTrials`). */
  readonly maxTrials?: number;
  /** Whether app modules stay cached across trials (`JsOptions.keepModules`). */
  readonly keepModules?: boolean;
  /** The platform adapter (one per host, made with the host). */
  readonly platform: () => JsPlatform<App, Action, Snap>;
  private readonly adapter: JsPlatform<App, Action, Snap>;

  constructor(options: JsOptions<App, Action, Snap, Name>) {
    this.engine = jsEngine(options.engine);
    this.runtime = options.runtime ?? builtins();
    this.adapter = new JsPlatform({ ...options, runtime: this.runtime });
    const own = new Set<string>(JS_PRELOAD);
    const preload = (options.preload ?? []).map((p) => (p instanceof URL ? fileURLToPath(p) : p));
    this.preload = [...new Set(preload.filter((p) => !own.has(p))), ...JS_PRELOAD];
    this.platform = () => this.adapter;
    if (options.node !== undefined) this.nodes = [options.node];
    if (options.keepModules === true) this.keepModules = true;
    if (options.maxTrials !== undefined) {
      if (!Number.isSafeInteger(options.maxTrials) || options.maxTrials < 1) {
        throw new Error(`js({ maxTrials }): maxTrials must be a whole number >= 1, got ${String(options.maxTrials)}`);
      }
      this.maxTrials = options.maxTrials;
    }
  }

  /** The context the hooks get. */
  get context(): JsContext {
    return this.adapter.context;
  }

  /** The started app (the `start` result, else `main`'s module). */
  get appInstance(): App | undefined {
    return this.adapter.appInstance;
  }

  /** A dispatcher speaking the system protocol for this host (tests and in-process harnesses). */
  dispatcher(): SystemHostDispatcher {
    return new SystemHostDispatcher(this.adapter, this.runtime);
  }

  /** Serves the system protocol on the channel tear gave this process. */
  serve(): Promise<void> {
    return serveSystem(this.adapter, this.runtime);
  }
}

function jsEngine(engine: unknown): JsEngine {
  if (engine === undefined) return "bun";
  if (engine === "bun" || engine === "node") return engine;
  throw new Error(`js({ engine }): engine must be "bun" or "node", got ${JSON.stringify(engine)}`);
}

// Node: `import` or `require` of `ws` from the app (`tear:ws`, see `node-loader.mjs`) gets the
// installed package's classes wrapped like Bun's built-in one, or the shim without the package.
const loaderState = nodeLoader();
if (loaderState !== undefined) {
  // One set of exports per package (or the shim): `import` and `require` of it see the same classes.
  const made = new Map<string | null, Record<string, unknown>>();
  loaderState.wsExports = (realPath) => {
    let exports = made.get(realPath);
    if (exports === undefined) {
      exports = nodeWsExports(realPath);
      made.set(realPath, exports);
    }
    return exports;
  };
}

/** `ws`'s exports on Node: the installed package at `realPath` wrapped, or tear's shim wrapped alike. */
function nodeWsExports(realPath: string | null): Record<string, unknown> {
  if (realPath === null) {
    // No package: tear's shim, wrapped as the package would be, so the watch and off-turn checks
    // see a `new WebSocketServer()` of the app's either way.
    const shim: Record<string, unknown> = { WebSocket: WsSocket, WebSocketServer: WsServer, Server: WsServer };
    wrapWs(shim);
    const WS = shim["WebSocket"] as Record<string, unknown>;
    WS["WebSocket"] = WS;
    WS["WebSocketServer"] = shim["WebSocketServer"];
    WS["Server"] = shim["Server"];
    return { ...shim, default: WS };
  }
  const m = createRequire(realPath)(realPath) as Record<string, unknown>;
  wrapWs(m);
  return { ...m, default: m["WebSocket"] };
}

// The ws shim's WebSocketServer finds the running js() platform through the hook table.
setWsServerHostLookup(() => {
  const t = currentNetTarget();
  return t instanceof JsPlatform ? (t as unknown as WsServerHost) : null;
});
