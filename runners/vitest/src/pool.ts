/**
 * Official Vitest 5 custom pool for deterministic simulation testing (DST).
 *
 * Implements Vitest's `PoolWorker` interface directly (zero runtime import of `vitest/node`)
 * and launches each worker through `tear det exec` (Rings 0-2) with an ephemeral per-worker
 * `TEAR_SHM` + sandbox directory and Node `--import` preload.
 */
import { type ChildProcess, fork, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type {
  PoolOptions,
  PoolRunnerInitializer,
  PoolWorker,
  WorkerRequest,
} from "vitest/node";
import {
  TEAR_DEFAULT_EPOCH_NS,
  TEAR_NET_STRICT,
  type TearDetEnv,
  type WorkerSandbox,
  buildDetExecArgs,
  cleanupWorkerSandbox,
  createWorkerSandbox,
  findTearBinary,
  resolvePlaywrightBrowsersPath,
  resolveTearDetEnv,
  virtualPidForFile,
} from "@tear/host/dst";

const MS_NS = 1_000_000n;
const DEFAULT_WATCHDOG_MS = 60_000;
const SIGKILL_TIMEOUT_MS = 5_000;
const PIPE_ERROR_EXIT_GRACE_MS = 200;
const MODULE_EXT = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const PRELOAD_URL = new URL(`./preload${MODULE_EXT}`, import.meta.url).href;
const SETUP_FILE_PATH = fileURLToPath(new URL(`./setup${MODULE_EXT}`, import.meta.url));
const SETUP_SPECIFIERS = new Set(["@anomaly/tear/vitest/setup", "@tear/vitest-pool/setup"]);
const TEAR_SHM_VPID_OFFSET = 80;

const activeWorkers = new Set<TearPoolWorker>();
let signalHooksInstalled = false;

function installSignalHooks(): void {
  if (signalHooksInstalled) return;
  signalHooksInstalled = true;
  const cleanupAll = (): void => {
    for (const worker of activeWorkers) {
      worker.forceCleanupSync();
    }
    activeWorkers.clear();
  };
  process.once("exit", cleanupAll);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.prependOnceListener(sig, () => {
      cleanupAll();
      if (process.listenerCount(sig) === 0) {
        process.kill(process.pid, sig);
      }
    });
  }
}

function updateSandboxVpid(shmPath: string, vpid: bigint): void {
  const vppid = vpid > 1n ? vpid - 1n : 1n;
  const vpidAlloc = vpid + 1n;
  const buf = Buffer.allocUnsafe(24);
  buf.writeBigUInt64LE(BigInt.asUintN(64, vpid), 0);
  buf.writeBigUInt64LE(BigInt.asUintN(64, vppid), 8);
  buf.writeBigUInt64LE(BigInt.asUintN(64, vpidAlloc), 16);
  let fd: number | undefined;
  try {
    fd = fs.openSync(shmPath, "r+");
    fs.writeSync(fd, buf, 0, 24, TEAR_SHM_VPID_OFFSET);
  } catch {
    // Best-effort update; worker retains initial sandbox vpid if SHM is unavailable.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Isolation granularity for `@tear/vitest-pool`:
 * - `"file"` (default): Vitest runs each test file in a fresh isolated worker process.
 * - `"test"`: in addition to per-file worker isolation and per-test `DstController` reset,
 *   calls `vi.resetModules()` before each test. Note that `vi.resetModules()` resets Vitest's
 *   module cache for dynamic `await import(...)` calls, not static top-level ES module bindings
 *   already imported at file evaluation time.
 */
export type TearIsolateMode = "file" | "test";

export interface TearPoolOptions {
  /** Path to the `tear` CLI binary. Defaults to `$TEAR_BIN`, `node_modules/.bin/tear`, or `PATH`. */
  readonly tearBin?: string;
  /** Suite seed used to derive deterministic per-test seeds. Defaults to `$TEAR_DST_SEED` or `1n`. */
  readonly seed?: bigint | number;
  /** Default virtual epoch in milliseconds since Unix epoch. */
  readonly epochMs?: number;
  /** Default virtual epoch in nanoseconds since Unix epoch (takes precedence over `epochMs`). */
  readonly epochNs?: bigint;
  /** Real wall-clock timeout per active worker request in ms (defaults to `$TEAR_DST_WATCHDOG_MS` or `60_000`). */
  readonly watchdogMs?: number;
  /** Fail a test if it leaves ref'd pending virtual timers. Defaults to `$TEAR_DST_FAIL_ON_LEAKED_TIMERS === "1"`. */
  readonly failOnLeakedTimers?: boolean;
  /**
   * Isolation granularity: `"file"` (default, fresh worker per file) or `"test"`
   * (also calls `vi.resetModules()` before each test, resetting dynamic `await import(...)`
   * singletons without affecting static top-level ES module bindings).
   */
  readonly isolate?: TearIsolateMode;
  /** Skip Linux user/net/uts `unshare()` in `tear det exec`. */
  readonly noNamespaces?: boolean;
}

interface ResolvedPoolOptions {
  readonly tearBin: string | undefined;
  readonly suiteSeed: bigint;
  readonly epochNs: bigint;
  readonly watchdogMs: number;
  readonly failOnLeakedTimers: boolean;
  readonly isolate: TearIsolateMode;
  readonly noNamespaces: boolean;
}

const MAX_U64 = (1n << 64n) - 1n;
const MAX_EPOCH_MS = 18_446_744_073_709;

function parseSeed(seed: bigint | number | undefined): bigint {
  if (seed !== undefined) {
    if (typeof seed === "number") {
      if (!Number.isFinite(seed) || !Number.isSafeInteger(seed) || seed < 0) {
        throw new RangeError(
          `@tear/vitest-pool: seed must be a finite non-negative safe integer (or u64 bigint), got ${String(seed)}`,
        );
      }
      return BigInt(seed);
    }
    if (seed < 0n || seed > MAX_U64) {
      throw new RangeError(
        `@tear/vitest-pool: seed must be within [0, 2^64 - 1], got ${String(seed)}`,
      );
    }
    return seed;
  }
  const envSeed = process.env["TEAR_DST_SEED"];
  if (envSeed && envSeed.trim().length > 0) {
    return BigInt.asUintN(64, BigInt(envSeed.trim()));
  }
  return 1n;
}

function validateEpochMs(epochMs: number): number {
  if (!Number.isFinite(epochMs) || !Number.isInteger(epochMs) || epochMs < 0 || epochMs > MAX_EPOCH_MS) {
    throw new RangeError(
      `@tear/vitest-pool: epochMs must be a finite integer in [0, ${MAX_EPOCH_MS}], got ${String(epochMs)}`,
    );
  }
  return epochMs;
}

function validateWatchdogMs(watchdogMs: number): number {
  if (!Number.isFinite(watchdogMs) || watchdogMs <= 0) {
    throw new RangeError(
      `@tear/vitest-pool: watchdogMs must be a finite positive number, got ${String(watchdogMs)}`,
    );
  }
  return watchdogMs;
}

function parseEpochNs(opts: TearPoolOptions): bigint {
  if (opts.epochNs !== undefined) {
    if (opts.epochNs < 0n || opts.epochNs > MAX_U64) {
      throw new RangeError(
        `@tear/vitest-pool: epochNs must be within [0, 2^64 - 1], got ${String(opts.epochNs)}`,
      );
    }
    return opts.epochNs;
  }
  if (opts.epochMs !== undefined) return BigInt(validateEpochMs(opts.epochMs)) * MS_NS;
  const envEpoch = process.env["TEAR_DST_EPOCH_NS"];
  if (envEpoch && envEpoch.trim().length > 0) return BigInt(envEpoch.trim());
  return TEAR_DEFAULT_EPOCH_NS;
}

function parseWatchdogMs(watchdogMs: number | undefined): number {
  if (watchdogMs !== undefined) return validateWatchdogMs(watchdogMs);
  const envWatchdog = process.env["TEAR_DST_WATCHDOG_MS"];
  if (envWatchdog && envWatchdog.trim().length > 0) {
    const parsed = Number(envWatchdog.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_WATCHDOG_MS;
}

function resolvePoolOptions(opts: TearPoolOptions = {}): ResolvedPoolOptions {
  return {
    tearBin: opts.tearBin,
    suiteSeed: parseSeed(opts.seed),
    epochNs: parseEpochNs(opts),
    watchdogMs: parseWatchdogMs(opts.watchdogMs),
    failOnLeakedTimers:
      opts.failOnLeakedTimers ?? process.env["TEAR_DST_FAIL_ON_LEAKED_TIMERS"] === "1",
    isolate: opts.isolate ?? (process.env["TEAR_DST_ISOLATE"] === "test" ? "test" : "file"),
    noNamespaces: opts.noNamespaces ?? false,
  };
}

/** Collects Linux descendant PIDs (via /proc PPID tree) and detached setsid grandchildren tagged with sandboxRoot. */
function findLinuxWorkerDescendants(rootPid: number | undefined, sandboxRoot: string | undefined): number[] {
  if (process.platform !== "linux") return [];
  const targets = new Set<number>();
  const childrenByPpid = new Map<number, number[]>();
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  const selfPid = process.pid;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const p = Number(entry);
    if (!Number.isSafeInteger(p) || p <= 1 || p === selfPid) continue;
    if (rootPid !== undefined) {
      try {
        const stat = fs.readFileSync(`/proc/${p}/stat`, "utf8");
        const closeParen = stat.lastIndexOf(")");
        if (closeParen !== -1) {
          const rest = stat.slice(closeParen + 2).split(" ");
          const ppid = Number(rest[1]);
          if (Number.isSafeInteger(ppid) && ppid > 0) {
            let list = childrenByPpid.get(ppid);
            if (!list) {
              list = [];
              childrenByPpid.set(ppid, list);
            }
            list.push(p);
          }
        }
      } catch {
        // Process exited concurrently.
      }
    }
    if (sandboxRoot !== undefined && sandboxRoot.length > 0) {
      try {
        const env = fs.readFileSync(`/proc/${p}/environ`, "utf8");
        if (env.includes(`${sandboxRoot}/`) || env.includes(`${sandboxRoot}\0`)) {
          targets.add(p);
        }
      } catch {
        // Permission denied or process exited.
      }
    }
  }
  if (rootPid !== undefined) {
    const queue: number[] = [rootPid];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      const kids = childrenByPpid.get(cur);
      if (!kids) continue;
      for (const kid of kids) {
        if (!targets.has(kid)) {
          targets.add(kid);
          queue.push(kid);
        }
      }
    }
  }
  if (rootPid !== undefined) targets.delete(rootPid);
  return [...targets];
}

/** Terminates the worker and its entire descendant process tree (including detached setsid grandchildren). */
function killWorkerTree(child: ChildProcess, sandboxRoot?: string): void {
  const pid = child.pid;
  if (process.platform === "win32") {
    if (pid !== undefined) {
      try {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // Fall through to direct kill.
      }
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    return;
  }
  const descendants = findLinuxWorkerDescendants(pid, sandboxRoot);
  if (pid !== undefined) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Process group already gone or not a leader.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
  for (const descPid of descendants) {
    try {
      process.kill(-descPid, "SIGKILL");
    } catch {
      // Not a process group leader or already exited.
    }
    try {
      process.kill(descPid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

function streamFlushed(stream: Readable): Promise<void> {
  if (stream.destroyed || stream.readableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      stream.off("end", done);
      stream.off("close", done);
      stream.off("error", done);
      resolve();
    };
    stream.once("end", done);
    stream.once("close", done);
    stream.once("error", done);
  });
}

class TearPoolWorker implements PoolWorker {
  readonly name = "tear";
  readonly cacheFs = true;

  private readonly entrypoint: string;
  private readonly execArgv: string[];
  private readonly env: Partial<NodeJS.ProcessEnv>;
  private readonly stdout: NodeJS.WriteStream;
  private readonly stderr: NodeJS.WriteStream;
  private readonly poolOpts: ResolvedPoolOptions;
  private readonly detEnv: TearDetEnv;
  private readonly workerKey: string;
  private readonly projectRoot: string;

  private readonly _errorEmitter = new EventEmitter();
  private _pipeErrorTimer: ReturnType<typeof setTimeout> | undefined;
  private _fork: ChildProcess | undefined;
  private sandbox: WorkerSandbox | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private cleaned = false;

  constructor(options: PoolOptions, poolOpts: ResolvedPoolOptions, detEnv: TearDetEnv, workerIndex: number) {
    this.execArgv = options.execArgv;
    this.env = options.env;
    this.stdout = options.project.vitest.logger.outputStream as NodeJS.WriteStream;
    this.stderr = options.project.vitest.logger.errorStream as NodeJS.WriteStream;
    this.entrypoint = path.resolve(options.distPath, "workers/forks.js");
    this.poolOpts = poolOpts;
    this.detEnv = detEnv;
    const baseKey = options.project.name || "tear-dst";
    this.workerKey = `${baseKey}#${workerIndex}`;
    this.projectRoot = options.project.config.root || process.cwd();
  }

  canReuse(): boolean {
    return false;
  }

  private get fork(): ChildProcess {
    if (!this._fork) {
      throw new Error("The child process was torn down or never initialized.");
    }
    return this._fork;
  }

  on(event: string, callback: (...args: unknown[]) => void): void {
    if (event === "error") this._errorEmitter.on("error", callback);
    else this.fork.on(event, callback);
  }

  off(event: string, callback: (...args: unknown[]) => void): void {
    if (event === "error") this._errorEmitter.off("error", callback);
    else this.fork.off(event, callback);
  }

  send(message: WorkerRequest): void {
    const child = this.fork;
    if (message?.type === "start") {
      // Vitest 5.1.1+ checks openInMainProcess || isInspectorOpen() on each module fetch.
      // Request inline source maps for this worker so dynamic imports never need inspector.url().
      // Leave inspector.enabled and the project's shared config alone.
      const { context } = message;
      const { config } = context;
      const inspector = { ...config.inspector, openInMainProcess: true };
      child.send({ ...message, context: { ...context, config: { ...config, inspector } } });
      return;
    }
    if (
      message !== null &&
      typeof message === "object" &&
      (message.type === "run" || message.type === "collect")
    ) {
      const files = (message as { context?: { files?: Array<{ filepath?: string }> } }).context?.files;
      const firstFile = files?.[0]?.filepath;
      if (typeof firstFile === "string" && firstFile.length > 0 && this.sandbox !== null) {
        const relFile = path.relative(this.projectRoot, firstFile).replace(/\\/g, "/");
        updateSandboxVpid(this.sandbox.shmPath, virtualPidForFile(relFile));
      }
      this.armWatchdog(child);
    }
    child.send(message);
  }

  deserialize(data: unknown): unknown {
    return data;
  }

  async start(): Promise<void> {
    if (this._fork) return;
    installSignalHooks();

    const sandbox = createWorkerSandbox({
      suiteSeed: this.poolOpts.suiteSeed,
      relFile: this.workerKey,
      epochNs: this.poolOpts.epochNs,
      vpid: virtualPidForFile(this.workerKey),
      netStrict: TEAR_NET_STRICT.EXTERNAL,
    });
    this.sandbox = sandbox;
    this.cleaned = false;
    activeWorkers.add(this);

    const pwBrowsersPath = resolvePlaywrightBrowsersPath(process.env);
    const workerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.env,
      ...(pwBrowsersPath !== undefined && !this.env?.["PLAYWRIGHT_BROWSERS_PATH"]
        ? { PLAYWRIGHT_BROWSERS_PATH: pwBrowsersPath }
        : {}),
      TEAR_DST_SEED: String(this.poolOpts.suiteSeed),
      TEAR_DST_EPOCH_NS: String(this.poolOpts.epochNs),
      TEAR_DST_FAIL_ON_LEAKED_TIMERS: this.poolOpts.failOnLeakedTimers ? "1" : "0",
      TEAR_DST_ISOLATE: this.poolOpts.isolate,
      TEAR_DST_ROOT: this.projectRoot,
    };
    // Prevent outer preload/options and stale seed vars from leaking into the jailed worker.
    const stripKeys = new Set([
      "TEAR_SEED",
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "LD_AUDIT",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_FORCE_FLAT_NAMESPACE",
      "TEAR_SAVED_DYLD_INSERT",
    ]);
    if (process.platform === "win32") {
      for (const k of Object.keys(workerEnv)) {
        if (stripKeys.has(k.toUpperCase())) delete workerEnv[k];
      }
    } else {
      for (const k of stripKeys) {
        delete workerEnv[k];
      }
    }

    const detExecArgv = buildDetExecArgs(this.detEnv, sandbox, {
      nodePath: process.execPath,
      extraExecArgv: ["--import", PRELOAD_URL, ...this.execArgv],
      net: "loopback",
      noNamespaces: this.poolOpts.noNamespaces,
    });

    const child = fork(this.entrypoint, [], {
      execPath: this.detEnv.tearBin,
      execArgv: detExecArgv,
      env: workerEnv,
      stdio: "pipe",
      serialization: "advanced",
      detached: process.platform !== "win32",
    });
    this._fork = child;

    child.on("error", this.emitError);
    child.on("message", this.onWorkerMessage);
    child.once("exit", (_code, signal) => {
      this.clearWatchdog();
      // Always reap the worker's process group even when the leader already exited
      // or was externally SIGKILLed so descendant trees never survive or hold pipes open.
      killWorkerTree(child, this.sandbox?.root);
      if (signal !== null) {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      this.cleanupSandbox();
    });

    if (child.stdout) {
      this.stdout.setMaxListeners(1 + this.stdout.getMaxListeners());
      child.stdout.pipe(this.stdout, { end: false });
    }
    if (child.stderr) {
      this.stderr.setMaxListeners(1 + this.stderr.getMaxListeners());
      child.stderr.pipe(this.stderr, { end: false });
    }

    // Arm watchdog for worker startup; cleared once worker reports "started".
    this.armWatchdog(child);
  }

  async stop(): Promise<void> {
    this.clearWatchdog();
    if (this._pipeErrorTimer !== undefined) {
      clearTimeout(this._pipeErrorTimer);
      this._pipeErrorTimer = undefined;
    }
    const child = this._fork;
    const sandboxRoot = this.sandbox?.root;
    if (!child) {
      this.cleanupSandbox();
      return;
    }

    try {
      const waitForExit = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once("exit", () => resolve());
      });

      const sigkillTimeout = setTimeout(() => killWorkerTree(child, sandboxRoot), SIGKILL_TIMEOUT_MS);
      sigkillTimeout.unref();
      try {
        child.kill();
      } catch {
        // Already exited.
      }
      await waitForExit;
      clearTimeout(sigkillTimeout);

      // Reap any lingering descendant subprocesses in the worker's process group before flushing.
      killWorkerTree(child, sandboxRoot);

      if (child.stdout) {
        await streamFlushed(child.stdout);
        child.stdout.unpipe(this.stdout);
        this.stdout.setMaxListeners(Math.max(0, this.stdout.getMaxListeners() - 1));
      }
      if (child.stderr) {
        await streamFlushed(child.stderr);
        child.stderr.unpipe(this.stderr);
        this.stderr.setMaxListeners(Math.max(0, this.stderr.getMaxListeners() - 1));
      }
    } finally {
      killWorkerTree(child, sandboxRoot);
      child.off("error", this.emitError);
      child.off("message", this.onWorkerMessage);
      this._fork = undefined;
      this.cleanupSandbox();
    }
  }

  private readonly onWorkerMessage = (msg: unknown): void => {
    if (msg === null || typeof msg !== "object") return;
    const rec = msg as Record<string, unknown>;
    if (rec["__vitest_worker_response__"] !== true) return;
    const type = rec["type"];
    if (type === "started" || type === "testfileFinished" || type === "stopped") {
      this.clearWatchdog();
    }
  };

  private readonly emitError = (error: NodeJS.ErrnoException): void => {
    const code = error.code;
    if (code === "EPIPE" || code === "ERR_IPC_CHANNEL_CLOSED") {
      if (this._pipeErrorTimer !== undefined) return;
      this._pipeErrorTimer = setTimeout(() => {
        this._pipeErrorTimer = undefined;
        const child = this._fork;
        if (
          child &&
          child.exitCode === null &&
          child.signalCode === null &&
          this._errorEmitter.listenerCount("error") > 0
        ) {
          this._errorEmitter.emit("error", error);
        }
      }, PIPE_ERROR_EXIT_GRACE_MS);
      this._pipeErrorTimer.unref();
      return;
    }
    this._errorEmitter.emit("error", error);
  };

  private armWatchdog(child: ChildProcess): void {
    this.clearWatchdog();
    const ms = this.poolOpts.watchdogMs;
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      if (child.exitCode === null && child.signalCode === null) {
        process.stderr.write(
          `[tear/vitest-pool] worker pid=${child.pid ?? "unknown"} exceeded watchdogMs=${ms}ms; terminating\n`,
        );
        killWorkerTree(child, this.sandbox?.root);
        // Destroy pipes so grandchildren inheriting stdout/stderr can never stall stop().
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
    }, ms);
    this.watchdogTimer.unref();
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  forceCleanupSync(): void {
    this.clearWatchdog();
    if (this._pipeErrorTimer !== undefined) {
      clearTimeout(this._pipeErrorTimer);
      this._pipeErrorTimer = undefined;
    }
    const child = this._fork;
    if (child !== undefined) {
      killWorkerTree(child, this.sandbox?.root);
      child.stdout?.destroy();
      child.stderr?.destroy();
      this._fork = undefined;
    }
    this.cleanupSandbox();
  }

  private cleanupSandbox(): void {
    activeWorkers.delete(this);
    if (this.cleaned || this.sandbox === null) return;
    this.cleaned = true;
    const sb = this.sandbox;
    this.sandbox = null;
    cleanupWorkerSandbox(sb);
  }
}

/**
 * Creates a Vitest 5 custom pool that executes tests inside tear Rings 0-3 DST workers.
 *
 * Prefer `tearVitestPlugin(opts)` so `testTimeout`, `hookTimeout`, `isolate: true`,
 * `setupFiles`, and `test.server.deps.external` are configured automatically.
 */
export function tearPool(opts: TearPoolOptions = {}): PoolRunnerInitializer {
  const resolved = resolvePoolOptions(opts);
  let cachedDetEnv: TearDetEnv | null = null;
  const getDetEnv = (rootDir: string): TearDetEnv => {
    if (cachedDetEnv === null) {
      cachedDetEnv = resolveTearDetEnv({
        tearBin: resolved.tearBin ?? findTearBinary(rootDir),
        engine: "node",
        seed: resolved.suiteSeed,
        net: "loopback",
      });
    }
    return cachedDetEnv;
  };

  let nextWorkerIndex = 0;

  return {
    name: "tear",
    createPoolWorker: (options: PoolOptions) =>
      new TearPoolWorker(options, resolved, getDetEnv(options.project.config.root || process.cwd()), nextWorkerIndex++),
  };
}

interface ViteUserConfigLike {
  test?: {
    pool?: PoolRunnerInitializer | string;
    isolate?: boolean;
    testTimeout?: number;
    hookTimeout?: number;
    setupFiles?: string | string[];
    server?: {
      deps?: {
        external?: (string | RegExp)[];
      };
    };
  };
}

/**
 * Externalize `@tear/host` so Vitest's SSR module runner shares the exact same Node ESM
 * module instance (and `DstController` / `hooks.ts` / `tear-shm.ts` singletons) initialized
 * by `--import @tear/vitest-pool/preload`.
 */
const EXTERNAL_HOST_DEPS: (string | RegExp)[] = [
  /@anomaly\/tear/,
  /[\\/]npm[\\/]tear[\\/]dist[\\/]/,
  /@tear\/host/,
  /[\\/]hosts[\\/]typescript[\\/]src[\\/]/,
];

function isSetupFileEntry(entry: string, root: string): boolean {
  if (entry === SETUP_FILE_PATH || SETUP_SPECIFIERS.has(entry)) return true;
  try {
    return path.resolve(root, entry) === SETUP_FILE_PATH;
  } catch {
    return false;
  }
}

/**
 * Vite/Vitest plugin that configures a Vitest project for deterministic simulation testing
 * in 3 lines: sets `test.pool = tearPool(opts)`, enforces `isolate: true`, disables real-time
 * `testTimeout` / `hookTimeout` (unless explicitly set), prepends `@tear/vitest-pool/setup`
 * at index 0 of `test.setupFiles`, and externalizes `@tear/host`.
 */
export function tearVitestPlugin(opts: TearPoolOptions = {}): {
  readonly name: string;
  config(userConfig: ViteUserConfigLike): ViteUserConfigLike;
  configResolved(resolvedConfig: ViteUserConfigLike & { root?: string }): void;
} {
  const pool = tearPool(opts);
  return {
    name: "@tear/vitest-pool",
    config(userConfig: ViteUserConfigLike): ViteUserConfigLike {
      const existing = userConfig.test?.setupFiles;
      const existingList = Array.isArray(existing)
        ? existing
        : typeof existing === "string"
          ? [existing]
          : [];
      const hasSetup = existingList.some((entry) => isSetupFileEntry(entry, process.cwd()));

      const existingExternal: unknown = userConfig.test?.server?.deps?.external;
      const preserveExternalAll = existingExternal === true;
      const existingExternalList: (string | RegExp)[] = Array.isArray(existingExternal)
        ? (existingExternal as (string | RegExp)[])
        : typeof existingExternal === "string" || existingExternal instanceof RegExp
          ? [existingExternal]
          : [];
      const mergedExternal = [...existingExternalList, ...EXTERNAL_HOST_DEPS];

      return {
        test: {
          ...(userConfig.test?.pool === undefined ? { pool } : {}),
          ...(userConfig.test?.isolate === undefined ? { isolate: true } : {}),
          testTimeout: userConfig.test?.testTimeout ?? 0,
          hookTimeout: userConfig.test?.hookTimeout ?? 0,
          ...(hasSetup ? {} : { setupFiles: [SETUP_FILE_PATH] }),
          ...(preserveExternalAll
            ? {}
            : {
                server: {
                  deps: {
                    external: mergedExternal,
                  },
                },
              }),
        },
      };
    },
    configResolved(resolvedConfig: ViteUserConfigLike & { root?: string }): void {
      const testCfg = resolvedConfig.test;
      if (!testCfg) return;
      const activePool = testCfg.pool;
      const isTearPool =
        activePool === pool ||
        (activePool !== null &&
          typeof activePool === "object" &&
          (activePool as { name?: unknown }).name === "tear");
      if (!isTearPool) return;

      if (testCfg.isolate === false) {
        throw new Error(
          "@tear/vitest-pool requires `test.isolate = true`; `--no-isolate` / `isolate: false` is not supported because DST workers cannot be reused across files.",
        );
      }

      const root = resolvedConfig.root || process.cwd();
      const raw = testCfg.setupFiles;
      const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
      const rest = list.filter((entry) => !isSetupFileEntry(entry, root));
      testCfg.setupFiles = [SETUP_FILE_PATH, ...rest];
    },
  };
}
