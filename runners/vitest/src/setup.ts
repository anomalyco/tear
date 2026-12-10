/**
 * Vitest `setupFiles` hook for `@tear/vitest-pool`.
 *
 * Wraps every test in a fresh deterministic trial via `@tear/host/dst` so virtual time,
 * seeded entropy, `dst.dataDir`, SQLite handles, and loopback port allowances are reset
 * cleanly before each test and verified/cleaned up after each test.
 */
import path from "node:path";
import { beforeEach, onTestFinished, vi } from "vitest";
import { currentDstController } from "@tear/host/dst";

const RUNNER_TIMER_BRIDGE_KEY = Symbol.for("@tear/vitest-pool/runner-timer-bridge");

interface RunnerTimerBridge {
  inActiveDstTest: boolean;
  inRunnerCallback: number;
  readonly shmPresent: boolean;
  syncProcessPid(): void;
}

interface SuiteLike {
  readonly name?: string;
  readonly suite?: SuiteLike;
  readonly tasks?: readonly TaskLike[];
}

interface TaskLike {
  readonly id?: string;
  readonly type?: string;
  readonly name: string;
  readonly fullName?: string;
  readonly concurrent?: boolean;
  readonly fails?: boolean;
  readonly file?: { readonly name?: string; readonly filepath?: string; readonly tasks?: readonly TaskLike[] };
  readonly suite?: SuiteLike;
  readonly tasks?: readonly TaskLike[];
}

function getRunnerTimerBridge(): RunnerTimerBridge | undefined {
  return (globalThis as Record<symbol, unknown>)[RUNNER_TIMER_BRIDGE_KEY] as
    | RunnerTimerBridge
    | undefined;
}

getRunnerTimerBridge()?.syncProcessPid();

function resolveAbsFile(task: TaskLike): string {
  const root = process.env["TEAR_DST_ROOT"] || process.cwd();
  const raw = task.file?.filepath ?? task.file?.name ?? "unknown";
  return path.resolve(root, raw);
}

function resolveRelFile(task: TaskLike): string {
  const root = process.env["TEAR_DST_ROOT"] || process.cwd();
  return path.relative(path.resolve(root), resolveAbsFile(task)).replace(/\\/g, "/");
}

function resolveFullName(task: TaskLike): string {
  if (typeof task.fullName === "string" && task.fullName.length > 0) {
    return task.fullName;
  }
  const parts: string[] = [task.name];
  let suite = task.suite;
  while (suite) {
    if (suite.name) parts.unshift(suite.name);
    suite = suite.suite;
  }
  return parts.join(" > ");
}

/**
 * Returns the 0-based occurrence index of `target` among all non-suite tasks in
 * the file tree that share the same fullName, keeping `occ === 0` unmodified so
 * single-occurrence titles remain `-t` invariant.
 */
function resolveDuplicateOccurrence(target: TaskLike, rawFullName: string): number {
  const rootTasks = target.file?.tasks ?? target.suite?.tasks;
  if (!Array.isArray(rootTasks)) return 0;
  let occ = 0;
  let found = false;
  const walk = (tasks: readonly TaskLike[]): void => {
    for (const t of tasks) {
      if (found) return;
      if (Array.isArray(t.tasks)) {
        walk(t.tasks);
      } else {
        if (t === target || (target.id !== undefined && t.id === target.id)) {
          found = true;
          return;
        }
        if (resolveFullName(t) === rawFullName) {
          occ++;
        }
      }
    }
  };
  walk(rootTasks);
  return found ? occ : 0;
}

const isolateMode = process.env["TEAR_DST_ISOLATE"] === "test" ? "test" : "file";
const failOnLeakedTimers = process.env["TEAR_DST_FAIL_ON_LEAKED_TIMERS"] === "1";

let activeTestName: string | null = null;

beforeEach((ctx) => {
  const controller = currentDstController();
  const bridge = getRunnerTimerBridge();
  if (controller === null || !bridge?.shmPresent) {
    throw new Error(
      "@anomaly/tear/vitest/setup requires a @anomaly/tear/vitest worker (TEAR_SHM_PATH + preload missing). " +
        "Configure this Vitest project with `plugins: [tearVitestPlugin()]` " +
        "(or `pool: tearPool()` with `@anomaly/tear` in `test.server.deps.external`).",
    );
  }

  const task = ctx.task as unknown as TaskLike;
  if (task.concurrent === true || activeTestName !== null) {
    throw new Error(
      "@tear/vitest-pool: test.concurrent is not supported within a single DST worker; run DST tests sequentially",
    );
  }

  bridge.syncProcessPid();

  if (isolateMode === "test") {
    vi.resetModules();
  }

  const rawFullName = resolveFullName(task);
  const occ = resolveDuplicateOccurrence(task, rawFullName);
  const seedName = occ > 0 ? `${rawFullName}#${occ}` : rawFullName;
  activeTestName = seedName;
  bridge.inActiveDstTest = true;
  try {
    controller._beginTest({
      file: resolveRelFile(task),
      absFile: resolveAbsFile(task),
      fullName: seedName,
    });
  } catch (err) {
    activeTestName = null;
    bridge.inActiveDstTest = false;
    throw err;
  }

  // Register teardown via `onTestFinished` inside `beforeEach`:
  // - Vitest always runs `onTestFinished` AFTER all `afterEach` hooks (regardless of
  //   `sequence.hooks: "list" | "parallel"` and even when a user `afterEach` throws).
  // - Vitest always runs `onTestFinished` in LIFO ("stack") order, so user
  //   `onTestFinished` hooks registered inside the test body run BEFORE `_endTest()`.
  onTestFinished(async () => {
    activeTestName = null;
    bridge.inActiveDstTest = false;
    try {
      if (typeof vi.isFakeTimers === "function" && vi.isFakeTimers()) {
        vi.useRealTimers();
      }
    } catch {
      // Best-effort restore if fake timers were not active.
    }
    try {
      await controller._endTest({ failOnLeakedTimers });
    } catch (err) {
      // Prevent `test.fails` from treating a leaked-timer teardown failure as an
      // expected failure that flips the test to green.
      if (err !== null && typeof err === "object") {
        Object.defineProperty(err, "__vitest_test_syntax_error__", {
          value: true,
          enumerable: false,
          configurable: true,
        });
      }
      throw err;
    }
  });
});
