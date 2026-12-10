import { expect, test } from "vitest";
import { dst } from "../../src/index.ts";

test.concurrent("concurrent A", async () => {
  await dst.advanceMs(100);
  expect(dst.elapsedMs()).toBe(100);
});

test.concurrent("concurrent B", async () => {
  await dst.advanceMs(200);
  expect(dst.elapsedMs()).toBe(200);
});
