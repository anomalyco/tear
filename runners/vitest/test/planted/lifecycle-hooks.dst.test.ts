import { afterEach, expect, onTestFinished, test } from "vitest";
import { dst } from "../../src/index.ts";

let pending: ReturnType<typeof setTimeout> | null = null;

afterEach(() => {
  if (pending !== null) {
    clearTimeout(pending);
    pending = null;
  }
  expect(dst.nowMs()).toBeGreaterThan(0);
});

test("afterEach clears timer and accesses dst under sequence.hooks=list", () => {
  pending = setTimeout(() => {}, 60_000);
});

test("onTestFinished clears timer and accesses dst before _endTest", () => {
  const t = setTimeout(() => {}, 60_000);
  onTestFinished(() => {
    clearTimeout(t);
    expect(dst.nowMs()).toBeGreaterThan(0);
  });
});
