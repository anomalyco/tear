import { expect, test } from "vitest";
import { dst } from "../../src/index.ts";

test("configure future epoch 2030", () => {
  dst.configure({ seed: 1, epochMs: Date.UTC(2030, 0, 1) });
  expect(Date.now()).toBe(Date.UTC(2030, 0, 1));
});

test("configure future epoch 2031", () => {
  dst.configure({ seed: 1, epochMs: Date.UTC(2031, 0, 1) });
  expect(Date.now()).toBe(Date.UTC(2031, 0, 1));
});
