// Cold Ring 0-2 Jest worker spawned by TearJestRunner via `tear det exec`.
// Calls initDstWorker() ONCE before Jest loads NodeEnvironment or any test module.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config, OnTestSuccess } from "jest-runner";
import { initDstWorker } from "@tear/host/dst";
import type { IsolateAction } from "./globals.d.ts";

type TestResult = Parameters<OnTestSuccess>[1];

// Capture real libuv interval handles BEFORE initDstWorker installs hooks,
// so the IPC keep-alive timer never pollutes the virtual timer queue.
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

const suiteSeed = process.env["TEAR_DST_SEED"] ? BigInt(process.env["TEAR_DST_SEED"]) : 1n;
const epochNs = process.env["TEAR_DST_EPOCH_NS"] ? BigInt(process.env["TEAR_DST_EPOCH_NS"]) : undefined;
const dataDir = process.env["TEAR_DATA_DIR"] ?? "";

const controller = initDstWorker({
  suiteSeed,
  ...(epochNs !== undefined ? { epochNs } : {}),
  dataDir,
});

// Intercept jest-circus's internal per-test/per-hook timeout timer in the OUTER worker
// realm (where jest-circus runs and captures `globalThis.setTimeout` at load time).
// Return an inert no-op handle instead of arming a libuv timer on Ring 1's virtualized
// CLOCK_MONOTONIC, so explicit `test(..., 60_000)` and >24.85-day virtual jumps never
// falsely time out (parent `watchdogMs` bounds real hangs). Check ONLY the immediate
// caller frame so user code cannot spoof the filter.
const CIRCUS_TIMEOUT_FN_RE = /^\(\)\s*=>\s*reject\(_makeTimeoutMessage\(/;
const CIRCUS_CALLER_FRAME_RE = /[\\/]jest-circus[\\/]|callAsyncCircusFn/;
const outerInertTimers = new WeakSet<object>();
const outerVirtualSetTimeout = globalThis.setTimeout;
const outerVirtualClearTimeout = globalThis.clearTimeout;

function createInertTimerHandle(): ReturnType<typeof globalThis.setTimeout> {
  const handle = {
    ref() { return handle; },
    unref() { return handle; },
    refresh() { return handle; },
    hasRef() { return false; },
    [Symbol.toPrimitive]() { return 0; },
  };
  outerInertTimers.add(handle);
  return handle as unknown as ReturnType<typeof globalThis.setTimeout>;
}

const outerWrappedSetTimeout = function setTimeout(
  fn: (...args: unknown[]) => void,
  delay?: number,
  ...rest: unknown[]
) {
  if (
    rest.length === 0 &&
    typeof fn === "function" &&
    CIRCUS_TIMEOUT_FN_RE.test(Function.prototype.toString.call(fn))
  ) {
    const callerFrame = (new Error().stack ?? "").split("\n")[2] ?? "";
    if (CIRCUS_CALLER_FRAME_RE.test(callerFrame)) {
      return createInertTimerHandle();
    }
  }
  return outerVirtualSetTimeout(fn, delay, ...rest);
} as typeof globalThis.setTimeout;

for (const key of Reflect.ownKeys(outerVirtualSetTimeout)) {
  if (key === "length" || key === "name" || key === "prototype") continue;
  const desc = Reflect.getOwnPropertyDescriptor(outerVirtualSetTimeout, key);
  if (desc !== undefined) {
    Object.defineProperty(outerWrappedSetTimeout, key, desc);
  }
}

globalThis.setTimeout = outerWrappedSetTimeout;
globalThis.clearTimeout = function clearTimeout(id?: ReturnType<typeof setTimeout> | string | number) {
  if (id !== undefined && id !== null && typeof id === "object" && outerInertTimers.has(id)) {
    return;
  }
  return outerVirtualClearTimeout(id as ReturnType<typeof setTimeout>);
} as typeof globalThis.clearTimeout;

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULE_EXT = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const ENVIRONMENT_PATH = path.join(here, `environment${MODULE_EXT}`);
const SETUP_PATH = path.join(here, `setup${MODULE_EXT}`);
const DST_BRIDGE_PATH = path.join(here, "dst-bridge.cjs");

interface RunMessage {
  readonly type: "run";
  readonly config: Config.ProjectConfig;
  readonly globalConfig: Config.GlobalConfig;
  readonly path: string;
  readonly moduleMap: unknown;
  readonly context: Record<string, unknown>;
  readonly isolateAction?: IsolateAction;
}

interface JestTestWorkerModule {
  setup(args: {
    serializableResolvers: Array<{
      config: Config.ProjectConfig;
      serializableModuleMap: unknown;
    }>;
  }): Promise<void>;
  worker(args: {
    config: Config.ProjectConfig;
    globalConfig: Config.GlobalConfig;
    path: string;
    context: Record<string, unknown>;
  }): Promise<TestResult>;
}

function sendIpc(msg: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof process.send !== "function") {
      reject(new Error("@tear/jest-runner worker: IPC channel not available"));
      return;
    }
    try {
      process.send(msg, undefined, undefined, (err) => {
        if (err) reject(err);
        else resolve();
      });
    } catch (err) {
      reject(err);
    }
  });
}

function safeJsonClone(value: unknown): unknown {
  const seen = new WeakSet<object>();
  const text = JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val === "bigint") return String(val);
    if (val !== null && typeof val === "object") {
      if (seen.has(val)) return "[Circular]";
      seen.add(val);
      if (val instanceof Error) {
        return { name: val.name, message: val.message, stack: val.stack };
      }
    }
    return val;
  });
  return text === undefined ? null : JSON.parse(text);
}

function sanitizeReplyForIpc(reply: unknown): unknown {
  try {
    return safeJsonClone(reply);
  } catch (err) {
    const msg =
      err !== null && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err);
    return {
      type: "error",
      error: {
        message: `@tear/jest-runner worker: failed to serialize IPC reply: ${msg}`,
        stack: "",
      },
    };
  }
}

function extractErrorPayload(err: unknown): { message: string; stack: string } {
  if (err !== null && typeof err === "object") {
    const rec = err as { message?: unknown; stack?: unknown };
    if (typeof rec.message === "string") {
      return {
        message: rec.message,
        stack: typeof rec.stack === "string" ? rec.stack : "",
      };
    }
  }
  return { message: String(err), stack: "" };
}

function resolveViaTransitiveJest(anchor: string | URL, targetPkg: string): string | null {
  try {
    const req = createRequire(anchor);
    try {
      return req.resolve(targetPkg);
    } catch {
      // Fall through to resolving transitively through jest -> @jest/core -> jest-config.
    }
    const queue: Array<ReturnType<typeof createRequire>> = [req];
    const seen = new Set<string>();
    for (const hop of ["jest", "@jest/core", "jest-config"]) {
      const nextQueue: Array<ReturnType<typeof createRequire>> = [];
      for (const cur of queue) {
        try {
          const hopPkg = cur.resolve(`${hop}/package.json`);
          if (seen.has(hopPkg)) continue;
          seen.add(hopPkg);
          const hopReq = createRequire(hopPkg);
          try {
            return hopReq.resolve(targetPkg);
          } catch {
            nextQueue.push(hopReq);
          }
        } catch {
          // Hop not installed from this anchor.
        }
      }
      queue.push(...nextQueue);
    }
  } catch {
    // Anchor unusable.
  }
  return null;
}

function loadJestTestWorker(rootDir: string): JestTestWorkerModule {
  const anchors: Array<string | URL> = [
    import.meta.url,
    path.join(rootDir, "package.json"),
    path.join(process.cwd(), "package.json"),
  ];
  for (const anchor of anchors) {
    const jrIndex = resolveViaTransitiveJest(anchor, "jest-runner");
    if (jrIndex !== null) {
      const req = createRequire(jrIndex);
      return req(path.join(path.dirname(jrIndex), "testWorker.js")) as JestTestWorkerModule;
    }
  }
  throw new Error(
    "@anomaly/tear/jest: could not resolve 'jest-runner'. Install 'jest' (or 'jest-runner') in your project.",
  );
}

function enhanceProjectConfig(config: Config.ProjectConfig): Config.ProjectConfig {
  const existingSetup = Array.isArray(config.setupFilesAfterEnv) ? config.setupFilesAfterEnv : [];
  const setupFilesAfterEnv = existingSetup.includes(SETUP_PATH)
    ? existingSetup
    : [SETUP_PATH, ...existingSetup];

  const existingMapper = Array.isArray(config.moduleNameMapper) ? config.moduleNameMapper : [];
  const addedMapper: Array<[string, string]> = [];
  for (const pattern of [
    "^@anomaly/tear/jest$",
    "^@anomaly/tear/dst$",
    "^@tear/jest-runner$",
    "^@tear/host/dst$",
  ]) {
    if (!existingMapper.some(([p]) => p === pattern)) {
      addedMapper.push([pattern, DST_BRIDGE_PATH]);
    }
  }
  const moduleNameMapper: Array<[string, string]> =
    addedMapper.length > 0 ? [...addedMapper, ...existingMapper] : existingMapper;

  return {
    ...config,
    testEnvironment: ENVIRONMENT_PATH,
    setupFilesAfterEnv,
    moduleNameMapper,
  };
}

process.on("message", async (rawMsg: unknown) => {
  if (rawMsg === null || typeof rawMsg !== "object" || (rawMsg as { type?: unknown }).type !== "run") {
    return;
  }
  const msg = rawMsg as RunMessage;
  const keepAlive = realSetInterval(() => {}, 2 ** 30);

  if (msg.isolateAction !== undefined) {
    Object.defineProperty(globalThis, "__tearIsolateControl", {
      value: { action: msg.isolateAction, discoveredIndices: null },
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } else {
    delete (globalThis as unknown as Record<string, unknown>)["__tearIsolateControl"];
  }

  let reply: unknown;
  try {
    const effectiveConfig = enhanceProjectConfig(msg.config);
    const tw = loadJestTestWorker(effectiveConfig.rootDir);
    await tw.setup({
      serializableResolvers: [
        { config: effectiveConfig, serializableModuleMap: msg.moduleMap },
      ],
    });
    const result = await tw.worker({
      config: effectiveConfig,
      globalConfig: msg.globalConfig,
      path: msg.path,
      context: msg.context,
    });
    try {
      await controller._endTest();
    } catch {
      // Already ended in test_done / afterEach.
    }
    const discoveredIndices = globalThis.__tearIsolateControl?.discoveredIndices ?? undefined;
    reply = {
      type: "result",
      result,
      ...(discoveredIndices !== undefined ? { discoveredIndices } : {}),
    };
  } catch (err) {
    try {
      await controller._endTest();
    } catch {
      // Ignore secondary cleanup error.
    }
    reply = {
      type: "error",
      error: extractErrorPayload(err),
    };
  }

  let sentOk = false;
  try {
    try {
      await sendIpc(reply);
      sentOk = true;
    } catch {
      // Fallback if TestResult contains non-cloneable objects or throwing getters
      // (e.g. a failed assertion referencing `dst` after _endTest()).
      const sanitized = sanitizeReplyForIpc(reply);
      await sendIpc(sanitized);
      sentOk = true;
    }
  } catch {
    sentOk = false;
  } finally {
    realClearInterval(keepAlive);
    if (process.connected) {
      process.disconnect?.();
    }
    process.exit(sentOk ? 0 : 1);
  }
});

if (typeof process.send === "function") {
  process.send({ type: "ready" });
}
