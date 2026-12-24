/**
 * A `js()` host process for the trial-state tests: sets host state before the first open, reports
 * the process state after each close (or failed open) to the given file, and serves the protocol.
 * `argv[2]` is the mode; `argv[3]` is the report file.
 */
import { writeFileSync } from "node:fs";
import { js } from "../../../../src/js/index.ts";
import { builtins } from "../../../../src/builtins/index.ts";
import { serveChannel } from "../../../../src/index.ts";
import { serveSystemOn } from "../../../../src/system/dispatcher.ts";
import { hooksInstalled } from "../../../../src/system/hooks.ts";
import { importApp, registerPreloadHook } from "../../../../src/system/preload.ts";
import { captureProcessState, diffProcessState } from "./state.ts";

const [mode = "core", reportFile] = process.argv.slice(2);
const g = globalThis as unknown as {
  __hostGlobal?: string;
  __hostDelete?: string;
  __dupListener?: () => void;
  __order1?: () => void;
  __order2?: () => void;
  __hostGetter?: unknown;
  __failed?: boolean;
  __keepGlobal?: number;
};
g.__hostGlobal = "host";
g.__hostDelete = "keepme";
process.env.HOST_VAR = "host";
process.env.HOST_DELETE = "keepme";
process.env.APP_MODE = "host";
process.on("tear-test-host", () => {});
const dupListener = () => {};
g.__dupListener = dupListener;
process.on("tear-test-dup", dupListener);
process.on("tear-test-dup", dupListener);
const order1 = () => {};
const order2 = () => {};
g.__order1 = order1;
g.__order2 = order2;
process.on("tear-test-order", order1);
process.on("tear-test-order", order2);
const getterListener = () => {};
process.on("tear-test-getter", getterListener);
Object.defineProperty(getterListener, "listener", {
  get() {
    throw new Error("listener getter ran during restore");
  },
});
if (mode === "once") process.once("tear-test-host-once", () => {});
if (mode === "tail") {
  process.once("tear-test-tail-a", () => {});
  process.once("tear-test-tail-b", () => {});
}

function setHookState(): void {
  const h = globalThis as unknown as { __preGlobal?: string; __preNow?: number; __preSaw?: string };
  h.__preGlobal = "hook";
  h.__preNow = Date.now();
  h.__preSaw = process.env.PRE_FROM_ENV ?? "unset";
  process.env.PRE_ENV = "hook";
  process.on("tear-test-pre", () => {});
}
const hook: Record<string, { name: string; install(): void | Promise<void> }> = {
  prehook: { name: "pre", install: setHookState },
  starthook: { name: "pre", install: setHookState },
  timerhook: {
    name: "timer",
    async install() {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      setHookState();
    },
  },
  fetchhook: {
    name: "fetch",
    async install() {
      await (await fetch("http://server.tear.test/cfg")).text();
      setHookState();
    },
  },
  failhook: {
    name: "boom",
    install() {
      throw new Error("hook boom");
    },
  },
};
if (hook[mode] !== undefined) registerPreloadHook(hook[mode]!);

let getterCalls = 0;
let tailEmitted = false;
Object.defineProperty(globalThis, "__hostGetter", {
  configurable: true,
  enumerable: true,
  get() {
    getterCalls += 1;
    throw new Error("a getter on globalThis was invoked");
  },
});
const baseline = captureProcessState();
const initialEnv = process.env;
const initialEmit = process.emit;

function report(): void {
  if (reportFile === undefined) return;
  const diffs = diffProcessState(baseline, captureProcessState());
  let tailAfterEmit: number[] | null = null;
  if (mode === "tail" && !tailEmitted) {
    tailEmitted = true;
    process.emit("tear-test-tail-a");
    process.emit("tear-test-tail-b");
    tailAfterEmit = [process.listenerCount("tear-test-tail-a"), process.listenerCount("tear-test-tail-b")];
  }
  const order = process.rawListeners("tear-test-order") as Function[];
  writeFileSync(
    reportFile,
    JSON.stringify({
      sameAsBaseline: diffs.length === 0,
      diffs,
      hooksInstalled: hooksInstalled(),
      getterCalls,
      hostGlobal: g.__hostGlobal ?? null,
      hostDelete: g.__hostDelete ?? null,
      hostVar: process.env.HOST_VAR ?? null,
      hostDeleteEnv: process.env.HOST_DELETE ?? null,
      only: process.env.ONLY ?? null,
      envSameRef: process.env === initialEnv,
      emitSame: process.emit === initialEmit,
      exitCount: process.listenerCount("exit"),
      hostListenerCount: process.listenerCount("tear-test-host"),
      hostOnceCount: process.listenerCount("tear-test-host-once"),
      dupCount: process.listenerCount("tear-test-dup"),
      addedCount: process.listenerCount("tear-test-added"),
      termCount: process.listenerCount("SIGTERM"),
      failedGlobal: g.__failed ?? null,
      failedEnv: process.env.FAILED_ENV ?? null,
      failedListenerCount: process.listenerCount("tear-test-fail"),
      keepGlobal: g.__keepGlobal ?? null,
      keepVar: process.env.KEEP_VAR ?? null,
      keepListener: process.listenerCount("tear-test-keep"),
      orderOk: order.length === 2 && order[0] === g.__order1 && order[1] === g.__order2,
      tailAfterEmit,
    }),
  );
}

const app = new URL("./app.ts", import.meta.url);
const preApp = new URL("./prehook-app.ts", import.meta.url);
const snap = (a: { snapshot(): unknown }) => a.snapshot();
const preHost = (extra: object = {}) => js<{ snapshot(): unknown }, unknown>({ runtime: builtins(), main: preApp, observe: snap, ...extra });
const failMain = mode === "fail" ? "./fail-app.ts" : "./fail-restore-app.ts";
const host =
  mode === "keep"
    ? js<{ snapshot(): unknown }, unknown>({
        runtime: builtins(),
        keepModules: true,
        start: async () => (await import(new URL("./keep-app.ts", import.meta.url).href)).create(),
        observe: snap,
      })
    : mode === "fail" || mode === "failrestore"
      ? js<unknown, unknown>({ runtime: builtins(), main: new URL(failMain, import.meta.url), observe: () => null })
      : mode === "prehook"
        ? preHost({ env: () => ({ PRE_FROM_ENV: "yes" }) })
        : mode === "timerhook" || mode === "fetchhook"
          ? preHost()
          : mode === "starthook"
            ? js<{ snapshot(): unknown }, unknown>({ runtime: builtins(), start: () => importApp(preApp), observe: snap })
            : mode === "startreg"
              ? js<{ snapshot(): unknown }, unknown>({
                  runtime: builtins(),
                  start: async () => {
                    registerPreloadHook({ name: "in-start", install: setHookState });
                    return importApp(preApp);
                  },
                  observe: snap,
                })
              : js<{ snapshot(): unknown; mutate(kind: string): unknown }, { kind: string }>({
                  runtime: builtins(),
                  main: app,
                  ...(mode === "badenv"
                    ? { env: () => { throw new Error("env boom"); } }
                    : mode === "failhook"
                      ? { env: () => ({ FAILHOOK_ENV: "1" }) }
                      : {}),
                  act: (a, action) => a.mutate(action.kind),
                  observe: snap,
                });

const dispatcher = host.dispatcher();
const handle = dispatcher.handle.bind(dispatcher);
dispatcher.handle = async (id, request) => {
  const reply = await handle(id, request);
  if (request.op === "close" || (request.op === "open" && !reply.ok)) report();
  return reply;
};
await serveChannel((lines, write) => serveSystemOn(dispatcher, lines, write));
