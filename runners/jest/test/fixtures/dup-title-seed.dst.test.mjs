import crypto from "node:crypto";
import { expect, test } from "@jest/globals";
import { dst } from "@tear/jest-runner";

test("dup title", () => {
  process.stdout.write("__DUP_SEED__ " + JSON.stringify({ seed: String(dst.seed), uuid: crypto.randomUUID() }) + "\n");
  expect(1).toBe(1);
});

test("dup title", () => {
  process.stdout.write("__DUP_SEED__ " + JSON.stringify({ seed: String(dst.seed), uuid: crypto.randomUUID() }) + "\n");
  expect(1).toBe(1);
});
