/**
 * `@tear/host/dst`: Shared Ring-3 deterministic simulation testing runtime for `@tear/host`,
 * `@tear/jest-runner`, and `@tear/vitest-pool`.
 *
 * Pure Node built-ins + shared `hooks.ts` / `BuiltinsRuntime` / `virtualTrialClock` — runs
 * natively under both Node 26 TypeScript stripping and Bun.
 */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { BuiltinsRuntime } from "../builtins/runtime.ts";
import { type SavedScheduleState, tearStorage, withoutGate } from "../builtins/async-boundary.ts";
import { StepScheduler } from "../schedule.ts";
import type { Schedule } from "../system/contract.ts";
import {
  type HookOptions,
  type TimerKind,
  attachRealm,
  installHooks,
  setTimeHandler,
  uninstallHooks,
  wrapBuiltins,
} from "../system/hooks.ts";
import {
  TEAR_DEFAULT_EPOCH_NS,
  TEAR_MAX_ALLOW_LOOPBACK_PORTS,
  TEAR_MODE,
  TEAR_NET_STRICT,
  type TearShm,
  capturedDetLibPath,
  isRing1Active,
  tearShm,
} from "../system/tear-shm.ts";
import { raw } from "../system/raw.ts";
import { type Host, type Test, TestFailure } from "../test.ts";
import type { OpenCall } from "../system/protocol.ts";
import { type VirtualTrialClock, virtualTrialClock } from "../virtual-clock.ts";
import { type ActOptions, type DstTestSession, type OpenTestOptions, openTest as openTestWithController } from "./host.ts";
import { decodeOpenCallBody } from "./body.ts";
import { fnv1a64 } from "./launcher.ts";
import {
  type DstStandin,
  type HeldStandinRequest,
  type RecordedStandinRequest,
  type StandinExchange,
  type StandinHandler,
  type StandinReply,
  type StandinSpec,
  createStandin,
  isOpenRequest,
} from "./standin.ts";
import type {
  ServiceReplySpec,
  ServiceStepOptions,
  ServiceWireFrame,
  StepScheduleOptions,
} from "./switch.ts";
import {
  type DstSystemSession,
  type OpenSystemOptions,
  type ServiceController,
  openComponentWithController,
  openSystemWithController,
} from "./system.ts";

export { attachRealm, type HookOptions, type TimerKind };
export type { Schedule };
export { type ActOptions, type DstTestSession, type OpenTestOptions, TestFailure };
export type {
  DstStandin,
  DstSystemSession,
  HeldStandinRequest,
  OpenSystemOptions,
  RecordedStandinRequest,
  ServiceController,
  ServiceReplySpec,
  ServiceStepOptions,
  ServiceWireFrame,
  StandinExchange,
  StandinHandler,
  StandinReply,
  StandinSpec,
  StepScheduleOptions,
};
export {
  TEAR_DEFAULT_EPOCH_NS,
  TEAR_MAX_ALLOW_LOOPBACK_PORTS,
  TEAR_MODE,
  TEAR_NET_STRICT,
  initTearShmFile,
} from "../system/tear-shm.ts";
export {
  type BuildDetExecArgsOptions,
  type CreateWorkerSandboxOptions,
  type DetEngine,
  type DetNetMode,
  type FindTearBinaryOptions,
  type ResolveTearDetEnvOptions,
  type TearDetEnv,
  type WorkerSandbox,
  buildDetExecArgs,
  cleanupWorkerSandbox,
  createWorkerSandbox,
  findTearBinary,
  fnv1a64,
  resolvePlaywrightBrowsersPath,
  resolveTearDetEnv,
  virtualPidForFile,
} from "./launcher.ts";

const MS_NS = 1_000_000n;
const MAX_U64_NS = (1n << 64n) - 1n;
const MAX_EPOCH_MS = 18_446_744_073_709;
const TEST_NODE = "app";
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
const scheduleScopeStorage = tearStorage<symbol>("dst.withSchedule");

export interface InitDstWorkerOptions {
  readonly suiteSeed?: bigint;
  readonly epochNs?: bigint;
  readonly dataDir?: string;
}

export interface BeginTestOptions {
  readonly file: string;
  readonly absFile?: string;
  readonly fullName: string;
  readonly seed?: bigint | number;
  readonly epochMs?: number;
  readonly schedule?: Schedule;
}

export interface EndTestOptions {
  readonly failOnLeakedTimers?: boolean;
  readonly cleanupTimeoutMs?: number;
}

export interface ConfigureDstOptions {
  readonly seed?: bigint | number;
  readonly epochMs?: number;
  readonly schedule?: Schedule;
}

/** Public per-test DST handle, 100% aligned with `VirtualHostClock` and compiled `tear export` repros. */
export interface DstHandle {
  readonly seed: bigint;
  readonly dataDir: string;
  nowMs(): number;
  nowNs(): bigint;
  elapsedMs(): number;
  advanceMs(ms: number): Promise<void>;
  advanceToNextTimer(): Promise<number | null>;
  runAllTimers(opts?: { maxMs?: number; maxTimers?: number }): Promise<number>;
  pendingTimers(): { kind: TimerKind; dueMs: number; refd: boolean }[];
  pendingTimerCount(): number;
  configure(opts: ConfigureDstOptions): void;
  withSchedule<T>(schedule: Schedule, fn: () => Promise<T> | T): Promise<T>;
  /** Passes while `fn` throws `knownBug(name)`: a test exported from a run that hit one expects it. */
  expectKnownBug(name: string, fn: () => unknown): Promise<void>;
  openSqlite(dbPath?: string): unknown;
  allowLoopbackPort(port: number): () => void;
  standin(name: string, spec?: StandinSpec): Promise<DstStandin>;
}

interface CloseableDb {
  close(): void;
  loadExtension?(path: string, entryPoint?: string): void;
}

interface ActiveTestState {
  readonly file: string;
  readonly absFile: string | null;
  readonly fullName: string;
  seed: bigint;
  epochNs: bigint;
  schedule: Schedule | undefined;
  runtime: BuiltinsRuntime;
  trial: VirtualTrialClock;
  orchestratorSuspensions: number;
  readonly openedSqlites: Set<CloseableDb>;
  readonly allowedPorts: Map<number, number>;
  readonly scheduleStack: symbol[];
  readonly hostScheduleStack: Array<{ token: symbol; saved: SavedScheduleState; prevSchedule: Schedule | undefined }>;
  readonly cleanupCallbacks: Set<() => Promise<void> | void>;
  endingPromise: Promise<void> | null;
}

function toSeedBigInt(seed: bigint | number, where: string): bigint {
  if (typeof seed === "bigint") return BigInt.asUintN(64, seed);
  if (typeof seed !== "number" || !Number.isFinite(seed) || !Number.isSafeInteger(seed)) {
    throw new RangeError(`${where}: seed ${String(seed)} must be a finite safe integer or bigint`);
  }
  return BigInt.asUintN(64, BigInt(seed));
}

function toEpochNs(epochMs: number, where: string): bigint {
  if (typeof epochMs !== "number" || !Number.isFinite(epochMs) || !Number.isInteger(epochMs) || epochMs < 0) {
    throw new RangeError(`${where}: epochMs ${String(epochMs)} must be a finite non-negative integer`);
  }
  const ns = BigInt(epochMs) * MS_NS;
  if (ns > MAX_U64_NS) {
    throw new RangeError(`${where}: epochMs ${String(epochMs)} exceeds u64 nanosecond limit (${MAX_EPOCH_MS})`);
  }
  return ns;
}

function trialGenForSeed(seed: bigint): number {
  return (Number(BigInt.asUintN(32, seed)) >>> 0) || 1;
}

function wipeDirectoryContents(dir: string): void {
  if (!dir) return;
  withoutGate(() => {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  });
}

function syncTrialClockToShm(trial: VirtualTrialClock, getShm: () => TearShm | null): void {
  const origSetNowNs = trial.clock.setNowNs.bind(trial.clock);
  trial.clock.setNowNs = (t: bigint) => {
    origSetNowNs(t);
    getShm()?.writeRealtimeNs(t);
  };
}

const DST_HOOK_OPTIONS: HookOptions = {
  trafficPolicy: "ring1",
  allowVmRealms: true,
  allowNativeAddons: true,
  perTrialMonotonicOrigin: true,
};

/**
 * Worker-scoped DST lifecycle controller. Installed once at worker startup via {@link initDstWorker},
 * keeping outer `hooks.ts` descriptors stable across tests while resetting per-test virtual time,
 * RNG, SHM state, data directory, SQLite handles, and loopback port allowances.
 */
export class DstController {
  readonly suiteSeed: bigint;
  readonly defaultEpochNs: bigint;
  readonly dataDir: string;

  private shm: TearShm | null = null;
  private monoBaseNs = 0n;
  private monoHighWaterNs = 0n;
  private activeTest: ActiveTestState | null = null;
  private readonly standins = new Set<DstStandin>();
  private disposed = false;

  constructor(opts: InitDstWorkerOptions = {}) {
    this.suiteSeed = BigInt.asUintN(
      64,
      opts.suiteSeed ?? (process.env["TEAR_DST_SEED"] ? BigInt(process.env["TEAR_DST_SEED"]) : 1n),
    );
    this.defaultEpochNs = opts.epochNs ?? (process.env["TEAR_DST_EPOCH_NS"] ? BigInt(process.env["TEAR_DST_EPOCH_NS"]) : TEAR_DEFAULT_EPOCH_NS);
    this.dataDir = opts.dataDir ?? process.env["TEAR_DATA_DIR"] ?? "";

    wrapBuiltins();
    this.shm = tearShm();
    installHooks(this, DST_HOOK_OPTIONS);
    if (this.shm !== null) {
      this.shm.writeMode(TEAR_MODE.PATCH);
      this.shm.writeNetStrict(TEAR_NET_STRICT.EXTERNAL);
    }
  }

  /** Monotonic high-water mark (ns) preserved across tests in this worker. */
  get highWaterMonoNs(): bigint {
    return this.monoHighWaterNs;
  }

  /** Current test's monotonic base (ns) written to `TEAR_SHM->mono_base_ns`. */
  get currentMonoBaseNs(): bigint {
    return this.monoBaseNs;
  }

  /** Absolute path of the currently executing test file, if provided by the runner. */
  get activeTestAbsFile(): string | null {
    return this.activeTest?.absFile ?? null;
  }

  private requireActiveTest(): ActiveTestState {
    if (this.activeTest === null) {
      throw new Error("@tear/host/dst: no active DST test (call initDstWorker() and _beginTest() first)");
    }
    return this.activeTest;
  }

  private getShm(): TearShm | null {
    if (this.shm === null) this.shm = tearShm();
    return this.shm;
  }

  private syncTrialGen(shm: TearShm, seed: bigint): void {
    // Force Ring 1 to observe a 0 -> gen transition so sync_trial_gen_locked() always zeroes
    // g_path_gens even on same-seed re-runs, then write the deterministic seed-derived trial_gen.
    shm.writeTrialGen(0);
    withoutGate(() => {
      try {
        fs.statSync(this.dataDir || shm.path);
      } catch {
        // Best-effort stat to trigger Ring 1 sync_trial_gen_locked().
      }
    });
    shm.writeTrialGen(trialGenForSeed(seed));
  }

  private mountRuntime(seed: bigint, epochNs: bigint, schedule?: Schedule): { runtime: BuiltinsRuntime; trial: VirtualTrialClock } {
    const runtime = new BuiltinsRuntime({ ambientPump: true });
    const trial = virtualTrialClock(runtime, TEST_NODE, epochNs);
    syncTrialClockToShm(trial, () => this.getShm());
    runtime.install(seed, trial.clock);
    try {
      if (schedule !== undefined) runtime.begin(TEST_NODE, schedule);
      runtime.enter(TEST_NODE);
    } catch (err) {
      runtime.uninstall();
      throw err;
    }
    return { runtime, trial };
  }

  /** Begins a deterministic test trial, resetting SHM, virtual clock, RNG, and `dataDir`. */
  _beginTest(opts: BeginTestOptions): void {
    if (this.disposed) throw new Error("@tear/host/dst: DstController has been disposed");
    if (this.activeTest !== null) {
      throw new Error(
        `@tear/host/dst: concurrent tests cannot share one DST worker; use sequential test() or isolate: "test" (active: "${this.activeTest.fullName}", incoming: "${opts.fullName}")`,
      );
    }

    const testSeed = opts.seed !== undefined
      ? toSeedBigInt(opts.seed, "dst._beginTest")
      : fnv1a64(`${this.suiteSeed}\0${opts.file}\0${opts.fullName}`);
    const epochNs = opts.epochMs !== undefined
      ? toEpochNs(opts.epochMs, "dst._beginTest")
      : this.defaultEpochNs;
    if (opts.schedule !== undefined) {
      new StepScheduler().begin(opts.schedule);
    }

    // 1. Wipe contents of dataDir BEFORE resetting trial_gen so unlinking prior test's files
    // never bumps Ring 1's g_path_gens under the new test's trial_gen.
    wipeDirectoryContents(this.dataDir);

    // 2. Advance monoBaseNs monotonically (never decreases across tests).
    this.monoBaseNs = this.monoHighWaterNs;

    // 3. Sync Ring-1 SHM state for the new test.
    const shm = this.getShm();
    if (shm !== null) {
      shm.writeMonoBaseNs(this.monoBaseNs);
      shm.writeSeed(testSeed);
      shm.writeRngCounter(0n);
      shm.writePrivRngCounter(0n);
      shm.writeNextTimerNs(0n);
      shm.writeRealtimeNs(epochNs);
      // Writing epoch_ns triggers Ring 1's pwrite hook (resets rng_counter & bumps trial_gen);
      // force a 0 -> deterministic trial_gen transition so fs.statSync().ino is -t invariant.
      shm.writeEpochNs(epochNs);
      this.syncTrialGen(shm, testSeed);
      shm.writeVpidAlloc(shm.readVpid() + 1n);
      shm.writeNetStrict(TEAR_NET_STRICT.ALL);
      shm.writeAllowLoopbackPorts([]);
    }

    // 4. Mount fresh BuiltinsRuntime + virtualTrialClock and enter "test".
    const { runtime, trial } = this.mountRuntime(testSeed, epochNs, opts.schedule);

    this.activeTest = {
      file: opts.file,
      absFile: opts.absFile ? path.resolve(opts.absFile) : null,
      fullName: opts.fullName,
      seed: testSeed,
      epochNs,
      schedule: opts.schedule,
      runtime,
      trial,
      orchestratorSuspensions: 0,
      openedSqlites: new Set(),
      allowedPorts: new Map(),
      scheduleStack: [],
      hostScheduleStack: [],
      cleanupCallbacks: new Set(),
      endingPromise: null,
    };
  }

  private teardownActiveTest(active: ActiveTestState): void {
    // 4. Close all SQLite handles opened via dst.openSqlite().
    for (const db of active.openedSqlites) {
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
    active.openedSqlites.clear();
    active.allowedPorts.clear();
    this.standins.clear();

    // 5. Exit "test" and uninstall trial runtime WITHOUT uninstalling outer hooks.ts descriptors
    // (this DstController remains registered as a holder).
    setTimeHandler(null);
    active.runtime.uninstall();

    // 6. Immediately reset SHM so runner IPC / Vitest sendTasksUpdateThrottled never stalls.
    // Write realtime_ns BEFORE mono_base_ns so Ring 1's g_mono_floor never observes a dip.
    const shm = this.getShm();
    if (shm !== null) {
      shm.writeMode(TEAR_MODE.PATCH);
      shm.writeRealtimeNs(this.defaultEpochNs);
      shm.writeMonoBaseNs(this.monoHighWaterNs);
      if (active.epochNs !== this.defaultEpochNs) {
        shm.writeEpochNs(this.defaultEpochNs);
      }
      shm.writeNetStrict(TEAR_NET_STRICT.EXTERNAL);
      shm.writeAllowLoopbackPorts([]);
    }
  }

  /** Ends the active test trial, closing open hosts/standins, draining pending local I/O & floating rejections, checking leaked timers, closing resources, and resetting SHM. */
  _endTest(opts: EndTestOptions = {}): Promise<void> {
    const active = this.activeTest;
    if (active === null) return Promise.resolve();
    if (active.endingPromise !== null) return active.endingPromise;

    const run = async (): Promise<void> => {
      let cleanupError: { hasError: true; error: unknown } | { hasError: false } = { hasError: false };
      let capturedFailure: { hasFailure: true; error: unknown } | { hasFailure: false } = { hasFailure: false };
      let leakedError: Error | null = null;
      try {
        // 0. Close any open host sessions and stand-in servers in LIFO order while the test runtime
        // is still active so host.close() can read the virtual clock and stand-in ports release cleanly.
        const cleanupTimeoutMs =
          typeof opts.cleanupTimeoutMs === "number" && Number.isFinite(opts.cleanupTimeoutMs) && opts.cleanupTimeoutMs > 0
            ? opts.cleanupTimeoutMs
            : DEFAULT_CLEANUP_TIMEOUT_MS;
        while (active.cleanupCallbacks.size > 0) {
          const cleanups = [...active.cleanupCallbacks].reverse();
          active.cleanupCallbacks.clear();
          for (const fn of cleanups) {
            let timer: ReturnType<typeof raw.setTimeout> | undefined;
            try {
              const work = Promise.resolve().then(() => fn());
              await Promise.race([
                work,
                new Promise<never>((_, reject) => {
                  timer = raw.setTimeout(() => {
                    reject(new Error(`dst cleanup callback timed out after ${cleanupTimeoutMs}ms`));
                  }, cleanupTimeoutMs);
                  (timer as { unref?: () => void }).unref?.();
                }),
              ]);
            } catch (err) {
              if (!cleanupError.hasError) cleanupError = { hasError: true, error: err };
            } finally {
              if (timer !== undefined) raw.clearTimeout(timer);
            }
          }
        }

        // 1. Drain any in-flight local I/O (e.g. fire-and-forget async crypto/fs ops) and flush
        // microtask + macrotask turns while "test" is still active so floating rejections are
        // attributed strictly to this test and never leak into the next test.
        await active.runtime.drainLocalIo(TEST_NODE);

        // 2. Capture any uncaught queueMicrotask throw or unhandled rejection recorded on the node.
        capturedFailure = active.runtime.takeNodeFailure(TEST_NODE);

        // 3. Capture monotonic high-water mark so next test's Ring-1 CLOCK_MONOTONIC never regresses.
        const elapsed = active.trial.clock.nowNs() - active.epochNs;
        const endMono = this.monoBaseNs + (elapsed > 0n ? elapsed : 0n);
        if (endMono > this.monoHighWaterNs) {
          this.monoHighWaterNs = endMono;
        }

        // 4. Check for leaked ref'd pending timers if requested (exclude abort-timeout which is ref'd on Bun).
        if (opts.failOnLeakedTimers === true) {
          const leaked = active.runtime.pendingTimers(TEST_NODE).filter((t) => t.refd && t.kind !== "abort-timeout");
          if (leaked.length > 0) {
            const detail = leaked.map((t) => `${t.kind}@${Number(t.dueNs / MS_NS)}ms`).join(", ");
            leakedError = new Error(
              `Leaked ${leaked.length} ref'd timer(s) after test "${active.fullName}": ${detail}`,
            );
          }
        }
      } finally {
        this.activeTest = null;
        this.teardownActiveTest(active);
      }

      if (capturedFailure.hasFailure) throw capturedFailure.error;
      if (cleanupError.hasError) throw cleanupError.error;
      if (leakedError !== null) throw leakedError;
    };

    active.endingPromise = run();
    return active.endingPromise;
  }

  /** Tears down this controller and releases its hold on `hooks.ts` (primarily for unit tests). */
  dispose(): void {
    if (this.disposed) return;
    const active = this.activeTest;
    if (active !== null) {
      while (active.cleanupCallbacks.size > 0) {
        const cleanups = [...active.cleanupCallbacks].reverse();
        active.cleanupCallbacks.clear();
        for (const fn of cleanups) {
          try {
            const res = fn();
            if (res && typeof (res as Promise<void>).catch === "function") {
              (res as Promise<void>).catch(() => {});
            }
          } catch {
            // Best-effort cleanup on synchronous dispose.
          }
        }
      }
      this.activeTest = null;
      this.teardownActiveTest(active);
    }
    this.disposed = true;
    uninstallHooks(this);
    if (getActiveController() === this) {
      setActiveController(null);
    }
  }

  // --- DstHandle implementation methods ---

  get seed(): bigint {
    return this.requireActiveTest().seed;
  }

  get schedule(): Schedule | undefined {
    return this.requireActiveTest().schedule;
  }

  nowMs(): number {
    return this.requireActiveTest().trial.handle.nowMs();
  }

  nowNs(): bigint {
    return this.requireActiveTest().trial.handle.nowNs();
  }

  elapsedMs(): number {
    const active = this.requireActiveTest();
    return Number((active.trial.clock.nowNs() - active.epochNs) / MS_NS);
  }

  async advanceMs(ms: number): Promise<void> {
    const active = this.requireActiveTest();
    await active.trial.handle.advanceMs(ms);
    this.getShm()?.writeRealtimeNs(active.trial.clock.nowNs());
  }

  async advanceToNextTimer(): Promise<number | null> {
    const active = this.requireActiveTest();
    const delta = await active.trial.handle.advanceToNextTimer();
    this.getShm()?.writeRealtimeNs(active.trial.clock.nowNs());
    return delta;
  }

  async runAllTimers(opts?: { maxMs?: number; maxTimers?: number }): Promise<number> {
    const active = this.requireActiveTest();
    const fired = await active.trial.handle.runAllTimers(opts);
    this.getShm()?.writeRealtimeNs(active.trial.clock.nowNs());
    return fired;
  }

  pendingTimers(): { kind: TimerKind; dueMs: number; refd: boolean }[] {
    return this.requireActiveTest().trial.handle.pendingTimers();
  }

  pendingTimerCount(): number {
    return this.pendingTimers().length;
  }

  configure(opts: ConfigureDstOptions): void {
    const active = this.requireActiveTest();
    if (active.runtime.isAdvancing(TEST_NODE)) {
      throw new Error("dst.configure: cannot reconfigure while a clock move is in progress");
    }
    const nextSeed = opts.seed !== undefined ? toSeedBigInt(opts.seed, "dst.configure") : active.seed;
    const nextEpochNs = opts.epochMs !== undefined ? toEpochNs(opts.epochMs, "dst.configure") : active.epochNs;
    const nextSchedule = "schedule" in opts ? opts.schedule : active.schedule;
    if (nextSchedule !== undefined) {
      new StepScheduler().begin(nextSchedule);
    }
    const capturedFailure = active.runtime.takeNodeFailure(TEST_NODE);

    // Preserve monotonic high-water mark across mid-test configure() so Ring 1 CLOCK_MONOTONIC never dips.
    const elapsed = active.trial.clock.nowNs() - active.epochNs;
    const curMono = this.monoBaseNs + (elapsed > 0n ? elapsed : 0n);
    if (curMono > this.monoHighWaterNs) {
      this.monoHighWaterNs = curMono;
    }
    this.monoBaseNs = this.monoHighWaterNs;

    // Tear down current trial runtime and re-mount with updated seed/epoch/schedule.
    setTimeHandler(null);
    active.runtime.uninstall();

    const shm = this.getShm();
    if (shm !== null) {
      shm.writeMonoBaseNs(this.monoBaseNs);
      shm.writeSeed(nextSeed);
      shm.writeRngCounter(0n);
      shm.writePrivRngCounter(0n);
      shm.writeNextTimerNs(0n);
      shm.writeRealtimeNs(nextEpochNs);
      shm.writeEpochNs(nextEpochNs);
      this.syncTrialGen(shm, nextSeed);
      shm.writeVpidAlloc(shm.readVpid() + 1n);
    }

    const { runtime, trial } = this.mountRuntime(nextSeed, nextEpochNs, nextSchedule);
    active.seed = nextSeed;
    active.epochNs = nextEpochNs;
    active.schedule = nextSchedule;
    active.hostScheduleStack.length = 0;
    active.runtime = runtime;
    active.trial = trial;

    if (capturedFailure.hasFailure) throw capturedFailure.error;
  }

  async withSchedule<T>(schedule: Schedule, fn: () => Promise<T> | T): Promise<T> {
    const active = this.requireActiveTest();
    const stack = active.scheduleStack;
    if (stack.length > 0 && scheduleScopeStorage.getStore() !== stack[stack.length - 1]) {
      throw new Error("dst.withSchedule: concurrent overlapping withSchedule() calls are not allowed; await or nest them");
    }
    const token = Symbol("withSchedule");
    const prevSchedule = active.schedule;
    const saved = active.runtime.pushSchedule(TEST_NODE, schedule);
    stack.push(token);
    active.schedule = schedule;
    try {
      const result = await scheduleScopeStorage.run(token, () => fn());
      await active.runtime.drainAsyncGate(TEST_NODE);
      return result;
    } finally {
      if (stack[stack.length - 1] === token) stack.pop();
      else {
        const idx = stack.lastIndexOf(token);
        if (idx !== -1) stack.splice(idx, 1);
      }
      active.schedule = prevSchedule;
      active.runtime.restoreSchedule(TEST_NODE, saved);
    }
  }

  openSqlite(dbPath = ":memory:"): unknown {
    const active = this.requireActiveTest();
    let resolvedPath = dbPath;
    if (
      dbPath !== "" &&
      dbPath !== ":memory:" &&
      !dbPath.startsWith("file:") &&
      !path.isAbsolute(dbPath) &&
      this.dataDir !== ""
    ) {
      resolvedPath = path.resolve(this.dataDir, dbPath);
    }
    const require = createRequire(import.meta.url);
    const nodeSqlite = require("node:sqlite") as {
      DatabaseSync: new (location: string, options?: { allowExtension?: boolean }) => CloseableDb;
    };
    const detLib = capturedDetLibPath();
    const wantExt = isRing1Active() && detLib !== null;
    const db = wantExt
      ? new nodeSqlite.DatabaseSync(resolvedPath, { allowExtension: true })
      : new nodeSqlite.DatabaseSync(resolvedPath);
    if (wantExt && detLib !== null && typeof db.loadExtension === "function") {
      try {
        db.loadExtension(detLib, "sqlite3_tearsqlite_init");
      } catch {
        // Already loaded by wrapSqlite or unsupported by SQLite build.
      }
    }
    active.openedSqlites.add(db);
    return db;
  }

  allowLoopbackPort(port: number): () => void {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError(`dst.allowLoopbackPort: invalid port ${String(port)} (expected integer 1..65535)`);
    }
    const active = this.requireActiveTest();
    const prev = active.allowedPorts.get(port) ?? 0;
    if (prev === 0 && active.allowedPorts.size >= TEAR_MAX_ALLOW_LOOPBACK_PORTS) {
      throw new RangeError(`dst.allowLoopbackPort: at most ${TEAR_MAX_ALLOW_LOOPBACK_PORTS} loopback ports may be open simultaneously`);
    }
    active.allowedPorts.set(port, prev + 1);
    this.getShm()?.writeAllowLoopbackPorts([...active.allowedPorts.keys()]);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.activeTest !== active) return;
      const cur = active.allowedPorts.get(port) ?? 0;
      if (cur <= 1) active.allowedPorts.delete(port);
      else active.allowedPorts.set(port, cur - 1);
      this.getShm()?.writeAllowLoopbackPorts([...active.allowedPorts.keys()]);
    };
  }

  /**
   * @internal Suspends Ring-1 virtual time (`TEAR_MODE.PASSTHROUGH`) and uninstalls the
   * worker's Ring-2 `BuiltinsRuntime` while orchestrating child host processes or in-process
   * Chromium (`openSystem()` / `openComponent()`). Returns an idempotent restore callback.
   */
  _suspendForOrchestrator(): () => void {
    const active = this.activeTest;
    if (active === null) {
      const shm = this.getShm();
      if (shm !== null) shm.writeMode(TEAR_MODE.PASSTHROUGH);
      let restored = false;
      return () => {
        if (restored) return;
        restored = true;
        this.getShm()?.writeMode(TEAR_MODE.PATCH);
      };
    }
    if (active.orchestratorSuspensions === 0) {
      setTimeHandler(null);
      active.runtime.uninstall();
      this.getShm()?.writeMode(TEAR_MODE.PASSTHROUGH);
    }
    active.orchestratorSuspensions += 1;
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      if (this.activeTest !== active) return;
      active.orchestratorSuspensions = Math.max(0, active.orchestratorSuspensions - 1);
      if (active.orchestratorSuspensions === 0) {
        const shm = this.getShm();
        if (shm !== null) {
          shm.writeMode(TEAR_MODE.PATCH);
          shm.writeRealtimeNs(active.trial.clock.nowNs());
        }
        active.runtime.install(active.seed, active.trial.clock);
        active.runtime.enter(TEST_NODE);
      }
    };
  }

  /** @internal Registers a per-test cleanup callback invoked automatically in LIFO order by `_endTest()`. */
  _registerCleanup(fn: () => Promise<void> | void): () => void {
    const active = this.requireActiveTest();
    active.cleanupCallbacks.add(fn);
    return () => {
      active.cleanupCallbacks.delete(fn);
    };
  }

  /** @internal Pushes a host session schedule onto the active `BuiltinsRuntime` until the returned restore callback runs (FIFO-safe). */
  _pushHostSchedule(schedule: Schedule): () => void {
    const active = this.requireActiveTest();
    new StepScheduler().begin(schedule);
    const runtime = active.runtime;
    const token = Symbol("hostSchedule");
    const prevSchedule = active.schedule;
    const saved = runtime.pushSchedule(TEST_NODE, schedule);
    active.hostScheduleStack.push({ token, saved, prevSchedule });
    active.schedule = schedule;
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      if (this.activeTest !== active || active.runtime !== runtime) return;
      const stack = active.hostScheduleStack;
      const idx = stack.findIndex((entry) => entry.token === token);
      if (idx === -1) return;
      const entry = stack[idx]!;
      if (idx === stack.length - 1) {
        stack.pop();
        active.schedule = entry.prevSchedule;
        runtime.restoreSchedule(TEST_NODE, entry.saved);
      } else {
        stack.splice(idx, 1);
        const above = stack[idx]!;
        above.saved = entry.saved;
        above.prevSchedule = entry.prevSchedule;
      }
    };
  }

  /** @internal Runs a `clock: "virtual"` host callback through `BuiltinsRuntime.run()` on the host's own random stream, draining 0ms timers, setImmediate, and localIo. */
  async _runVirtual<A>(host: string, invoke: () => A | Promise<A>): Promise<A> {
    const active = this.requireActiveTest();
    active.runtime.drawAs(TEST_NODE, host);
    const ran = await active.runtime.run(TEST_NODE, invoke, active.trial.clock.nowNs());
    if (ran.done) return ran.value;
    const val = await ran.result;
    active.runtime.drawAs(TEST_NODE, host);
    const tail = await active.runtime.run(TEST_NODE, () => val, active.trial.clock.nowNs());
    return tail.done ? tail.value : await tail.result;
  }

  /** @internal Runs a `clock: "virtual"` host `observe()` through `BuiltinsRuntime.observe()` on the host's own random stream, without firing already-due future timers. */
  async _observeVirtual<A>(host: string, invoke: () => A | Promise<A>): Promise<A> {
    const active = this.requireActiveTest();
    active.runtime.drawAs(TEST_NODE, host);
    const ran = await active.runtime.observe(TEST_NODE, invoke, active.trial.clock.nowNs());
    return ran.done ? ran.value : await ran.result;
  }

  /** @internal Drains ready ops in the active test node's `AsyncBoundaryScheduler`. */
  async _drainAsyncGate(): Promise<void> {
    const active = this.requireActiveTest();
    await active.runtime.drainAsyncGate(TEST_NODE);
  }

  standin(name: string, spec?: StandinSpec): Promise<DstStandin> {
    this.requireActiveTest();
    return createStandin(this, name, spec).then((created) => {
      this.standins.add(created);
      return created;
    });
  }

  /** The calls the app has open at its stand-ins, in arrival order per service. */
  _openCalls(): OpenCall[] {
    const out: OpenCall[] = [];
    for (const standin of this.standins) {
      standin.requests.forEach((request, i) => {
        if (!isOpenRequest(request)) return;
        const headers: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(request.headers)) {
          if (value !== undefined) headers[name] = value;
        }
        out.push({
          id: `${standin.name}#${i + 1}`,
          service: standin.name,
          method: request.method,
          path: request.path,
          headers,
          body: decodeStandinBody(headers, request.rawBody),
          started: true,
        });
      });
    }
    return out;
  }
}

/** A recorded request's body: the shared `OpenCall.body` rule in {@link decodeOpenCallBody}. */
function decodeStandinBody(headers: Record<string, string | string[]>, bytes: Uint8Array): unknown {
  const raw = headers["content-type"];
  return decodeOpenCallBody((Array.isArray(raw) ? raw[0] : raw) ?? "", bytes);
}

const CONTROLLER_KEY = Symbol.for("@tear/host/dst/active-controller");
type ProcessWithController = typeof process & { [CONTROLLER_KEY]?: DstController | null };

function getActiveController(): DstController | null {
  return (process as ProcessWithController)[CONTROLLER_KEY] ?? null;
}

function setActiveController(controller: DstController | null): void {
  (process as ProcessWithController)[CONTROLLER_KEY] = controller;
}

/**
 * Initializes the worker-scoped {@link DstController} once per worker process (idempotent).
 * Stored on `process[Symbol.for("@tear/host/dst/active-controller")]` so outer Node realms,
 * Jest `vm.Context` realms, and Vite module runners share the exact same controller instance.
 */
export function initDstWorker(opts?: InitDstWorkerOptions): DstController {
  const existing = getActiveController();
  if (existing !== null) return existing;
  const created = new DstController(opts);
  setActiveController(created);
  return created;
}

/** Returns the active {@link DstController}, or `null` if {@link initDstWorker} has not been called. */
export function currentDstController(): DstController | null {
  return getActiveController();
}

function requireController(): DstController {
  const existing = getActiveController();
  if (existing === null) {
    throw new Error("@tear/host/dst: DST worker not initialized (call initDstWorker() first)");
  }
  return existing;
}

async function expectKnownBug(name: string, fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (error) {
    // Not `instanceof`, because in Jest the error can come from another realm.
    const failure = (error as Partial<TestFailure> | null | undefined)?.failure;
    if (failure?.knownBug === true && failure.name === name) return;
    throw error;
  }
  throw new Error(`known bug ${name} no longer happens here: if it's fixed, remove its knownBug() call and export this test again`);
}

/** Unified public DST handle for tests and `tear export` compiled repros. */
export const dst: DstHandle = {
  get seed(): bigint {
    return requireController().seed;
  },
  get dataDir(): string {
    return requireController().dataDir;
  },
  nowMs: () => requireController().nowMs(),
  nowNs: () => requireController().nowNs(),
  elapsedMs: () => requireController().elapsedMs(),
  advanceMs: (ms: number) => requireController().advanceMs(ms),
  advanceToNextTimer: () => requireController().advanceToNextTimer(),
  runAllTimers: (opts?: { maxMs?: number; maxTimers?: number }) => requireController().runAllTimers(opts),
  pendingTimers: () => requireController().pendingTimers(),
  pendingTimerCount: () => requireController().pendingTimerCount(),
  configure: (opts: ConfigureDstOptions) => requireController().configure(opts),
  withSchedule: <T>(schedule: Schedule, fn: () => Promise<T> | T) => requireController().withSchedule(schedule, fn),
  expectKnownBug,
  openSqlite: (dbPath?: string) => requireController().openSqlite(dbPath),
  allowLoopbackPort: (port: number) => requireController().allowLoopbackPort(port),
  standin: (name: string, spec?: StandinSpec) => requireController().standin(name, spec),
};

/**
 * Opens a `test()` definition inside the active DST test, over its local hosts, wiring `seed`,
 * `bug`, `services` and the trial's clock, and running `check` at quiet after open and every
 * step. Closes the hosts automatically on `DstController._endTest()`.
 */
export function openTest<A, S, H extends Record<string, Host<any, any, any, any>> = Record<string, Host<any, any, any, any>>>(
  test: Test<A, S, H>,
  opts?: OpenTestOptions,
): Promise<DstTestSession<A, S>> {
  return openTestWithController(requireController(), test, opts);
}

/**
 * Opens a multi-host `*.system.ts` system under deterministic replay control (`ReplaySwitch`),
 * spawning each host in its own child process over `TEAR_CHANNEL_FDS` with isolated Ring-1 SHM
 * (or `TEAR_NO_CHILD_PRELOAD=1` for `ring2Only` hosts) and automatic cleanup on `_endTest()`.
 */
export function openSystem(
  systemFile: string,
  opts?: OpenSystemOptions,
): Promise<DstSystemSession> {
  return openSystemWithController(getActiveController(), systemFile, opts);
}

/**
 * Opens a single-file `*.tear.tsx` / `*.tear.jsx` component test in-process via
 * `BrowserHost.componentDispatcher()` and Tear's shared build cache, returning the same
 * `DstSystemSession` handle as {@link openSystem}.
 */
export function openComponent(
  componentFile: string,
  opts?: OpenSystemOptions,
): Promise<DstSystemSession> {
  return openComponentWithController(getActiveController(), componentFile, opts);
}
