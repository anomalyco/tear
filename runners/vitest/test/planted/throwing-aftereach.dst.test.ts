import { afterEach, expect, test } from "vitest";
import { dst } from "../../src/index.ts";

let shouldThrow = true;

afterEach(() => {
  if (shouldThrow) {
    shouldThrow = false;
    throw new Error("user afterEach boom");
  }
});

test("first test leaks timer and afterEach throws", () => {
  setTimeout(() => {}, 60_000);
});

test("second test still gets a clean DST trial", () => {
  expect(dst.elapsedMs()).toBe(0);
  expect(dst.pendingTimers()).toEqual([]);
});
