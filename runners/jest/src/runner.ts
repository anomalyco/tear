import { type ChildProcess, fork, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CallbackTestRunnerInterface,
  Config,
  OnTestFailure,
  OnTestStart,
  OnTestSuccess,
  Test,
  TestRunnerContext,
  TestRunnerOptions,
  TestWatcher,
} from "jest-runner";
import { TEAR_NET_STRICT } from "@tear/host/dst";
import {
  type TearDetEnv,
  type WorkerSandbox,
  buildDetExecArgs,
  cleanupWorkerSandbox,
  createWorkerSandbox,
  resolvePlaywrightBrowsersPath,
  resolveTearDetEnv,
  virtualPidForFile,
} from "@tear/host/dst/launcher";
import type { IsolateAction } from "./globals.d.ts";
import {
  extractRawRunnerOptions,
  parseRunnerOptions,
  resolveEpochNs,
  resolveFailOnLeakedTimers,
  resolveIsolateMode,
  resolveSuiteSeed,
  resolveWatchdogMs,
  type TearJestRunnerOptions,
} from "./options.ts";

type TestResult = Parameters<OnTestSuccess>[1];

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULE_EXT = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const WORKER_PATH = path.join(here, `worker${MODULE_EXT}`);
const MAX_JEST_TIMEOUT = 2_147_483_647;

const liveChildren = new Set<ChildProcess>();
const activeSandboxes = new Set<WorkerSandbox>();
const childSandboxRoot = new WeakMap<ChildProcess, string>();
let exitHookInstalled = false;

function findLinuxDescendants(rootPid: number, sandboxRoot: string | undefined): number[] {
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
    if (sandboxRoot !== undefined && sandboxRoot.length > 0) {
      try {
        const env = fs.readFileSync(`/proc/${p}/environ`, "utf8");
        if (env.includes(`${sandboxRoot}/`) || env.includes(`${sandboxRoot}\0`)) targets.add(p);
      } catch {
        // Permission denied or process exited.
      }
    }
  }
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
  targets.delete(rootPid);
  return [...targets];
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      // Fallback below.
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    return;
  }
  const descendants = findLinuxDescendants(pid, childSandboxRoot.get(child));
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Process group already gone.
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
      // Not a group leader or already exited.
    }
    try {
      process.kill(descPid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

function cleanupAllResources(): void {
  for (const c of liveChildren) {
    killProcessTree(c);
  }
  liveChildren.clear();
  for (const sb of activeSandboxes) {
    cleanupWorkerSandbox(sb);
  }
  activeSandboxes.clear();
}

function installProcessCleanupHooks(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", cleanupAllResources);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.prependOnceListener(sig, () => {
      cleanupAllResources();
      if (process.listenerCount(sig) === 0) {
        process.kill(process.pid, sig);
      }
    });
  }
}

function trackChild(child: ChildProcess): () => void {
  installProcessCleanupHooks();
  liveChildren.add(child);
  return () => {
    liveChildren.delete(child);
  };
}

function serializeContext(ctx: TestRunnerContext): Record<string, unknown> {
  return {
    ...ctx,
    changedFiles: ctx.changedFiles ? [...ctx.changedFiles] : undefined,
    sourcesRelatedToTestsInChangedFiles: ctx.sourcesRelatedToTestsInChangedFiles
      ? [...ctx.sourcesRelatedToTestsInChangedFiles]
      : undefined,
  };
}

function buildWorkerEnv(
  suiteSeed: bigint,
  epochNs: bigint,
  failOnLeakedTimers: boolean,
): NodeJS.ProcessEnv {
  const pwBrowsersPath = resolvePlaywrightBrowsersPath(process.env);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(pwBrowsersPath !== undefined ? { PLAYWRIGHT_BROWSERS_PATH: pwBrowsersPath } : {}),
    TEAR_DST_SEED: String(suiteSeed),
    TEAR_DST_EPOCH_NS: String(epochNs),
    TEAR_DST_FAIL_ON_LEAKED_TIMERS: failOnLeakedTimers ? "1" : "0",
    FORCE_COLOR: process.env["FORCE_COLOR"] ?? (process.stdout.isTTY ? "1" : "0"),
    JEST_WORKER_ID: process.env["JEST_WORKER_ID"] ?? "1",
  };
  // Strip outer preload/options and stale seed vars (SHM carries the deterministic seed).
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
    for (const k of Object.keys(env)) {
      if (stripKeys.has(k.toUpperCase())) delete env[k];
    }
  } else {
    for (const k of stripKeys) {
      delete env[k];
    }
  }
  return env;
}

interface IndexedTestResult {
  readonly index: number;
  readonly result: TestResult;
}

function mergePerTestResults(
  discoveryResult: TestResult,
  perTestResults: readonly IndexedTestResult[],
): TestResult {
  const mergedAssertions = discoveryResult.testResults.slice();
  for (const { index, result } of perTestResults) {
    const executed = result.testResults[index];
    if (executed !== undefined) {
      mergedAssertions[index] = executed;
    }
  }

  let numPassingTests = 0;
  let numFailingTests = 0;
  let numPendingTests = 0;
  let numTodoTests = 0;
  for (const a of mergedAssertions) {
    if (a.status === "passed") numPassingTests++;
    else if (a.status === "failed") numFailingTests++;
    else if (a.status === "todo") numTodoTests++;
    else numPendingTests++;
  }

  const failureMessages: string[] = [];
  const seenFailureMessages = new Set<string>();
  let firstExecError = discoveryResult.testExecError;
  for (const { result } of perTestResults) {
    if (typeof result.failureMessage === "string" && result.failureMessage.length > 0) {
      const key = result.failureMessage.trim();
      if (!seenFailureMessages.has(key)) {
        seenFailureMessages.add(key);
        failureMessages.push(result.failureMessage);
      }
    }
    if (result.testExecError !== undefined) {
      if (firstExecError === undefined) {
        firstExecError = result.testExecError;
      } else if (
        typeof result.testExecError.message === "string" &&
        !seenFailureMessages.has(result.testExecError.message.trim())
      ) {
        seenFailureMessages.add(result.testExecError.message.trim());
        failureMessages.push(result.testExecError.message);
      }
    }
  }

  const snapshot = {
    added: 0,
    fileDeleted: false,
    matched: 0,
    unchecked: 0,
    uncheckedKeys: [] as string[],
    unmatched: 0,
    updated: 0,
  };
  // Under isolate: "test", jest-circus already calls markSnapshotsAsCheckedForTest for
  // every skipped test, so each worker reports only truly unchecked/obsolete keys for its
  // own executed test plus file-level obsolete keys. Deduplicate across workers via set union.
  const allUncheckedKeys = new Set<string>();
  let maxUncheckedWithoutKeys = 0;
  let sawSnapshot = false;
  for (const { result } of perTestResults) {
    if (result.snapshot) {
      sawSnapshot = true;
      snapshot.added += result.snapshot.added;
      snapshot.fileDeleted = snapshot.fileDeleted || result.snapshot.fileDeleted;
      snapshot.matched += result.snapshot.matched;
      snapshot.unmatched += result.snapshot.unmatched;
      snapshot.updated += result.snapshot.updated;
      const keys = Array.isArray(result.snapshot.uncheckedKeys)
        ? result.snapshot.uncheckedKeys
        : [];
      if (keys.length > 0) {
        for (const k of keys) allUncheckedKeys.add(k);
      } else {
        maxUncheckedWithoutKeys = Math.max(maxUncheckedWithoutKeys, result.snapshot.unchecked);
      }
    }
  }
  if (sawSnapshot) {
    if (allUncheckedKeys.size > 0) {
      snapshot.uncheckedKeys = [...allUncheckedKeys];
      snapshot.unchecked = snapshot.uncheckedKeys.length;
    } else {
      snapshot.unchecked = maxUncheckedWithoutKeys;
    }
  }

  const consoleLogs = perTestResults.flatMap(({ result }) => result.console ?? []);
  const start = perTestResults.length > 0
    ? perTestResults[0]!.result.perfStats.start
    : discoveryResult.perfStats.start;
  const end = perTestResults.length > 0
    ? perTestResults[perTestResults.length - 1]!.result.perfStats.end
    : discoveryResult.perfStats.end;

  return {
    ...discoveryResult,
    skipped: perTestResults.length === 0 ? discoveryResult.skipped : false,
    ...(firstExecError !== undefined ? { testExecError: firstExecError } : {}),
    console: consoleLogs.length > 0 ? consoleLogs : undefined,
    failureMessage: failureMessages.length > 0 ? failureMessages.join("\n") : null,
    numFailingTests,
    numPassingTests,
    numPendingTests,
    numTodoTests,
    snapshot,
    perfStats: {
      ...discoveryResult.perfStats,
      start,
      end,
      runtime: Math.max(0, end - start),
    },
    testResults: mergedAssertions,
  };
}

interface WorkerRunOutput {
  readonly result: TestResult;
  readonly discoveredIndices?: number[];
}

export class TearJestRunner implements CallbackTestRunnerInterface {
  readonly supportsEventEmitters = false;
  readonly isSerial: boolean;

  private readonly _globalConfig: Config.GlobalConfig;
  private readonly _context: TestRunnerContext;
  private readonly _detEnvCache = new Map<string, TearDetEnv>();

  constructor(globalConfig: Config.GlobalConfig, context?: TestRunnerContext) {
    this._globalConfig = globalConfig;
    this._context = context ?? {};
    this.isSerial = (globalConfig.maxWorkers ?? 1) <= 1;
  }

  private _getDetEnv(opts: TearJestRunnerOptions, suiteSeed: bigint): TearDetEnv {
    const net = opts.net ?? "loopback";
    const key = `${opts.tearBin ?? ""}\0${suiteSeed}\0${net}`;
    let cached = this._detEnvCache.get(key);
    if (cached === undefined) {
      cached = resolveTearDetEnv({
        ...(opts.tearBin !== undefined ? { tearBin: opts.tearBin } : {}),
        engine: "node",
        seed: suiteSeed,
        net,
      });
      this._detEnvCache.set(key, cached);
    }
    return cached;
  }

  async runTests(
    tests: Array<Test>,
    watcher: TestWatcher,
    onStart: OnTestStart,
    onResult: OnTestSuccess,
    onFailure: OnTestFailure,
    options?: TestRunnerOptions,
  ): Promise<void> {
    if (tests.length === 0) return;

    const runInBand = (this._globalConfig as { runInBand?: boolean }).runInBand;
    const forceSerial = runInBand !== undefined
      ? (runInBand || this.isSerial)
      : (Boolean(options?.serial) || this.isSerial);
    const maxWorkers = forceSerial
      ? 1
      : Math.max(1, this._globalConfig.maxWorkers || 1);
    const concurrency = Math.min(maxWorkers, tests.length);

    const inFlight = new Set<ChildProcess>();
    const killInFlight = (): void => {
      for (const child of inFlight) {
        killProcessTree(child);
      }
    };
    const onWatcherChange = (state: { interrupted?: boolean }): void => {
      if (state?.interrupted) {
        killInFlight();
      }
    };
    if (typeof watcher.on === "function") {
      watcher.on("change", onWatcherChange);
    }

    try {
      let nextIndex = 0;
      const workerLoop = async (): Promise<void> => {
        while (true) {
          if (watcher.isInterrupted()) return;
          const idx = nextIndex++;
          if (idx >= tests.length) return;
          const test = tests[idx]!;
          await onStart(test);
          try {
            const result = await this._runTest(test, watcher, inFlight);
            if (watcher.isInterrupted()) return;
            await onResult(test, result);
          } catch (err) {
            if (watcher.isInterrupted()) return;
            const error = err instanceof Error ? err : new Error(String(err));
            await onFailure(test, {
              message: error.message,
              stack: error.stack ?? null,
              type: error.name || "Error",
            });
          }
        }
      };

      const workers: Array<Promise<void>> = [];
      for (let i = 0; i < concurrency; i++) {
        workers.push(workerLoop());
      }
      await Promise.all(workers);
    } finally {
      const emitter = watcher as unknown as {
        removeListener?: (event: string, listener: (state: { interrupted?: boolean }) => void) => void;
        off?: (event: string, listener: (state: { interrupted?: boolean }) => void) => void;
      };
      if (typeof emitter.removeListener === "function") {
        emitter.removeListener("change", onWatcherChange);
      } else if (typeof emitter.off === "function") {
        emitter.off("change", onWatcherChange);
      }
    }
  }

  private async _runTest(
    test: Test,
    watcher: TestWatcher,
    inFlight: Set<ChildProcess>,
  ): Promise<TestResult> {
    const config = test.context.config;
    const rawOpts = extractRawRunnerOptions(
      config as {
        testEnvironmentOptions?: Record<string, unknown>;
        globals?: Record<string, unknown>;
      },
    );
    const opts = parseRunnerOptions(rawOpts);
    const suiteSeed = resolveSuiteSeed(opts);
    const epochNs = resolveEpochNs(opts);
    const isolate = resolveIsolateMode(opts);
    const detEnv = this._getDetEnv(opts, suiteSeed);

    if (isolate === "file") {
      const { result } = await this._runInColdWorker(test, detEnv, opts, suiteSeed, epochNs, inFlight);
      return result;
    }

    // isolate === "test": discover runnable leaf indices without executing test bodies,
    // then execute each runnable leaf in its own cold Ring 0-2 worker by leaf index.
    const discovery = await this._runInColdWorker(
      test,
      detEnv,
      opts,
      suiteSeed,
      epochNs,
      inFlight,
      { mode: "discover" },
    );
    if (discovery.result.testExecError) {
      return discovery.result;
    }

    const runnableIndices = discovery.discoveredIndices ?? [];
    if (runnableIndices.length === 0) {
      return discovery.result;
    }

    const perTestResults: IndexedTestResult[] = [];
    for (const index of runnableIndices) {
      if (watcher.isInterrupted()) break;
      const single = await this._runInColdWorker(
        test,
        detEnv,
        opts,
        suiteSeed,
        epochNs,
        inFlight,
        { mode: "runIndex", index },
      );
      perTestResults.push({ index, result: single.result });
    }
    return mergePerTestResults(discovery.result, perTestResults);
  }

  private async _runInColdWorker(
    test: Test,
    detEnv: TearDetEnv,
    opts: TearJestRunnerOptions,
    suiteSeed: bigint,
    epochNs: bigint,
    inFlight: Set<ChildProcess>,
    isolateAction?: IsolateAction,
  ): Promise<WorkerRunOutput> {
    const config = test.context.config;
    const relFile = path.relative(config.rootDir, test.path).replace(/\\/g, "/");
    installProcessCleanupHooks();
    const sandbox = createWorkerSandbox({
      suiteSeed,
      relFile,
      epochNs,
      vpid: virtualPidForFile(relFile),
      netStrict: TEAR_NET_STRICT.EXTERNAL,
    });
    activeSandboxes.add(sandbox);

    const extraExecArgv = [
      "--disable-warning=ExperimentalWarning",
      "--experimental-vm-modules",
      ...(opts.extraExecArgv ?? []),
    ];

    const execArgv = buildDetExecArgs(detEnv, sandbox, {
      nodePath: process.execPath,
      extraExecArgv,
      net: opts.net ?? "loopback",
      ...(opts.noNamespaces !== undefined ? { noNamespaces: opts.noNamespaces } : {}),
    });

    const watchdogMs = resolveWatchdogMs(opts);
    const failOnLeakedTimers = resolveFailOnLeakedTimers(opts);
    const workerEnv = buildWorkerEnv(suiteSeed, epochNs, failOnLeakedTimers);

    try {
      const child = fork(WORKER_PATH, [], {
        execPath: detEnv.tearBin,
        execArgv,
        env: workerEnv,
        cwd: config.rootDir,
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        serialization: "advanced",
        detached: process.platform !== "win32",
      });

      childSandboxRoot.set(child, sandbox.root);
      const untrack = trackChild(child);
      inFlight.add(child);

      const spawnState: { error: Error | null } = { error: null };
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        let settled = false;
        const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
          if (settled) return;
          settled = true;
          resolve({ code, signal });
        };
        child.once("error", (err) => {
          spawnState.error = err;
          finish(null, null);
        });
        child.once("close", (code, signal) => finish(code, signal));
      });

      const msgQueue: Array<Record<string, unknown>> = [];
      const waiters: Array<(msg: Record<string, unknown>) => void> = [];
      child.on("message", (m: unknown) => {
        if (m === null || typeof m !== "object" || Array.isArray(m)) return;
        const rec = m as Record<string, unknown>;
        if (typeof rec["type"] !== "string") return;
        const waiter = waiters.shift();
        if (waiter) waiter(rec);
        else msgQueue.push(rec);
      });

      const nextMessage = (): Promise<Record<string, unknown>> =>
        msgQueue.length > 0
          ? Promise.resolve(msgQueue.shift()!)
          : new Promise((resolve) => waiters.push(resolve));

      let timedOut = false;
      const watchdog = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, watchdogMs);

      try {
        const died = exited.then((e) => ({ type: "exit", ...e }));
        const ready = await Promise.race([nextMessage(), died]);
        if (ready["type"] !== "ready") {
          if (spawnState.error !== null) {
            throw new Error(
              `@tear/jest-runner: failed to spawn worker for ${relFile}: ${spawnState.error.message}`,
            );
          }
          if (timedOut) {
            throw new Error(
              `@tear/jest-runner: worker for ${relFile} exceeded watchdog timeout (${watchdogMs}ms) during startup and was killed`,
            );
          }
          throw new Error(
            `@tear/jest-runner: worker for ${relFile} failed to boot (code=${String(ready["code"])} signal=${String(ready["signal"])})`,
          );
        }

        const childGlobalConfig: Config.GlobalConfig = {
          ...this._globalConfig,
          testTimeout: MAX_JEST_TIMEOUT,
        };

        const replyPromise = nextMessage();
        await new Promise<void>((resolve, reject) => {
          child.send(
            {
              type: "run",
              config,
              globalConfig: childGlobalConfig,
              path: test.path,
              moduleMap: test.context.moduleMap.toJSON(),
              context: serializeContext(this._context),
              ...(isolateAction !== undefined ? { isolateAction } : {}),
            },
            (err) => {
              if (err) reject(err);
              else resolve();
            },
          );
        });

        const { code, signal } = await exited;
        if (spawnState.error !== null) {
          throw new Error(
            `@tear/jest-runner: worker error for ${relFile}: ${spawnState.error.message}`,
          );
        }
        if (timedOut) {
          throw new Error(
            `@tear/jest-runner: worker for ${relFile} exceeded watchdog timeout (${watchdogMs}ms) and was killed`,
          );
        }

        const reply = await Promise.race([
          replyPromise,
          Promise.resolve({ type: "exit", code, signal } as Record<string, unknown>),
        ]);

        if (reply["type"] === "result") {
          const indices = Array.isArray(reply["discoveredIndices"])
            ? (reply["discoveredIndices"] as number[])
            : undefined;
          return {
            result: reply["result"] as TestResult,
            ...(indices !== undefined ? { discoveredIndices: indices } : {}),
          };
        }
        if (reply["type"] === "error") {
          const errObj = reply["error"] as { message?: string; stack?: string } | undefined;
          const err = new Error(errObj?.message ?? "Unknown worker error");
          if (errObj?.stack) err.stack = errObj.stack;
          throw err;
        }
        throw new Error(
          `@tear/jest-runner: worker for ${relFile} exited before reporting (code=${String(code)} signal=${String(signal)})`,
        );
      } finally {
        clearTimeout(watchdog);
        const wasAlive = child.exitCode === null && child.signalCode === null;
        // Always reap the worker's process group even on normal exit (code 0) or
        // external SIGKILL so background children spawned by tests never survive.
        killProcessTree(child);
        if (wasAlive) {
          await exited;
        }
        inFlight.delete(child);
        untrack();
      }
    } finally {
      activeSandboxes.delete(sandbox);
      cleanupWorkerSandbox(sandbox);
    }
  }
}

export default TearJestRunner;
