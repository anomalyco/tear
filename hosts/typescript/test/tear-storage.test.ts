import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { captureContext, isGateBypassed, withoutGate } from "../src/builtins/async-boundary.ts";
import * as builtins from "../src/builtins/index.ts";

const ROOT = join(import.meta.dir, "../../..");

const loadCopy = () =>
  import(`${"../src/builtins/async-boundary.ts"}?copy`) as Promise<typeof import("../src/builtins/async-boundary.ts")>;

/** A source file as it runs, without its comments (including preserved `/*!` / `//!`) and types. */
function runtimeCode(source: string, file: string): string {
  const loader = file.endsWith(".tsx") ? "tsx" : file.endsWith(".ts") ? "ts" : "js";
  return new Bun.Transpiler({ loader }).transformSync(source).replace(/\/\*![\s\S]*?\*\/|\/\/!.*/g, "");
}

/** Matches any runtime reference to `async_hooks`, including `createRequire` and template-literal imports. */
const loadsAsyncHooks = (code: string) => code.includes("async_hooks");

test("captureContext() leaves out the stores of another copy of the module, as Jest's vm contexts load", async () => {
  const copy = await loadCopy();
  expect(copy.captureContext).not.toBe(captureContext);
  const own = copy.tearStorage<string>("test");
  const app = new AsyncLocalStorage<string>();
  const inContext = app.run("app", () => own.run("tear", () => captureContext()));
  expect(inContext(() => [app.getStore(), own.getStore()])).toEqual(["app", undefined]);
  expect(own.run("here", () => inContext(() => own.getStore()))).toBe("here");
});

test("another package can't share tear's stores by reusing a name, and another copy of the module still does", async () => {
  expect(builtins).not.toHaveProperty("tearStorage");
  const other = builtins.packageStorage<boolean>("acme", "withoutGate");
  expect(other.run(true, () => isGateBypassed())).toBe(false);
  expect(withoutGate(() => other.getStore())).toBeUndefined();

  const copy = await loadCopy();
  expect(copy.withoutGate(() => isGateBypassed())).toBe(true);
  expect(copy.packageStorage("acme", "withoutGate")).toBe(other);
  expect(builtins.packageStorage("other", "withoutGate")).not.toBe(other);
  expect(builtins.packageStorage("a/b", "c")).not.toBe(builtins.packageStorage("a", "b/c"));
  expect(builtins.packageStorage("@anomaly/tear-cloudflare", "transaction")).not.toBe(
    builtins.packageStorage("@anomaly", "tear-cloudflare/transaction"),
  );
  expect(builtins.packageStorage("tear", "withoutGate")).not.toBe(copy.tearStorage("withoutGate"));
});

test("tear's hosts and runners make their async context with tearStorage(), each under its own name", () => {
  // Any other store would follow the timers an app sets. pbt's property context should, so pbt isn't scanned.
  const importers: string[] = [];
  const names: string[] = [];
  let scanned = 0;
  for (const file of new Bun.Glob("{hosts,runners}/*/src/**/*.{ts,tsx,js,cjs,mjs}").scanSync(ROOT)) {
    scanned++;
    const code = runtimeCode(readFileSync(join(ROOT, file), "utf8"), file);
    if (loadsAsyncHooks(code)) importers.push(file.replaceAll("\\", "/"));
    for (const [, name] of code.matchAll(/= (?:tear|package)Storage\((.+)\);/g)) names.push(name!);
  }
  expect(scanned).toBeGreaterThan(50);
  expect(importers).toEqual(["hosts/typescript/src/builtins/async-boundary.ts"]);
  expect(names.sort()).toEqual([
    '"@anomaly/tear-cloudflare", "running"',
    '"@anomaly/tear-cloudflare", "transaction"',
    '"DbGates.task"',
    '"dst.withSchedule"',
    '"withoutGate"',
  ]);
});

test.each([
  ['// import { AsyncLocalStorage } from "node:async_hooks";', false],
  ['//! "node:async_hooks"', false],
  ['/*! "node:async_hooks" */', false],
  ['/** Not an `AsyncLocalStorage` from "async_hooks". */', false],
  ['import type { AsyncLocalStorage } from "node:async_hooks";', false],
  ['import { AsyncLocalStorage as Store } from "async_hooks"; new Store();', true],
  ['export * from "node:async_hooks";', true],
  ['await import("node:async_hooks");', true],
  ['const p = "node:"; await import(`${p}async_hooks`);', true],
  ['require("async_hooks");', true],
  ['createRequire(import.meta.url)("node:async_hooks");', true],
  ['process.getBuiltinModule("node:async_hooks");', true],
])("the check for async_hooks reads code, not comments: %s", (source, loads) => {
  expect(loadsAsyncHooks(runtimeCode(source, "host.ts"))).toBe(loads);
});
