import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { captureContext } from "../src/builtins/async-boundary.ts";

const ROOT = join(import.meta.dir, "../../..");

test("captureContext() leaves out the stores of another copy of the module, as Jest's vm contexts load", async () => {
  const copy = (await import(`${"../src/builtins/async-boundary.ts"}?copy`)) as typeof import("../src/builtins/async-boundary.ts");
  expect(copy.captureContext).not.toBe(captureContext);
  const own = copy.tearStorage<string>("test");
  const app = new AsyncLocalStorage<string>();
  const inContext = app.run("app", () => own.run("tear", () => captureContext()));
  expect(inContext(() => [app.getStore(), own.getStore()])).toEqual(["app", undefined]);
  expect(own.run("here", () => inContext(() => own.getStore()))).toBe("here");
});

test("tear's hosts and runners make their async context with tearStorage(), each under its own name", () => {
  // Any other store would follow the timers an app sets. pbt's property context should, so pbt isn't scanned.
  const importers: string[] = [];
  const names: string[] = [];
  let scanned = 0;
  for (const file of new Bun.Glob("{hosts,runners}/*/src/**/*.{ts,tsx,js,cjs,mjs}").scanSync(ROOT)) {
    scanned++;
    const source = readFileSync(join(ROOT, file), "utf8");
    if (source.includes("async_hooks")) importers.push(file.replaceAll("\\", "/"));
    for (const [, name] of source.matchAll(/= tearStorage<.+>\("(.+)"\)/g)) names.push(name!);
  }
  expect(scanned).toBeGreaterThan(50);
  expect(importers).toEqual(["hosts/typescript/src/builtins/async-boundary.ts"]);
  expect(names.sort()).toEqual(["DbGates.task", "cloudflare.transaction", "dst.withSchedule", "withoutGate"]);
});
