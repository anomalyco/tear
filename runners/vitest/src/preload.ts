/**
 * Node `--import` preload for `@tear/vitest-pool` workers.
 *
 * Runs BEFORE Vitest loads any test modules so top-level captures such as
 * `const st = setTimeout` bind to `@tear/host`'s hook wrappers while keeping
 * `TEAR_SHM->net_strict = TEAR_NET_STRICT.EXTERNAL` during Vitest boot/transform.
 *
 * Also bridges Vitest's internal timers:
 * - Deadline timers (`TaskDeadline` / `withTimeout`) return an inert handle and
 *   see a constant `performance.now()` so explicit `testTimeout` / `{ timeout }`
 *   never falsely kills a fast virtual-clock jump (parent `watchdogMs` bounds real hangs).
 * - Housekeeping/throttle timers (e.g. `sendTasksUpdateThrottled`) run via
 *   unref'd `rawSetImmediate` (with re-arm guard) instead of `rawSetTimeout`,
 *   which would freeze forever under Ring 1's virtualized `CLOCK_MONOTONIC`.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import { TEAR_DEFAULT_EPOCH_NS, initDstWorker } from "@tear/host/dst";
import { suspendTimeHandler } from "@tear/host/system";

export const RUNNER_TIMER_BRIDGE_KEY = Symbol.for("@tear/vitest-pool/runner-timer-bridge");
const TEAR_SHM_VPID_OFFSET = 80;

export interface RunnerTimerBridge {
  inActiveDstTest: boolean;
  inRunnerCallback: number;
  readonly shmPresent: boolean;
  syncProcessPid(): void;
}

const shmPath = process.env["TEAR_SHM_PATH"] ?? "";
const shmPresent = shmPath.length > 0;
const rawOpenSync = fs.openSync.bind(fs);
const rawReadSync = fs.readSync.bind(fs);
const rawCloseSync = fs.closeSync.bind(fs);
const rawSetTimeout = globalThis.setTimeout;
const rawClearTimeout = globalThis.clearTimeout;
const rawSetImmediate = globalThis.setImmediate;
const rawClearImmediate = globalThis.clearImmediate;

function syncProcessPid(): void {
  if (!shmPresent) return;
  let fd: number | undefined;
  try {
    fd = rawOpenSync(shmPath, "r");
    const buf = Buffer.allocUnsafe(8);
    if (rawReadSync(fd, buf, 0, 8, TEAR_SHM_VPID_OFFSET) === 8) {
      const vpid = Number(buf.readBigUInt64LE(0));
      if (Number.isSafeInteger(vpid) && vpid > 0 && process.pid !== vpid) {
        Object.defineProperty(process, "pid", {
          value: vpid,
          writable: false,
          enumerable: true,
          configurable: true,
        });
      }
    }
  } catch {
    // Best-effort sync; retain startup PID if SHM is unavailable.
  } finally {
    if (fd !== undefined) {
      try {
        rawCloseSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

const bridge: RunnerTimerBridge = {
  inActiveDstTest: false,
  inRunnerCallback: 0,
  shmPresent,
  syncProcessPid,
};
(globalThis as Record<symbol, unknown>)[RUNNER_TIMER_BRIDGE_KEY] = bridge;

const suiteSeed = process.env["TEAR_DST_SEED"]
  ? BigInt.asUintN(64, BigInt(process.env["TEAR_DST_SEED"]))
  : 1n;

const epochNs = process.env["TEAR_DST_EPOCH_NS"]
  ? BigInt(process.env["TEAR_DST_EPOCH_NS"])
  : TEAR_DEFAULT_EPOCH_NS;

const dataDir = process.env["TEAR_DATA_DIR"] ?? "";

let inspectorModule: { url?: () => string | undefined } | undefined;
try {
  inspectorModule = createRequire(import.meta.url)("node:inspector");
} catch {
  // Node built without the inspector.
}
const rawInspectorUrl = inspectorModule?.url;

initDstWorker({ suiteSeed, epochNs, dataDir });

// Vitest 5.1.1+ calls `node:inspector`'s `url()` on every module fetch to decide whether to
// inline source maps, so a module first imported inside a test hit tear's inspector guard.
// `url()` only reads whether a debugger is attached: Vitest's own calls get the original,
// while app code still gets the guard.
const hookedInspectorUrl = inspectorModule?.url;
if (
  inspectorModule !== undefined &&
  typeof rawInspectorUrl === "function" &&
  typeof hookedInspectorUrl === "function" &&
  hookedInspectorUrl !== rawInspectorUrl
) {
  inspectorModule.url = function url(): string | undefined {
    const stack = new Error().stack;
    const caller = typeof stack === "string" ? stack.split("\n", 3)[2] ?? "" : "";
    return /[\\/]node_modules[\\/]vitest[\\/]dist[\\/]/.test(caller) ? rawInspectorUrl() : hookedInspectorUrl();
  };
}

const hookedSetTimeout = globalThis.setTimeout;
const hookedClearTimeout = globalThis.clearTimeout;
const rawHandles = new Set<ReturnType<typeof rawSetTimeout>>();
const rawImmediates = new Set<ReturnType<typeof rawSetImmediate>>();
const inertHandles = new WeakSet<object>();

function createInertTimerHandle(): ReturnType<typeof rawSetTimeout> {
  const handle = {
    ref() {
      return handle;
    },
    unref() {
      return handle;
    },
    refresh() {
      return handle;
    },
    hasRef() {
      return false;
    },
    [Symbol.toPrimitive]() {
      return 0;
    },
  };
  inertHandles.add(handle);
  return handle as unknown as ReturnType<typeof rawSetTimeout>;
}

function isVitestFrame(frame: string): boolean {
  return (
    frame.includes("vitest/dist/") ||
    frame.includes("vitest\\dist\\") ||
    frame.includes("@vitest/runner") ||
    frame.includes("@vitest\\runner")
  );
}

function isDeadlineFrame(frame: string): boolean {
  return (
    frame.includes("TaskDeadline") ||
    frame.includes("withTimeout") ||
    frame.includes("runWithTimeout") ||
    frame.includes("makeTimeoutError") ||
    frame.includes("createTimeoutPromise") ||
    frame.includes("callAroundHooks") ||
    frame.includes("makeAroundHookTimeoutError")
  );
}

function isUserWaitHelperFrame(frame: string): boolean {
  if (frame.includes("waitForImportsToResolve") || frame.includes("waitNextTick")) {
    return false;
  }
  return (
    frame.includes("waitFor") ||
    frame.includes("waitUntil") ||
    frame.includes("__VITEST_POLL_CHAIN__") ||
    frame.includes("getStableSnapshot")
  );
}

function isUndiciTimerFrame(frame: string): boolean {
  return frame.includes("node:internal/deps/undici/");
}

function classifyVitestCaller(): "deadline" | "internal" | "user" {
  const stack = new Error().stack;
  if (!stack) return "user";
  const lines = stack.split("\n");
  let sawVitestFrame = false;
  let sawWaitHelper = false;
  for (let i = 3; i < lines.length; i++) {
    const frame = lines[i]!;
    if (
      /preload\.[jt]s/.test(frame) ||
      /hooks\.[jt]s/.test(frame) ||
      frame.includes("new Promise (<anonymous>)")
    ) {
      continue;
    }
    if (!sawVitestFrame && isUndiciTimerFrame(frame)) {
      return "deadline";
    }
    if (!isVitestFrame(frame)) {
      break;
    }
    sawVitestFrame = true;
    if (isDeadlineFrame(frame)) {
      return "deadline";
    }
    if (bridge.inActiveDstTest && isUserWaitHelperFrame(frame)) {
      sawWaitHelper = true;
    }
  }
  if (!sawVitestFrame) return "user";
  if (sawWaitHelper) return "user";
  return "internal";
}

const bridgedSetTimeout = function setTimeout(
  callback: (...args: unknown[]) => void,
  delay?: number,
  ...args: unknown[]
): ReturnType<typeof rawSetTimeout> {
  const caller = classifyVitestCaller();
  if (caller === "deadline") {
    return createInertTimerHandle();
  }

  if (caller === "internal" || bridge.inRunnerCallback > 0) {
    // Guard against infinite re-arm loops (e.g. Vitest's throttle() re-arming when
    // virtual Date.now() moved backward after a future-epoch test reset).
    if (bridge.inRunnerCallback > 0) {
      return createInertTimerHandle();
    }
    let imm: ReturnType<typeof rawSetImmediate>;
    const wrapped =
      typeof callback === "function"
        ? (...cbArgs: unknown[]) => {
            rawImmediates.delete(imm);
            bridge.inRunnerCallback++;
            const restoreHandler = suspendTimeHandler();
            try {
              return callback(...cbArgs);
            } finally {
              restoreHandler();
              bridge.inRunnerCallback--;
            }
          }
        : callback;
    imm = rawSetImmediate(wrapped as (...a: unknown[]) => void, ...args);
    imm.unref?.();
    rawImmediates.add(imm);
    return imm as unknown as ReturnType<typeof rawSetTimeout>;
  }

  if (!bridge.inActiveDstTest) {
    let handle: ReturnType<typeof rawSetTimeout>;
    const wrapped =
      typeof callback === "function"
        ? (...cbArgs: unknown[]) => {
            rawHandles.delete(handle);
            bridge.inRunnerCallback++;
            const restoreHandler = suspendTimeHandler();
            try {
              return callback(...cbArgs);
            } finally {
              restoreHandler();
              bridge.inRunnerCallback--;
            }
          }
        : callback;
    handle = rawSetTimeout(wrapped as (...a: unknown[]) => void, delay, ...args);
    rawHandles.add(handle);
    return handle;
  }

  return hookedSetTimeout(callback as (...a: unknown[]) => void, delay, ...args);
} as typeof globalThis.setTimeout;

// Preserve own descriptors from hookedSetTimeout (such as util.promisify.custom).
for (const key of Reflect.ownKeys(hookedSetTimeout)) {
  if (key === "length" || key === "name" || key === "prototype") continue;
  const desc = Object.getOwnPropertyDescriptor(hookedSetTimeout, key);
  if (desc) {
    Object.defineProperty(bridgedSetTimeout, key, desc);
  }
}

const bridgedClearTimeout = function clearTimeout(
  id?: ReturnType<typeof setTimeout> | string | number,
): void {
  if (id !== undefined && id !== null) {
    if (typeof id === "object" && inertHandles.has(id)) {
      return;
    }
    if (rawImmediates.delete(id as unknown as ReturnType<typeof rawSetImmediate>)) {
      rawClearImmediate(id as unknown as ReturnType<typeof rawSetImmediate>);
      return;
    }
    if (rawHandles.delete(id as ReturnType<typeof rawSetTimeout>)) {
      rawClearTimeout(id as ReturnType<typeof rawSetTimeout>);
      return;
    }
  }
  hookedClearTimeout(id as ReturnType<typeof setTimeout>);
} as typeof globalThis.clearTimeout;

globalThis.setTimeout = bridgedSetTimeout;
globalThis.clearTimeout = bridgedClearTimeout;

// Vitest's TaskDeadline also checks `performance.now() >= this.endTime` upon test/hook
// resolution. Return 0 for TaskDeadline frames so virtual clock advances never trigger
// false deadline-exceeded errors while user `performance.now()` stays virtualized.
if (globalThis.performance && typeof globalThis.performance.now === "function") {
  const hookedPerfNow = globalThis.performance.now.bind(globalThis.performance);
  Object.defineProperty(globalThis.performance, "now", {
    value: function now(): number {
      const stack = new Error().stack;
      if (stack) {
        const lines = stack.split("\n");
        const f2 = lines[2] ?? "";
        if (isVitestFrame(f2)) {
          const f3 = lines[3] ?? "";
          if (f2.includes("TaskDeadline") || (isVitestFrame(f3) && f3.includes("TaskDeadline"))) {
            return 0;
          }
        }
      }
      return hookedPerfNow();
    },
    writable: true,
    configurable: true,
  });
}
