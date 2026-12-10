import { afterEach, beforeEach, expect, test } from "@jest/globals";
import { TEAR_DEFAULT_EPOCH_NS, dst } from "@tear/jest-runner";

const EPOCH_MS = Number(TEAR_DEFAULT_EPOCH_NS / 1_000_000n);
let hookOrder = [];

beforeEach(() => {
  hookOrder.push("beforeEach:" + dst.elapsedMs());
});

afterEach(() => {
  hookOrder.push("afterEach:" + dst.elapsedMs());
});

test("works cleanly with injectGlobals: false via handleTestEvent", async () => {
  expect(typeof globalThis.beforeEach).toBe("undefined");
  expect(Date.now()).toBe(EPOCH_MS);
  await dst.advanceMs(1234);
  expect(Date.now()).toBe(EPOCH_MS + 1234);
  expect(hookOrder).toEqual(["beforeEach:0"]);
});
