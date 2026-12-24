import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");

test("tear's hosts and runners make their async context with tearStorage(), so timers leave it out", () => {
  // A bare AsyncLocalStorage would follow every timer an app sets. pbt's property context should: it's not scanned.
  const found: string[] = [];
  let scanned = 0;
  for (const file of new Bun.Glob("{hosts,runners}/*/src/**/*.{ts,tsx,js,mjs}").scanSync(ROOT)) {
    scanned++;
    if (/\bnew\s+(\w+\.)?AsyncLocalStorage\b/.test(readFileSync(join(ROOT, file), "utf8"))) found.push(file.replaceAll("\\", "/"));
  }
  expect(scanned).toBeGreaterThan(50);
  // Only tearStorage() itself.
  expect(found).toEqual(["hosts/typescript/src/builtins/async-boundary.ts"]);
});
