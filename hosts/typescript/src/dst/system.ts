/**
 * `openSystem()` and `openComponent()` — deterministic system & component test orchestrators
 * for `@tear/host/dst` (used by `tear export` under Vitest and Jest).
 *
 * Zero static dependencies on `@tear/mbt` or `@tear/browser` (avoids package cycles; resolved
 * dynamically via `createRequire(absFile)` / `host-entry.ts`).
 */
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  FrameReassembler,
  type CollectLabel,
  type Command,
  type Delivery,
  type EnvAction,
  type HeaderMap,
  type OpenCall,
  type SystemEvent,
  type SystemReply,
  type SystemRequest,
  collectInto,
  decodeSystemReply,
  encodeChunkedFrame,
  encodeSystemRequest,
} from "../system/protocol.ts";
import type { SystemHostDispatcher } from "../system/dispatcher.ts";
import {
  TEAR_DEFAULT_EPOCH_NS,
  TEAR_MODE,
  TEAR_NET_STRICT,
  type TearShm,
  initTearShmFile,
  openTearShm,
} from "../system/tear-shm.ts";
import { type Choice } from "../gen.ts";
import { passthroughEnv } from "./host-env.ts";
import { actionTag, type EnvPort, freezeState, type HostPort, type Sent, type ServicePort, TestFailure, validateState } from "../test.ts";
import { ensureComponentBuild } from "./component-cache.ts";
import {
  ReplaySwitch,
  type ServiceReplySpec,
  type ServiceStepOptions,
  type ServiceWireFrame,
  type StepScheduleOptions,
  deriveHostSeed,
} from "./switch.ts";

const MS_NS = 1_000_000n;
const DEFAULT_TURN_LIMIT = 10_000;
const STDERR_TAIL_LIMIT = 4096;

/** `ms` in ns, rounded like the engine: whole ms exactly, a fraction to the nearest ns. `null` if it isn't a duration. */
const msToNs = (ms: number): bigint | null =>
  Number.isFinite(ms) && ms >= 0 ? (Number.isInteger(ms) ? BigInt(ms) * MS_NS : BigInt(Math.round(ms * 1e6))) : null;

export interface OpenSystemOptions {
  /** 64-bit trial seed (matches `tpbt1_` token seed). */
  readonly seed?: bigint | number;
  /** Optional planted bug name (omitted by default in exported tests so the test verifies the fix). */
  readonly bug?: boolean | string;
  /** Optional override for component build output dir (skips cache lookup when set). */
  readonly componentOut?: string;
  /** Optional Bun export conditions (matching `tear test --conditions`). */
  readonly conditions?: readonly string[];
  /** Override virtual clock epoch in nanoseconds (defaults to system's `epochNs`). */
  readonly epochNs?: bigint;
  /** Override auto-advance horizon in ms (defaults to system's `horizonMs`). */
  readonly horizonMs?: number;
  /** Optional explicit path to the `tear` CLI binary (for cold component cache builds). */
  readonly tearBin?: string;
}

export interface ServiceController {
  respond(method: string, path: string, reply: ServiceReplySpec, opts?: ServiceStepOptions): Promise<void>;
  head(
    method: string,
    path: string,
    reply: Omit<ServiceReplySpec, "body" | "json">,
    opts?: ServiceStepOptions,
  ): Promise<void>;
  send(method: string, path: string, chunk: string | Uint8Array, opts?: ServiceStepOptions): Promise<void>;
  end(method: string, path: string, opts?: ServiceStepOptions): Promise<void>;
  cut(method: string, path: string, opts?: ServiceStepOptions): Promise<void>;
  /** Enqueues multiple streaming wire frames in one model step and settles once. */
  deliver(
    method: string,
    path: string,
    frames: readonly ServiceWireFrame[],
    opts?: ServiceStepOptions,
  ): Promise<void>;
  /** Asserts that no un-aborted open requests remain on this service (for `CallNotAborted` checks). */
  assertNoOpenRequests(): void;
}

export interface DstSystemSession {
  act<Obs = unknown>(node: string, action: unknown, opts?: StepScheduleOptions): Promise<Obs>;
  /** Starts an action that stays pending across steps; `.settled` resolves when its `done` arrives. */
  actPending<Obs = unknown>(
    node: string,
    action: unknown,
    opts?: StepScheduleOptions,
  ): Promise<{ readonly settled: Promise<Obs> }>;
  advance(
    by: { readonly ms: number } | { readonly ns: bigint | number } | "next",
    opts?: StepScheduleOptions,
  ): Promise<void>;
  hold(from: string, to: string, opts?: StepScheduleOptions): Promise<void>;
  release(from: string, to: string, opts?: StepScheduleOptions): Promise<void>;
  cut(a: string, b: string, opts?: StepScheduleOptions): Promise<void>;
  evict(node: string, opts?: StepScheduleOptions): Promise<void>;
  restart(host: string, opts?: StepScheduleOptions): Promise<void>;
  service(name: string): ServiceController;
  observe<Snap = Record<string, unknown>>(): Promise<Snap>;
  observe<Snap = unknown>(node: string): Promise<Snap>;
  nowNs(): bigint;
  /**
   * Fails if a send never got its reply and the test doesn't allow that. With `atEnd: false` a
   * reply can still be on its way: it fails only if no open call, held message or timer could bring
   * one.
   */
  checkPending(opts?: { readonly atEnd?: boolean }): void;
  close(): Promise<void>;
}

export interface SystemOrchestratorController {
  readonly activeTestAbsFile: string | null;
  _suspendForOrchestrator(): () => void;
  _registerCleanup(fn: () => Promise<void> | void): () => void;
}

interface SystemHostDecl {
  readonly name: string;
  readonly engine: "bun" | "node";
  readonly nodeLoader?: string;
  readonly nodes: readonly string[];
  readonly dynamic: readonly string[];
  readonly preload: readonly string[];
  readonly maxTrials?: number;
  readonly keepModules?: boolean;
  readonly ring2Only?: boolean;
}

/** A system test's world at global quiet: what the driver process sees each step. */
export interface DstWorld<S = unknown> {
  state: S;
  readonly step: number;
  readonly seed: bigint;
  readonly snapshots: Record<string, unknown>;
  readonly calls: readonly OpenCall[];
  readonly events: readonly SystemEvent[];
  readonly deliveries: readonly Delivery[];
  readonly nowNs: bigint;
  readonly bug?: string;
  /** The system's hosts, by name: what a step's act sends to them. */
  readonly hosts: Readonly<Record<string, HostPort>>;
  /** The fake services, by name: what a step's act answers with. */
  readonly services: Readonly<Record<string, ServicePort>>;
  readonly env: EnvPort;
  emit(name: string, data?: unknown): void;
}

/** What `check` sees: the world plus `collect`. */
export interface DstCheckWorld<S = unknown> extends DstWorld<S> {
  /** Checks a label as `tear test` does, then drops it: a replay has no statistics to add it to. */
  collect(tag: string, category?: string): void;
}

/** A system or component test: the choices for the next step, the acts and replies, and the rules. */
export interface DstSystemTest<S = unknown, A = unknown> {
  id: string;
  description?: string;
  maxSteps?: number;
  allowPending?: boolean;
  bug?: string;
  state?(): S;
  choices?(world: DstWorld<S>): readonly Choice<unknown>[];
  act?(world: DstWorld<S>, action: A): void | Promise<void>;
  reply?(world: DstWorld<S>, sent: Sent, reply: unknown): void | Promise<void>;
  check?(world: DstCheckWorld<S>): void | Promise<void>;
}

interface SystemDecl {
  readonly hosts: readonly SystemHostDecl[];
  readonly services: readonly string[];
  readonly links: Readonly<Record<string, readonly string[]>>;
  readonly horizonMs: number;
  readonly epochNs: string;
  readonly test?: DstSystemTest<any, any>;
}

interface HostTransport {
  ask(req: SystemRequest, id: number): Promise<SystemReply>;
  syncClock(nowNs: bigint): void;
  close(): Promise<void>;
  terminate(): Promise<void>;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
  settled: boolean;
}

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Prevent unhandled rejection if caller doesn't observe a pending act before teardown.
  promise.catch(() => {});
  const d: Deferred<T> = {
    promise,
    settled: false,
    resolve(value: T) {
      if (d.settled) return;
      d.settled = true;
      resolve(value);
    },
    reject(err: unknown) {
      if (d.settled) return;
      d.settled = true;
      reject(err);
    },
  };
  return d;
}

function normalizeSeed(seed: bigint | number | undefined): bigint {
  if (seed === undefined) return 1n;
  if (typeof seed === "bigint") return BigInt.asUintN(64, seed);
  if (!Number.isFinite(seed) || !Number.isSafeInteger(seed)) {
    throw new RangeError(`openSystem: seed ${String(seed)} must be a finite safe integer or bigint`);
  }
  return BigInt.asUintN(64, BigInt(seed));
}

function normalizeBug(bug: boolean | string | undefined, defaultBug?: string): string | null {
  if (bug === undefined || bug === false) return null;
  if (bug === true) return defaultBug ?? "planted";
  return bug;
}

/**
 * Matches `crates/tear-det/src/config.rs::virtual_pid(name)`: 32-bit FNV-1a over UTF-16 code
 * units of `name` mapped into `10000..=59999`.
 */
export function virtualPidForHost(name: string): bigint {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return 10_000n + BigInt((h >>> 0) % 50_000);
}

function resolveNodeBin(): string {
  return (
    process.env["TEAR_NODE"] ||
    (/^node(?:\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : "node")
  );
}

function resolveBunBin(): string {
  return process.env["TEAR_BUN"] || "bun";
}

// ---------------------------------------------------------------------------------------------
// Caller-file resolution & Node 26 loader

const INTERNAL_FRAME_PATTERNS = [
  /[/\\]hosts[/\\]typescript[/\\]src[/\\]/,
  /[/\\]runners[/\\](?:bun|jest|vitest)[/\\]src[/\\]/,
  /[/\\]node_modules[/\\]@tear[/\\](?:host|jest-runner|vitest-pool)[/\\]/,
  /[/\\]node_modules[/\\]@anomaly[/\\]tear[/\\]/,
  /[/\\]npm[/\\]tear[/\\]dist[/\\]/,
  /[/\\]dst-bridge\.cjs$/,
];

function isInternalFrame(fileName: string): boolean {
  if (!fileName || fileName.startsWith("node:") || fileName.startsWith("internal/")) return true;
  return INTERNAL_FRAME_PATTERNS.some((re) => re.test(fileName));
}

function callerFileFromStack(): string | null {
  const errObj = Error as unknown as {
    prepareStackTrace?: (err: Error, stack: Array<{ getFileName(): string | null | undefined }>) => unknown;
    captureStackTrace?: (target: object, ctor?: unknown) => void;
  };
  const prevPrepare = errObj.prepareStackTrace;
  try {
    let frames: Array<{ getFileName(): string | null | undefined }> = [];
    errObj.prepareStackTrace = (_err, stack) => {
      frames = stack;
      return stack;
    };
    const holder = {} as Error;
    if (typeof errObj.captureStackTrace === "function") {
      errObj.captureStackTrace(holder, callerFileFromStack);
    } else {
      holder.stack = new Error().stack;
    }
    void holder.stack;
    for (const frame of frames) {
      let file = frame.getFileName();
      if (!file) continue;
      if (file.startsWith("file://")) {
        try {
          file = fileURLToPath(file);
        } catch {
          continue;
        }
      }
      if (!isInternalFrame(file)) return file;
    }
  } catch {
    // Fall through to controller fallback.
  } finally {
    errObj.prepareStackTrace = prevPrepare;
  }
  return null;
}

function resolveTargetFile(file: string, controller: SystemOrchestratorController | null): string {
  if (path.isAbsolute(file)) return path.resolve(file);
  const caller = callerFileFromStack();
  if (caller !== null) {
    return path.resolve(path.dirname(caller), file);
  }
  if (controller?.activeTestAbsFile) {
    return path.resolve(path.dirname(controller.activeTestAbsFile), file);
  }
  return path.resolve(process.cwd(), file);
}

let nodeLoaderLoaded = false;
async function ensureNodeLoader(): Promise<void> {
  if (nodeLoaderLoaded) return;
  nodeLoaderLoaded = true;
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") return;
  const loaderUrl = new URL("../system/node-loader.mjs", import.meta.url).href;
  await import(loaderUrl);
}

// ---------------------------------------------------------------------------------------------
// System declaration discovery (the system file's test is loaded in-process, as its driver)

const declCache = new Map<string, SystemDecl>();

function resolveMbtCli(absFile: string): string {
  // Compiled @anomaly/tear layout: dist/host/dst/system.js -> dist/mbt/cli.js
  const siblingDistCli = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../mbt/cli.js",
  );
  if (fs.existsSync(siblingDistCli)) return siblingDistCli;

  const tryResolve = (anchor: string | URL): string | null => {
    try {
      const req = createRequire(anchor);
      for (const spec of ["@anomaly/tear/mbt/cli", "@tear/mbt/cli"]) {
        try {
          return req.resolve(spec);
        } catch {
          // Try next specifier.
        }
      }
      try {
        const pkgJson = req.resolve("@tear/mbt/package.json");
        const candidate = path.join(path.dirname(pkgJson), "src", "cli.ts");
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        // Not installed as @tear/mbt.
      }
    } catch {
      // Not resolvable from this anchor.
    }
    return null;
  };

  const fromTarget = tryResolve(absFile);
  if (fromTarget !== null) return fromTarget;

  const fromSelf = tryResolve(import.meta.url);
  if (fromSelf !== null) return fromSelf;

  // Monorepo fallback: hosts/typescript/src/dst/system.ts -> mbt/typescript/src/cli.ts
  const monorepoCli = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../../mbt/typescript/src/cli.ts",
  );
  if (fs.existsSync(monorepoCli)) return monorepoCli;

  throw new Error(
    `openSystem: cannot resolve "@anomaly/tear/mbt/cli" from ${absFile}. Ensure "@anomaly/tear" is installed.`,
  );
}

interface SystemHostLike {
  readonly engine?: "bun" | "node";
  readonly nodes?: readonly string[] | (() => readonly { readonly name: string }[]);
  readonly dynamic?: readonly string[];
  readonly preload?: string | readonly string[];
  readonly maxTrials?: number;
  readonly keepModules?: boolean;
  readonly ring2Only?: boolean;
  readonly platform?: unknown;
  readonly runtime?: unknown;
  readonly serve?: unknown;
}

/** A host's static nodes, as the system declaration lists them. */
function hostNodesOf(name: string, host: SystemHostLike): string[] {
  if (Array.isArray(host.nodes)) return [...(host.nodes as readonly string[])];
  const platform = host.platform;
  const found =
    typeof host.nodes === "function"
      ? host.nodes()
      : typeof platform === "object" && platform !== null && typeof (platform as { nodes?: unknown }).nodes === "function"
        ? (platform as { nodes: () => readonly { name: string }[] }).nodes()
        : [];
  return found.length > 0 ? found.map((node) => node.name) : [name];
}

/** Resolves `@tear/host/node-loader` for a Node host of this project. */
function resolveNodeLoader(absFile: string): string {
  try {
    return createRequire(absFile).resolve("@tear/host/node-loader");
  } catch {
    const local = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../system/node-loader.mjs");
    if (fs.existsSync(local)) return local;
    throw new Error(`openSystem: cannot resolve "@tear/host/node-loader" from ${absFile}`);
  }
}

/**
 * A host's preload as written, for the host to resolve. The exception is a package specifier
 * that isn't found from the system file (`@tear/host/preload` in a project that only has
 * `@anomaly/tear`): that one resolves from `@tear/host` itself.
 */
function resolveHostPreload(p: string, absFile: string): string {
  // Relative paths, absolute paths and URLs are never rewritten.
  if (p.startsWith(".") || path.isAbsolute(p) || p.includes(":")) return p;
  try {
    createRequire(absFile).resolve(p);
    return p;
  } catch (err) {
    // Any other code, such as ERR_PACKAGE_PATH_NOT_EXPORTED, means the package is there.
    if ((err as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") return p;
  }
  // Bun's createRequire also reports an import-only package as not found, so ask it as an import.
  const bun = (globalThis as { Bun?: { resolveSync(id: string, from: string): string } }).Bun;
  if (bun !== undefined) {
    try {
      bun.resolveSync(p, path.dirname(absFile));
      return p;
    } catch {
      // Not found from the system file either way.
    }
  }
  try {
    return createRequire(import.meta.url).resolve(p);
  } catch {
    return p;
  }
}

function hostDeclOf(name: string, host: SystemHostLike, absFile: string): SystemHostDecl {
  if (typeof host !== "object" || host === null) {
    throw new Error(`openSystem(${absFile}): host "${name}" must be a SystemHost`);
  }
  const engine = host.engine ?? "bun";
  const preload = typeof host.preload === "string" ? [host.preload] : [...(host.preload ?? [])];
  return {
    name,
    engine,
    ...(engine === "node" ? { nodeLoader: resolveNodeLoader(absFile) } : {}),
    nodes: hostNodesOf(name, host),
    dynamic: [...(host.dynamic ?? [])],
    preload: preload.map((p) => resolveHostPreload(p, absFile)),
    ...(host.maxTrials === undefined ? {} : { maxTrials: host.maxTrials }),
    ...(host.keepModules === undefined ? {} : { keepModules: host.keepModules }),
    ...(host.ring2Only === undefined ? {} : { ring2Only: host.ring2Only }),
  };
}

function restoreRole(previous: string | undefined): void {
  if (previous === undefined) delete process.env["TEAR_ROLE"];
  else process.env["TEAR_ROLE"] = previous;
}

/** Imports a system file as its driver would, with the system's hosts and its test. */
async function loadSystemDecl(absFile: string): Promise<SystemDecl> {
  const cached = declCache.get(absFile);
  if (cached !== undefined) return cached;
  await ensureNodeLoader();
  const previous = process.env["TEAR_ROLE"];
  process.env["TEAR_ROLE"] = "driver";
  let mod: Record<string, unknown>;
  try {
    mod = (await import(pathToFileURL(absFile).href)) as Record<string, unknown>;
  } finally {
    restoreRole(previous);
  }
  const sys = mod["default"] as
    | {
        readonly kind?: unknown;
        readonly hosts?: Record<string, SystemHostLike>;
        readonly links?: Record<string, readonly string[]>;
        readonly services?: readonly string[];
        readonly horizonMs?: number;
        readonly epochNs?: bigint | string;
        readonly test?: DstSystemTest<any, any>;
      }
    | undefined;
  if (typeof sys !== "object" || sys === null || typeof sys.hosts !== "object" || sys.hosts === null) {
    throw new Error('openSystem(' + absFile + '): expected export default test({ hosts, links, services, ... })');
  }
  const hosts = Object.entries(sys.hosts).map(([name, host]) => hostDeclOf(name, host, absFile));
  if (hosts.length === 0) throw new Error(`openSystem(${absFile}): the system has no hosts`);
  if (sys.kind !== "tear-test") {
    throw new Error('openSystem(' + absFile + '): expected export default test({ hosts, links, services, ... })');
  }
  const test = sys as unknown as DstSystemTest<any, any>;
  const decl: SystemDecl = {
    hosts,
    services: [...(sys.services ?? [])],
    links: Object.fromEntries(Object.entries(sys.links ?? {}).map(([from, to]) => [from, [...to]])),
    horizonMs: sys.horizonMs ?? 250,
    epochNs: String(sys.epochNs ?? TEAR_DEFAULT_EPOCH_NS),
    test,
  };
  declCache.set(absFile, decl);
  return decl;
}

// ---------------------------------------------------------------------------------------------
// Child host process transport (TEAR_CHANNEL_FDS on POSIX, TEAR_CHANNEL_ADDR on Windows)

/** A host's directory under dataRoot: its name with every code point but ASCII letters, digits,
 * '-' and '_' replaced by '_', as in tear's `host_dir_name` and `test()`'s check. */
export function safeDirName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/gu, "_");
}

/** The connections an `evict` result names, as strict as tear's `kept_conns`. */
export function keptConns(host: string, result: unknown): readonly string[] {
  if (typeof result === "object" && result !== null && Object.keys(result).length === 1 && "kept" in result) {
    const { kept } = result;
    if (Array.isArray(kept) && kept.every((conn) => typeof conn === "string")) return kept;
  }
  throw new Error(`host "${host}" protocol: the result of \`evict\` must be { kept: string[] }, got ${JSON.stringify(result)}`);
}

interface SpawnChildHostOptions {
  readonly absFile: string;
  readonly cliPath: string;
  readonly host: SystemHostDecl;
  readonly conditions?: readonly string[];
  readonly dataRoot: string;
  readonly hostSeed: bigint;
  readonly nowNs: bigint;
  readonly vpid: bigint;
}

class ChildHostTransport implements HostTransport {
  private readonly child: ChildProcess;
  private readonly writeLine: (line: string) => void;
  private readonly reassembler = new FrameReassembler();
  private readonly pending = new Map<number, { resolve: (r: SystemReply) => void; reject: (e: unknown) => void }>();
  private readonly shm: TearShm | null;
  private readonly cleanupServer: (() => void) | null;
  private stderrTail = "";
  private closed = false;
  private exited: string | null = null;

  private constructor(
    child: ChildProcess,
    input: Readable,
    writeLine: (line: string) => void,
    shm: TearShm | null,
    cleanupServer: (() => void) | null,
  ) {
    this.child = child;
    this.writeLine = writeLine;
    this.shm = shm;
    this.cleanupServer = cleanupServer;

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + s).slice(-STDERR_TAIL_LIMIT);
    });

    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (line.length === 0) return;
      try {
        const assembled = this.reassembler.pushLine(line);
        if (assembled === null) return;
        const reply = decodeSystemReply(assembled);
        const waiter = this.pending.get(reply.id);
        if (waiter) {
          this.pending.delete(reply.id);
          waiter.resolve(reply);
        }
      } catch (err) {
        this.failAll(err);
      }
    });

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      this.exited = `host process exited (code=${String(code)}, signal=${String(signal)})${
        this.stderrTail.trim() ? `: ${this.stderrTail.trim()}` : ""
      }`;
      rl.close();
      this.failAll(new Error(this.exited));
    };
    child.once("exit", onExit);
    child.once("error", (err) => {
      this.exited = err.message;
      rl.close();
      this.failAll(err);
    });
  }

  static async spawnHost(opts: SpawnChildHostOptions): Promise<ChildHostTransport> {
    const { host, absFile, cliPath, conditions, dataRoot, hostSeed, nowNs, vpid } = opts;
    const safeName = safeDirName(host.name);
    const dataDir = path.join(dataRoot, safeName);
    const sharedDir = path.join(dataRoot, "shared");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(sharedDir, { recursive: true });

    const seed32 = Number(hostSeed & 0x7fffffffn) || 1;
    const cwd = path.dirname(absFile);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TZ: "UTC",
      LC_ALL: "C",
      LANG: "C",
      OPENSSL_ia32cap: "0:0",
      OPENSSL_armcap: "0",
      TEAR_ROLE: "host",
      TEAR_HOST: host.name,
      TEAR_DATA_DIR: dataDir,
      TEAR_SHARED_DIR: sharedDir,
      TEAR_NO_COLOR: "1",
    };
    delete env["TZDIR"];

    let shm: TearShm | null = null;
    if (host.ring2Only === true) {
      env["TEAR_NO_CHILD_PRELOAD"] = "1";
      delete env["TEAR_SHM_PATH"];
      if (process.platform === "darwin") {
        delete env["DYLD_INSERT_LIBRARIES"];
      }
    } else {
      const shmPath = path.join(dataRoot, `.tear-shm-${safeName}.bin`);
      const homeDir = path.join(dataRoot, `.tear-home-${safeName}`);
      fs.mkdirSync(homeDir, { recursive: true });
      initTearShmFile(shmPath, {
        seed: hostSeed,
        epochNs: nowNs,
        mode: TEAR_MODE.PATCH,
        netStrict: TEAR_NET_STRICT.ALL,
        vpid,
        monoBaseNs: 0n,
      });
      shm = openTearShm(shmPath);
      env["TEAR_SHM_PATH"] = shmPath;
      env["HOME"] = homeDir;
      if (process.platform === "win32") {
        env["USERPROFILE"] = homeDir;
      }
      env["XDG_CACHE_HOME"] = path.join(homeDir, ".cache");
      env["BUN_INSTALL_CACHE_DIR"] = path.join(homeDir, ".bun-cache");
      env["TEAR_TIMER_MODE"] = "off";
      env["TEAR_NET_STRICT"] = "2";
      delete env["TEAR_NO_CHILD_PRELOAD"];
    }

    let bin: string;
    const args: string[] = [];
    if (host.engine === "node") {
      bin = resolveNodeBin();
      args.push(
        "--no-warnings=ExperimentalWarning",
        "--predictable",
        "--predictable-gc-schedule",
        `--random-seed=${seed32}`,
        `--hash-seed=${seed32}`,
      );
      if (host.nodeLoader) {
        args.push("--import", pathToFileURL(host.nodeLoader).href);
      }
      for (const c of conditions ?? []) {
        args.push(`--conditions=${c}`);
      }
      for (const p of host.preload) {
        args.push("--import", path.isAbsolute(p) ? pathToFileURL(p).href : p);
      }
      args.push(cliPath, "system-host", absFile, host.name);
      env["UV_THREADPOOL_SIZE"] = "1";
      if (process.platform === "darwin") {
        env["TEAR_NO_MACH_SPIN_GUARD"] = "1";
      }
      if (host.ring2Only !== true) {
        env["TEAR_OSSL_MODE"] = "both";
      }
    } else {
      bin = resolveBunBin();
      env["BUN_JSC_forceWeakRandomSeed"] = "1";
      env["BUN_JSC_forcedWeakRandomSeed"] = String(seed32);
      env["BUN_JSC_enableConcurrentJIT"] = "0";
      env["BUN_JSC_numberOfDFGCompilerThreads"] = "0";
      env["BUN_JSC_numberOfFTLCompilerThreads"] = "0";
      env["BUN_JSC_numberOfBaselineCompilerThreads"] = "0";
      env["BUN_JSC_numberOfGCMarkers"] = "1";
      env["BUN_GC_TIMER_DISABLE"] = "1";
      env["DO_NOT_TRACK"] = "1";
      if (process.platform === "darwin" && host.ring2Only !== true) {
        env["TEAR_SINGLE_WORKER"] = "1";
      }
      for (const c of conditions ?? []) {
        args.push("--conditions", c);
      }
      for (const p of host.preload) {
        args.push("--preload", p);
      }
      args.push(cliPath, "system-host", absFile, host.name);
    }

    Object.assign(env, passthroughEnv(process.env, env));

    if (process.platform === "win32") {
      const server = net.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address() as net.AddressInfo;
      env["TEAR_CHANNEL_ADDR"] = `127.0.0.1:${addr.port}`;
      delete env["TEAR_CHANNEL_FDS"];

      const connPromise = new Promise<net.Socket>((resolve, reject) => {
        server.once("connection", (sock) => {
          server.close();
          resolve(sock);
        });
        server.once("error", reject);
      });

      const child = spawn(bin, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const sock = await connPromise;
      return new ChildHostTransport(
        child,
        sock,
        (frame) => {
          sock.write(frame, "utf8");
        },
        shm,
        () => {
          try {
            sock.destroy();
          } catch {
            // Ignore.
          }
          try {
            server.close();
          } catch {
            // Ignore.
          }
        },
      );
    }

    env["TEAR_CHANNEL_FDS"] = "3,4";
    delete env["TEAR_CHANNEL_ADDR"];
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    });
    const toChild = child.stdio[3] as Writable | null;
    const fromChild = child.stdio[4] as Readable | null;
    if (!toChild || !fromChild) {
      child.kill("SIGKILL");
      shm?.close();
      throw new Error(`openSystem: failed to open TEAR_CHANNEL_FDS pipes for host "${host.name}"`);
    }
    return new ChildHostTransport(
      child,
      fromChild,
      (frame) => {
        toChild.write(frame, "utf8");
      },
      shm,
      null,
    );
  }

  private failAll(err: unknown): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(err);
    }
    this.pending.clear();
  }

  syncClock(nowNs: bigint): void {
    this.shm?.writeRealtimeNs(nowNs);
  }

  ask(req: SystemRequest, id: number): Promise<SystemReply> {
    if (this.exited !== null) {
      return Promise.reject(new Error(this.exited));
    }
    return new Promise<SystemReply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        const line = encodeSystemRequest(id, req);
        for (const chunk of encodeChunkedFrame(line, id)) {
          this.writeLine(chunk.endsWith("\n") ? chunk : `${chunk}\n`);
        }
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    let closeErr: Error | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.exited === null) {
        const timeoutPromise = new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), 1500);
          timer.unref?.();
        });
        const outcome = await Promise.race([
          this.ask({ op: "close" }, 0).then(
            (reply) => ({ kind: "reply" as const, reply }),
            () => ({ kind: "error" as const }),
          ),
          timeoutPromise,
        ]);
        if (outcome.kind === "reply" && !outcome.reply.ok) {
          const errDetail = outcome.reply.error
            ? `${outcome.reply.error.kind}: ${outcome.reply.error.message}`
            : "unknown error";
          closeErr = new Error(`host close failed: ${errDetail}`);
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (this.child.exitCode === null && this.child.signalCode === null) {
        try {
          this.child.kill("SIGTERM");
        } catch {
          // Already exited.
        }
      }
      this.cleanupServer?.();
      this.shm?.close();
      this.failAll(new Error("host transport closed"));
    }
    if (closeErr !== null) throw closeErr;
  }

  async terminate(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.child.exitCode === null && this.child.signalCode === null) {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
    this.cleanupServer?.();
    this.shm?.close();
    this.failAll(new Error("host transport terminated"));
  }
}

// ---------------------------------------------------------------------------------------------
// In-process host transport (used by openComponent via BrowserHost.componentDispatcher)

class InProcessHostTransport implements HostTransport {
  private readonly dispatcher: SystemHostDispatcher;
  private closed = false;

  constructor(dispatcher: SystemHostDispatcher) {
    this.dispatcher = dispatcher;
  }

  syncClock(_nowNs: bigint): void {
    // BrowserHost uses Ring-2 CDP virtual clock; no Ring-1 SHM file.
  }

  ask(req: SystemRequest, id: number): Promise<SystemReply> {
    return this.dispatcher.handle(id, req);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const reply = await this.dispatcher.handle(0, { op: "close" });
    if (!reply.ok) {
      const errDetail = reply.error
        ? `${reply.error.kind}: ${reply.error.message}`
        : "unknown error";
      throw new Error(`host close failed: ${errDetail}`);
    }
  }

  async terminate(): Promise<void> {
    this.closed = true;
  }
}

// ---------------------------------------------------------------------------------------------
// Shared DstSystemSession orchestrator

interface SessionHostRuntime {
  readonly decl: SystemHostDecl;
  transport: HostTransport;
  restarts: number;
  readonly baseVpid: bigint;
  readonly respawn?: (hostSeed: bigint, nowNs: bigint, vpid: bigint) => Promise<HostTransport>;
}

function buildUrls(hosts: readonly SystemHostDecl[], services: readonly string[]): Record<string, string> {
  const urls: Record<string, string> = {};
  for (const h of hosts) {
    for (const n of h.nodes) {
      urls[n] = `http://${n}.tear.test`;
    }
  }
  for (const s of services) {
    urls[s] = `http://${s}.tear.test`;
  }
  return urls;
}

interface Recorded {
  readonly command: Command;
  readonly sent?: Sent;
}

interface StepResult {
  readonly reply: unknown;
  readonly deferred: Deferred<unknown> | undefined;
}

class SystemSessionImpl implements DstSystemSession {
  private readonly sw: ReplaySwitch;
  private readonly hosts = new Map<string, SessionHostRuntime>();
  private readonly seed: bigint;
  private readonly bug: string | null;
  private readonly urls: Record<string, string>;
  private readonly dataRoot: string;
  private readonly restoreOrchestrator: () => void;
  private readonly unregisterCleanup: () => void;
  private readonly test: DstSystemTest<any, any> | undefined;
  private readonly hasState: boolean;
  private readonly worldView: DstCheckWorld<any>;

  private nextReqId = 1;
  private stepIndex = 0;
  private readonly pendingSends = new Map<number, { readonly sent: Sent; readonly node: string; readonly deferred: Deferred<unknown> }>();
  private driverState: unknown;
  private checking = false;
  private checkLabels: CollectLabel[] = [];
  private stepEvents: SystemEvent[] = [];
  private stepReplies: { sent: Sent; reply: unknown }[] = [];
  private lastSnapshots: Record<string, unknown> = {};
  private recording: Recorded[] | null = null;
  private readonly sendCounts = new Map<string, number>();
  private closed = false;

  constructor(params: {
    sw: ReplaySwitch;
    hosts: readonly SessionHostRuntime[];
    seed: bigint;
    bug: string | null;
    urls: Record<string, string>;
    dataRoot: string;
    restoreOrchestrator: () => void;
    unregisterCleanup: () => void;
    test?: DstSystemTest<any, any>;
  }) {
    this.sw = params.sw;
    for (const h of params.hosts) this.hosts.set(h.decl.name, h);
    this.seed = params.seed;
    this.bug = params.bug;
    this.urls = params.urls;
    this.dataRoot = params.dataRoot;
    this.restoreOrchestrator = params.restoreOrchestrator;
    this.unregisterCleanup = params.unregisterCleanup;
    this.test = params.test;
    this.hasState = params.test?.state !== undefined;
    this.driverState = this.hasState ? validateState(params.test!.state!()) : undefined;
    this.worldView = this.buildWorld();
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("DstSystemSession is already closed");
  }

  private hostForNode(node: string): SessionHostRuntime {
    const hostName = this.sw.hostOf(node);
    if (hostName === undefined) throw new Error('unknown node "' + node + '"');
    const h = this.hosts.get(hostName);
    if (!h) throw new Error('host "' + hostName + '" for node "' + node + '" not found');
    return h;
  }

  private nodeOfHost(hostName: string): string {
    const host = this.hosts.get(hostName);
    if (host === undefined) throw new Error('unknown host "' + hostName + '"');
    if (host.decl.nodes.length === 1) return host.decl.nodes[0]!;
    if (host.decl.nodes.includes(hostName)) return hostName;
    throw new Error('host "' + hostName + '" has ' + host.decl.nodes.length + " nodes; a send needs a host with one node");
  }

  private async send(host: SessionHostRuntime, req: SystemRequest): Promise<{ readonly id: number; readonly reply: SystemReply }> {
    const id = this.nextReqId++;
    host.transport.syncClock(this.sw.nowNs);
    const reply = await host.transport.ask(req, id);
    if (!reply.ok) {
      const stack = reply.error.stack ? "\n" + reply.error.stack : "";
      throw new Error('host "' + host.decl.name + '" ' + reply.error.kind + ": " + reply.error.message + stack);
    }
    return { id, reply };
  }

  private absorbReply(from: string, hostName: string, reply: SystemReply, recordNode?: string): void {
    if (recordNode !== undefined) this.sw.recordDecisions(recordNode, reply);
    this.sw.absorb(from, hostName, reply);
    this.stepEvents.push(...reply.events);
    for (const d of reply.done) {
      const entry = this.pendingSends.get(d.id);
      if (!entry) continue;
      this.pendingSends.delete(d.id);
      if ("error" in d) {
        const err = new Error(d.error);
        if (d.stack) err.stack = d.stack;
        entry.deferred.reject(err);
        throw err;
      } else {
        entry.deferred.resolve(d.result);
        this.stepReplies.push({ sent: entry.sent, reply: d.result });
      }
    }
  }

  /** Starts a step: its number and events. */
  private beginStep(): void {
    this.stepIndex += 1;
    this.stepEvents = [];
    this.stepReplies = [];
  }

  /** Every node's snapshot at global quiet. */
  private async snapshots(): Promise<Record<string, unknown>> {
    const snap: Record<string, unknown> = {};
    for (const node of this.sw.allNodes()) {
      const host = this.hostForNode(node);
      const { reply } = await this.send(host, { op: "settle", node, nowNs: this.sw.nowNs });
      snap[node] = "result" in reply ? reply.result : null;
    }
    return snap;
  }

  private buildWorld(): DstCheckWorld<any> {
    const session = this;
    const hosts: Record<string, HostPort> = {};
    for (const name of this.hosts.keys()) {
      hosts[name] = Object.freeze({
        send(action: unknown): Sent {
          return session.recordSend(name, action);
        },
      });
    }
    const services: Record<string, ServicePort> = {};
    for (const name of this.sw.services()) {
      services[name] = Object.freeze({
        reply(call: string, part: unknown): void {
          session.recordServiceReply(name, call, part);
        },
      });
    }
    return {
      get state() {
        return session.driverState;
      },
      set state(value: unknown) {
        if (session.checking) throw new Error("check is read-only");
        session.driverState = value;
      },
      get step() {
        return session.stepIndex;
      },
      seed: this.seed,
      get snapshots() {
        return session.lastSnapshots;
      },
      get calls() {
        return session.sw.openCalls();
      },
      get events() {
        return session.stepEvents;
      },
      get deliveries() {
        return session.sw.currentDeliveries();
      },
      get nowNs() {
        return session.sw.nowNs;
      },
      ...(this.bug === null ? {} : { bug: this.bug }),
      hosts,
      services,
      env: {
        hold(link: string) {
          const at = typeof link === "string" ? link.indexOf(">") : -1;
          if (at <= 0 || at === link.length - 1) throw new Error('env.hold needs a link "from>to", got ' + String(link));
          session.recordEnv({ kind: "hold", link });
        },
        release(link: string) {
          const at = typeof link === "string" ? link.indexOf(">") : -1;
          if (at <= 0 || at === link.length - 1) throw new Error('env.release needs a link "from>to", got ' + String(link));
          session.recordEnv({ kind: "release", link });
        },
        advance(ms: number) {
          session.recordEnv({ kind: "advance", by: { ms } });
        },
        cut(link: string) {
          const at = link.indexOf(">");
          if (at <= 0 || at === link.length - 1) throw new Error('env.cut needs a link "from>to"');
          session.recordEnv({ kind: "cut", between: [link.slice(0, at), link.slice(at + 1)] });
        },
        restart(host: string) {
          session.recordEnv({ kind: "restart", host });
        },
        evict(node: string) {
          session.recordEnv({ kind: "evict", node });
        },
      },
      emit(name: string, data?: unknown): void {
        if (typeof name !== "string" || name.length === 0) throw new Error("emit needs a non-empty event name");
        const event: SystemEvent = { node: "test", name, tNs: session.sw.nowNs };
        session.stepEvents.push(data === undefined ? event : { ...event, data });
      },
      collect(tag: string, category?: string): void {
        collectInto(session.checking ? session.checkLabels : null, tag, category, (message) => {
          throw new Error(message);
        });
      },
    };
  }

  private recordSend(host: string, action: unknown): Sent {
    if (this.recording === null) throw new Error("send is only for act");
    if (!this.hosts.has(host)) throw new Error('send: no host "' + host + '"');
    const n = (this.sendCounts.get(host) ?? 0) + 1;
    this.sendCounts.set(host, n);
    const sent: Sent = { id: host + "#" + n, step: this.stepIndex, host, action };
    this.recording.push({ command: { send: { host, action, id: sent.id } }, sent });
    return sent;
  }

  private recordServiceReply(service: string, call: string, part: unknown): void {
    if (this.recording === null) throw new Error("services.reply is only for act");
    if (!this.sw.isService(service)) throw new Error('services.reply: "' + service + '" is not a declared service');
    if (typeof call !== "string" || call.length === 0) throw new Error("services.reply needs a call id");
    this.recording.push({ command: { serviceReply: { service, call, part } } });
  }

  private recordEnv(action: EnvAction): void {
    if (this.recording === null) throw new Error("env is only for act");
    this.recording.push({ command: { env: action } });
  }

  /** Routes a default action: { host: action }, { service: { call, part } } or { env: change }. */
  private defaultAct(action: unknown): void {
    if (typeof action !== "object" || action === null || Array.isArray(action)) {
      throw new Error("act: an action is one of { <host>: action }, { <service>: { call, part } } or { env: change }");
    }
    const keys = Object.keys(action);
    if (keys.length !== 1) throw new Error("act: an action names exactly one host, service or env");
    const key = keys[0]!;
    const inner = (action as Record<string, unknown>)[key];
    if (this.hosts.has(key)) {
      this.worldView.hosts[key]!.send(inner);
      return;
    }
    if (this.sw.isService(key)) {
      const value = (inner ?? {}) as { call?: unknown; part?: unknown };
      this.worldView.services[key]!.reply(String(value.call), value.part);
      return;
    }
    if (key === "env") {
      if (typeof inner !== "object" || inner === null || Array.isArray(inner)) throw new Error("act: env is an object with a kind");
      const change = inner as { kind?: unknown };
      const formedLink = (c: { link?: unknown; from?: unknown; to?: unknown }): string =>
        typeof c.link === "string"
          ? c.link
          : c.link === undefined && typeof c.from === "string" && typeof c.to === "string"
            ? c.from + ">" + c.to
            : String(c.link);
      switch (change.kind) {
        case "hold":
          this.worldView.env.hold(formedLink(inner as { link?: unknown; from?: unknown; to?: unknown }));
          return;
        case "release":
          this.worldView.env.release(formedLink(inner as { link?: unknown; from?: unknown; to?: unknown }));
          return;
        case "advance": {
          const by = inner as { by?: unknown; ms?: unknown; ns?: unknown };
          if (typeof by.ms === "number") this.worldView.env.advance(by.ms);
          else this.recordEnv(inner as EnvAction);
          return;
        }
        case "cut": {
          const cut = inner as { link?: unknown; between?: unknown };
          const between = Array.isArray(cut.between) ? cut.between : undefined;
          if (between !== undefined) this.recordEnv({ kind: "cut", between });
          else this.worldView.env.cut(String(cut.link));
          return;
        }
        case "restart":
          this.worldView.env.restart(String((inner as { host?: unknown }).host));
          return;
        case "evict":
          this.worldView.env.evict(String((inner as { node?: unknown }).node));
          return;
        default:
          throw new Error("act: unknown env change " + String(change.kind));
      }
    }
    throw new Error('act: "' + key + '" is neither a host, a service nor env');
  }

  private async perform(recorded: readonly Recorded[], opts: StepScheduleOptions | undefined): Promise<StepResult> {
    let primary: StepResult = { reply: null, deferred: undefined };
    let first = true;
    for (const item of recorded) {
      if ("send" in item.command) {
        const out = await this.applySend(item.command.send.host, item.command.send.action, item.sent!);
        if (first) {
          primary = out;
          first = false;
        }
      } else if ("serviceReply" in item.command) {
        const { service, call, part } = item.command.serviceReply;
        this.sw.replyService(service, call, part);
      } else {
        await this.applyEnv(item.command.env, opts);
      }
    }
    return primary;
  }

  private async applySend(hostName: string, action: unknown, sent: Sent): Promise<StepResult> {
    const node = this.nodeOfHost(hostName);
    const host = this.hostForNode(node);
    const schedules = this.sw.schedulesFor(node);
    const { id, reply } = await this.send(host, { op: "act", node, nowNs: this.sw.nowNs, action, schedules });
    const pending = "pending" in reply && reply.pending === true;
    const result = "result" in reply ? reply.result : undefined;
    const deferred = makeDeferred<unknown>();
    if (pending) {
      this.pendingSends.set(id, { sent, node, deferred });
    } else {
      deferred.resolve(result);
      this.stepReplies.push({ sent, reply: result });
    }
    this.absorbReply(node, host.decl.name, reply, node);
    return { reply: pending ? null : result, deferred };
  }

  /** Applies one env change (the whole effect, without starting or settling a step). */
  private async applyEnv(action: EnvAction, opts?: StepScheduleOptions): Promise<void> {
    const inner = action as Record<string, unknown>;
    const kind = inner["kind"];
    const s = (key: string): string | undefined => (typeof inner[key] === "string" ? (inner[key] as string) : undefined);
    const link = (): [string, string] | null => {
      const l = s("link");
      if (l === undefined) return null;
      const at = l.indexOf(">");
      return at <= 0 || at === l.length - 1 ? null : [l.slice(0, at), l.slice(at + 1)];
    };
    switch (kind) {
      case "hold": {
        const l = link();
        if (l === null) throw new Error("env.hold needs a link");
        this.sw.hold(l[0], l[1]);
        return;
      }
      case "release": {
        const l = link();
        if (l === null) throw new Error("env.release needs a link");
        this.sw.release(l[0], l[1]);
        this.sw.drainUnheldServiceMessages();
        return;
      }
      case "cut": {
        const between = inner["between"];
        const pair = Array.isArray(between) && between.length === 2 ? between : link();
        if (pair === null || !Array.isArray(pair)) throw new Error("env.cut needs a link or a between pair");
        this.sw.cut(String(pair[0]), String(pair[1]), false);
        return;
      }
      case "evict": {
        const node = s("node");
        if (node === undefined) throw new Error("env.evict needs a node");
        this.interruptPending((n) => n === node, 'node "' + node + '" was evicted');
        const host = this.hostForNode(node);
        const { reply } = await this.send(host, { op: "evict", node, nowNs: this.sw.nowNs });
        // The host may name connections that outlive the node's memory: the rest are reset.
        this.sw.evict(node, "result" in reply ? keptConns(host.decl.name, reply.result) : []);
        this.absorbReply(node, host.decl.name, reply);
        return;
      }
      case "restart": {
        const hostName = s("host");
        if (hostName === undefined) throw new Error("env.restart needs a host");
        const host = this.hosts.get(hostName);
        if (!host) throw new Error('restart: unknown host "' + hostName + '"');
        const created = this.sw.purgeDynamic(hostName);
        const goneNodes = new Set<string>([...host.decl.nodes, ...created]);
        for (const n of host.decl.nodes) this.sw.cut(n, undefined, true);
        this.interruptPending((n) => goneNodes.has(n), 'host "' + hostName + '" was restarted');
        // `beginStep` has already counted this step; the engine derives the seed from its 0-based index.
        const hostSeed = deriveHostSeed(this.seed, hostName, this.stepIndex - 1);
        host.restarts += 1;
        const vpid = 10_000n + ((host.baseVpid - 10_000n + BigInt(host.restarts)) % 50_000n);
        if (host.respawn) {
          await host.transport.terminate();
          host.transport = await host.respawn(hostSeed, this.sw.nowNs, vpid);
        }
        const safeName = safeDirName(host.decl.name);
        const dataDir = path.join(this.dataRoot, safeName);
        const sharedDir = path.join(this.dataRoot, "shared");
        const { reply } = await this.send(host, {
          op: "open",
          seed: hostSeed,
          nowNs: this.sw.nowNs,
          nodes: [...host.decl.nodes],
          urls: this.urls,
          dataDir,
          sharedDir,
          bug: this.bug,
          restart: true,
        });
        const from = host.decl.nodes.length === 1 ? host.decl.nodes[0]! : "";
        this.absorbReply(from, host.decl.name, reply);
        return;
      }
      case "advance": {
        const by = inner["by"] ?? (inner["ms"] !== undefined || inner["ns"] !== undefined ? inner : undefined);
        if (by === "next") {
          const due = this.sw.earliestTimer();
          if (due !== null && due > this.sw.nowNs) this.sw.nowNs = due;
          return;
        }
        if (typeof by !== "object" || by === null) throw new Error("env.advance needs a duration");
        const byObj = by as { ms?: unknown; ns?: unknown };
        const deltaNs =
          typeof byObj.ns === "bigint" ? byObj.ns : typeof byObj.ns === "number" ? BigInt(Math.round(byObj.ns)) : typeof byObj.ms === "number" ? msToNs(byObj.ms) : null;
        if (deltaNs === null || deltaNs < 0n) throw new RangeError("advance: needs a non-negative duration");
        const target = this.sw.nowNs + deltaNs;
        const deltaMs = Number(deltaNs / MS_NS);
        const timerBudget = Math.min(1_000_000, Math.max(DEFAULT_TURN_LIMIT, deltaMs * 2));
        const stepTurnLimit = Math.max(DEFAULT_TURN_LIMIT, timerBudget * 2);
        let firings = 0;
        while (this.sw.nowNs < target) {
          const due = this.sw.earliestTimer();
          if (due === null || due > target) {
            this.sw.nowNs = target;
            break;
          }
          if (due > this.sw.nowNs) this.sw.nowNs = due;
          firings += await this.settle(true, stepTurnLimit);
          const nextDue = this.sw.earliestTimer();
          if (firings > timerBudget && nextDue !== null && nextDue <= target) {
            throw new Error("DstSystemSession: timer storm during advance (" + firings + " > " + timerBudget + ")");
          }
        }
        return;
      }
      default:
        throw new Error("env: unknown change " + String(kind));
    }
  }

  private async runReplies(): Promise<void> {
    const replies = this.stepReplies;
    this.stepReplies = [];
    if (this.test?.reply === undefined) return;
    for (const { sent, reply } of replies) {
      await this.test.reply(this.worldView, sent, reply);
      if (this.hasState) this.driverState = validateState(this.driverState);
    }
  }

  private async runCheck(): Promise<void> {
    if (this.test?.check === undefined) return;
    const previous = this.driverState;
    if (this.hasState) this.driverState = freezeState(validateState(previous));
    this.checking = true;
    this.checkLabels = [];
    try {
      await this.test.check(this.worldView);
    } finally {
      this.checking = false;
      this.driverState = previous;
    }
  }

  /** Runs one driver step: the test's act, its commands, settle, observe, replies, check. */
  private async runStep(action: unknown, opts?: StepScheduleOptions): Promise<StepResult> {
    this.ensureOpen();
    this.beginStep();
    this.sw.beginStep(opts);
    const recorded: Recorded[] = [];
    this.recording = recorded;
    try {
      if (this.test?.act !== undefined) await this.test.act(this.worldView, action);
      else this.defaultAct(action);
    } finally {
      this.recording = null;
    }
    const primary = await this.perform(recorded, opts);
    await this.settle(this.sw.horizonNs === 0n);
    this.lastSnapshots = await this.snapshots();
    if (this.hasState) this.driverState = validateState(this.driverState);
    await this.runReplies();
    await this.runCheck();
    return primary;
  }

  async boot(): Promise<void> {
    this.stepIndex = 0;
    this.stepEvents = [];
    this.stepReplies = [];
    this.sw.beginStep();
    for (const h of this.hosts.values()) {
      const safeName = safeDirName(h.decl.name);
      const dataDir = path.join(this.dataRoot, safeName);
      const sharedDir = path.join(this.dataRoot, "shared");
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(sharedDir, { recursive: true });
      const hostSeed = deriveHostSeed(this.seed, h.decl.name);
      const { reply } = await this.send(h, {
        op: "open",
        seed: hostSeed,
        nowNs: this.sw.nowNs,
        nodes: [...h.decl.nodes],
        urls: this.urls,
        dataDir,
        sharedDir,
        bug: this.bug,
        restart: false,
      });
      const from = h.decl.nodes.length === 1 ? h.decl.nodes[0]! : "";
      this.absorbReply(from, h.decl.name, reply);
    }
    await this.settle(this.sw.horizonNs === 0n);
    this.lastSnapshots = await this.snapshots();
    await this.runCheck();
  }

  private async settle(hold: boolean, limit = DEFAULT_TURN_LIMIT): Promise<number> {
    const start = this.sw.nowNs;
    const horizon = this.sw.horizonNs;
    let turns = 0;
    let timerFirings = 0;

    for (;;) {
      this.sw.drainUnheldServiceMessages();
      const ready = this.sw.ready();
      if (ready.length === 0) {
        const due = this.sw.earliestTimer();
        if (due !== null && due > this.sw.nowNs && due <= start + horizon && !hold) {
          this.sw.nowNs = due;
          continue;
        }
        break;
      }
      const item = this.sw.pickReady(ready);
      turns += 1;
      if (turns > limit) {
        throw new Error("DstSystemSession: system did not reach quiet after " + limit + " turns (last: " + item.label + ")");
      }
      const { node, msg } = this.sw.take(item);
      if (msg === null) timerFirings += 1;
      const host = this.hostForNode(node);
      const schedules = this.sw.schedulesFor(node);
      const req: SystemRequest =
        msg !== null
          ? { op: "turn", node, nowNs: this.sw.nowNs, deliver: msg, schedules }
          : { op: "turn", node, nowNs: this.sw.nowNs, timers: true, schedules };
      const { reply } = await this.send(host, req);
      this.absorbReply(node, host.decl.name, reply, node);
    }
    return timerFirings;
  }

  async act<Obs = unknown>(node: string, action: unknown, opts?: StepScheduleOptions): Promise<Obs> {
    const out = await this.runStep({ [node]: action }, opts);
    return out.reply as Obs;
  }

  async actPending<Obs = unknown>(
    node: string,
    action: unknown,
    opts?: StepScheduleOptions,
  ): Promise<{ readonly settled: Promise<Obs> }> {
    const out = await this.runStep({ [node]: action }, opts);
    const deferred = out.deferred ?? makeDeferred<unknown>();
    if (out.deferred === undefined) deferred.resolve(out.reply);
    return { settled: deferred.promise as Promise<Obs> };
  }

  async advance(
    by: { readonly ms: number } | { readonly ns: bigint | number } | "next",
    opts?: StepScheduleOptions,
  ): Promise<void> {
    await this.runStep({ env: { kind: "advance", by } }, opts);
  }

  async hold(from: string, to: string, opts?: StepScheduleOptions): Promise<void> {
    await this.runStep({ env: { kind: "hold", link: from + ">" + to } }, opts);
  }

  async release(from: string, to: string, opts?: StepScheduleOptions): Promise<void> {
    await this.runStep({ env: { kind: "release", link: from + ">" + to } }, opts);
  }

  async cut(a: string, b: string, opts?: StepScheduleOptions): Promise<void> {
    await this.runStep({ env: { kind: "cut", between: [a, b] } }, opts);
  }

  async evict(node: string, opts?: StepScheduleOptions): Promise<void> {
    await this.runStep({ env: { kind: "evict", node } }, opts);
  }

  async restart(host: string, opts?: StepScheduleOptions): Promise<void> {
    await this.runStep({ env: { kind: "restart", host } }, opts);
  }

  private interruptPending(match: (node: string) => boolean, reason: string): void {
    for (const [id, entry] of [...this.pendingSends.entries()]) {
      if (!match(entry.node)) continue;
      this.pendingSends.delete(id);
      entry.deferred.reject(new Error(reason));
    }
  }

  private callFor(name: string, method: string, reqPath: string, occurrence: number): string {
    const call =
      this.sw
        .openCalls()
        .filter((open) => open.service === name && open.method === method && open.path === reqPath)[occurrence]?.id ??
      name + "#" + (occurrence + 1);
    return call;
  }

  service(name: string): ServiceController {
    if (!this.sw.isService(name)) throw new Error('service("' + name + '"): not a declared fake service');
    // The frames are already taken out of HTTP/1.1 (what `tear export` writes for a streamed step):
    // sent as they are, so a body is never read as HTTP/1.1 bytes and de-chunked again.
    const stream: ServiceController["deliver"] = async (method, reqPath, frames, opts) => {
      const call = this.callFor(name, method, reqPath, opts?.occurrence ?? 0);
      const part = this.test?.act === undefined ? { kind: "frames", frames } : this.sw.sendPart(call, frames);
      await this.runStep({ [name]: { call, part } }, opts);
    };
    return {
      respond: async (method, reqPath, reply, opts) => {
        const occurrence = opts?.occurrence ?? 0;
        await this.runStep(
          { [name]: { call: this.callFor(name, method, reqPath, occurrence), part: { kind: "respond", ...reply } } },
          opts,
        );
      },
      head: (method, reqPath, reply, opts) => stream(method, reqPath, [{ kind: "head", ...reply }], opts),
      send: (method, reqPath, chunk, opts) => stream(method, reqPath, [{ kind: "chunk", body: chunk }], opts),
      end: async (method, reqPath, opts) => {
        const occurrence = opts?.occurrence ?? 0;
        await this.runStep({ [name]: { call: this.callFor(name, method, reqPath, occurrence), part: { kind: "end" } } }, opts);
      },
      cut: async (method, reqPath, opts) => {
        const occurrence = opts?.occurrence ?? 0;
        await this.runStep({ [name]: { call: this.callFor(name, method, reqPath, occurrence), part: { kind: "cut" } } }, opts);
      },
      deliver: stream,
      assertNoOpenRequests: () => {
        this.ensureOpen();
        this.sw.assertNoOpenRequests(name);
      },
    };
  }

  async observe<Snap = Record<string, unknown>>(): Promise<Snap>;
  async observe<Snap = unknown>(node: string): Promise<Snap>;
  async observe<Snap = unknown>(node?: string): Promise<Snap> {
    this.ensureOpen();
    if (node !== undefined) {
      const host = this.hostForNode(node);
      const { reply } = await this.send(host, { op: "settle", node, nowNs: this.sw.nowNs });
      return ("result" in reply ? reply.result : null) as Snap;
    }
    this.lastSnapshots = await this.snapshots();
    return this.lastSnapshots as Snap;
  }

  nowNs(): bigint {
    return this.sw.nowNs;
  }

  checkPending(opts?: { readonly atEnd?: boolean }): void {
    this.ensureOpen();
    if (opts?.atEnd === false) {
      if (this.sw.openCalls().length > 0 || this.sw.holdsMessages() || this.sw.earliestTimer() !== null) return;
    } else if (this.test?.allowPending) return;
    const first = this.pendingSends.values().next().value;
    if (!first) return;
    const { host, action, step } = first.sent;
    const name = "pending-act:" + host + ":" + (actionTag(action) ?? JSON.stringify(action));
    throw new TestFailure({ name, message: name + " sent in step " + step + " never replied" });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unregisterCleanup();
    this.interruptPending(() => true, "DstSystemSession closed");
    let firstError: unknown;
    let hasError = false;
    try {
      const results = await Promise.allSettled([...this.hosts.values()].map((h) => h.transport.close()));
      for (const r of results) {
        if (r.status === "rejected") {
          firstError = r.reason;
          hasError = true;
          break;
        }
      }
    } finally {
      try {
        fs.rmSync(this.dataRoot, { recursive: true, force: true });
      } catch {
        // Ignore temp dir cleanup errors.
      }
      this.restoreOrchestrator();
    }
    if (hasError) throw firstError;
  }
}

/**
 * Wraps a `SystemSessionImpl` in a plain object literal of own bound methods so Jest's
 * `wrapDstForVmRealm` (which iterates `Reflect.ownKeys`) wraps every method cleanly and
 * preserves single-instance state (`closed`, `stepIndex`, etc.).
 */
function bindSystemSession(session: SystemSessionImpl): DstSystemSession {
  return {
    act: (node, action, opts) => session.act(node, action, opts),
    actPending: (node, action, opts) => session.actPending(node, action, opts),
    advance: (by, opts) => session.advance(by, opts),
    hold: (from, to, opts) => session.hold(from, to, opts),
    release: (from, to, opts) => session.release(from, to, opts),
    cut: (a, b, opts) => session.cut(a, b, opts),
    evict: (node, opts) => session.evict(node, opts),
    restart: (host, opts) => session.restart(host, opts),
    service: (name) => session.service(name),
    observe: ((node?: string) =>
      node === undefined ? session.observe() : session.observe(node)) as DstSystemSession["observe"],
    nowNs: () => session.nowNs(),
    checkPending: (opts) => session.checkPending(opts),
    close: () => session.close(),
  };
}

// ---------------------------------------------------------------------------------------------
// Entrypoints: openSystemWithController & openComponentWithController

export async function openSystemWithController(
  controller: SystemOrchestratorController | null,
  systemFile: string,
  opts: OpenSystemOptions = {},
): Promise<DstSystemSession> {
  const absFile = resolveTargetFile(systemFile, controller);
  const decl = await loadSystemDecl(absFile);
  const cliPath = resolveMbtCli(absFile);

  const seed = normalizeSeed(opts.seed);
  const bug = normalizeBug(opts.bug, decl.test?.bug);
  const epochNs = opts.epochNs ?? BigInt(decl.epochNs);
  const horizonMs = opts.horizonMs ?? decl.horizonMs;
  const horizonNs = BigInt(horizonMs) * MS_NS;
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tear-sys-"));
  const urls = buildUrls(decl.hosts, decl.services);

  const restoreOrchestrator = controller ? controller._suspendForOrchestrator() : () => {};
  const spawnedHosts: SessionHostRuntime[] = [];
  let unregisterCleanup = () => {};

  try {
    for (const hDecl of decl.hosts) {
      const baseVpid = virtualPidForHost(hDecl.name);
      const hostSeed = deriveHostSeed(seed, hDecl.name);
      const transport = await ChildHostTransport.spawnHost({
        absFile,
        cliPath,
        host: hDecl,
        conditions: opts.conditions,
        dataRoot,
        hostSeed,
        nowNs: epochNs,
        vpid: baseVpid,
      });
      spawnedHosts.push({
        decl: hDecl,
        transport,
        restarts: 0,
        baseVpid,
        respawn: (nextSeed, nowNs, vpid) =>
          ChildHostTransport.spawnHost({
            absFile,
            cliPath,
            host: hDecl,
            conditions: opts.conditions,
            dataRoot,
            hostSeed: nextSeed,
            nowNs,
            vpid,
          }),
      });
    }

    const sw = new ReplaySwitch({
      hosts: decl.hosts.map((h) => ({ name: h.name, nodes: h.nodes, dynamic: h.dynamic })),
      services: decl.services,
      links: decl.links,
      epochNs,
      horizonNs,
    });

    const session = new SystemSessionImpl({
      sw,
      hosts: spawnedHosts,
      seed,
      bug,
      urls,
      dataRoot,
      restoreOrchestrator,
      unregisterCleanup: () => unregisterCleanup(),
      ...(decl.test === undefined ? {} : { test: decl.test }),
    });
    if (controller) {
      unregisterCleanup = controller._registerCleanup(() => session.close());
    }

    await session.boot();
    return bindSystemSession(session);
  } catch (err) {
    unregisterCleanup();
    await Promise.allSettled(spawnedHosts.map((h) => h.transport.terminate()));
    try {
      fs.rmSync(dataRoot, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
    restoreOrchestrator();
    throw err;
  }
}

interface ComponentBrowserHostLike {
  componentDispatcher(outDir: string): SystemHostDispatcher;
}

function isComponentBrowserHost(v: unknown): v is ComponentBrowserHostLike {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as ComponentBrowserHostLike).componentDispatcher === "function"
  );
}

export async function openComponentWithController(
  controller: SystemOrchestratorController | null,
  componentFile: string,
  opts: OpenSystemOptions = {},
): Promise<DstSystemSession> {
  await ensureNodeLoader();
  const absFile = resolveTargetFile(componentFile, controller);
  const meta = ensureComponentBuild(absFile, {
    ...(opts.componentOut !== undefined ? { componentOut: opts.componentOut } : {}),
    ...(opts.tearBin !== undefined ? { tearBin: opts.tearBin } : {}),
  });

  const seed = normalizeSeed(opts.seed);
  const epochNs = opts.epochNs ?? meta.epochNs ?? TEAR_DEFAULT_EPOCH_NS;
  const horizonMs = opts.horizonMs ?? meta.horizonMs;
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tear-comp-"));

  const restoreOrchestrator = controller ? controller._suspendForOrchestrator() : () => {};
  let unregisterCleanup = () => {};
  let transport: InProcessHostTransport | null = null;

  try {
    // Allow host-entry.ts to construct BrowserHost cleanly even on first import without TEAR_COMPONENT_OUT.
    const prevRole = process.env["TEAR_ROLE"];
    const prevComp = process.env["TEAR_COMPONENT"];
    process.env["TEAR_ROLE"] = "driver";
    process.env["TEAR_COMPONENT"] = "1";
    let mod: Record<string, unknown>;
    try {
      mod = (await import(pathToFileURL(meta.hostEntry).href)) as Record<string, unknown>;
    } finally {
      if (prevRole === undefined) delete process.env["TEAR_ROLE"];
      else process.env["TEAR_ROLE"] = prevRole;
      if (prevComp === undefined) delete process.env["TEAR_COMPONENT"];
      else process.env["TEAR_COMPONENT"] = prevComp;
    }

    const def = mod["default"] as
      | {
          kind?: unknown;
          host?: unknown;
          node?: string;
          hosts?: Record<string, unknown>;
          services?: readonly string[];
          horizonMs?: number;
          epochNs?: bigint;
          test?: DstSystemTest<any, any>;
        }
      | undefined;
    const component = def !== undefined && typeof def === "object" && def !== null ? def : undefined;
    if (component?.kind !== "tear-test" || typeof component.hosts !== "object" || component.hosts === null) {
      throw new Error('openComponent(' + absFile + '): expected export default test({ hosts: { ' + meta.node + ': browser(...) }, ... })');
    }
    const test = component as unknown as DstSystemTest<any, any>;
    const hostNames = Object.keys(component.hosts);
    const node = component?.node ?? (hostNames.length === 1 ? hostNames[0]! : meta.node);
    const services = component?.services === undefined ? meta.services : [...component.services];
    const componentHorizonMs = opts.horizonMs ?? component?.horizonMs ?? meta.horizonMs;
    const componentHorizonNs = BigInt(componentHorizonMs) * MS_NS;
    const componentEpochNs = opts.epochNs ?? component?.epochNs ?? epochNs;
    const bug = normalizeBug(opts.bug, test?.bug ?? meta.bug);
    const rawHost = (component.hosts as Record<string, unknown>)[node];
    const resolvedHost = typeof rawHost === "function" ? await (rawHost as () => unknown)() : rawHost;
    if (!isComponentBrowserHost(resolvedHost)) {
      throw new Error(
        `openComponent(${absFile}): expected a BrowserHost with componentDispatcher() from ${meta.hostEntry}`,
      );
    }

    const dispatcher = resolvedHost.componentDispatcher(meta.outDir);
    const hostDecl: SystemHostDecl = {
      name: node,
      engine: "bun",
      nodes: [node],
      dynamic: [],
      preload: [],
      ring2Only: true,
    };
    transport = new InProcessHostTransport(dispatcher);
    const hostRuntime: SessionHostRuntime = {
      decl: hostDecl,
      transport,
      restarts: 0,
      baseVpid: virtualPidForHost(node),
    };

    const sw = new ReplaySwitch({
      hosts: [{ name: node, nodes: [node] }],
      services,
      links: { [node]: [...services] },
      epochNs: componentEpochNs,
      horizonNs: componentHorizonNs,
    });

    const session = new SystemSessionImpl({
      sw,
      hosts: [hostRuntime],
      seed,
      bug,
      urls: buildUrls([hostDecl], services),
      dataRoot,
      restoreOrchestrator,
      unregisterCleanup: () => unregisterCleanup(),
      ...(test === undefined ? {} : { test }),
    });
    if (controller) {
      unregisterCleanup = controller._registerCleanup(() => session.close());
    }

    await session.boot();
    return bindSystemSession(session);
  } catch (err) {
    unregisterCleanup();
    await transport?.close().catch(() => {});
    try {
      fs.rmSync(dataRoot, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
    restoreOrchestrator();
    throw err;
  }
}
