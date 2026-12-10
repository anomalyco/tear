import { expect, test } from "@jest/globals";

let singleton = 0;

test("CaseCheck", () => {
  singleton += 1;
  expect(singleton).toBe(1);
});

test("casecheck", () => {
  singleton += 1;
  expect(singleton).toBe(1);
});

test("dup title", () => {
  singleton += 1;
  expect(singleton).toBe(1);
});

test("dup title", () => {
  singleton += 1;
  expect(singleton).toBe(1);
});

test.skip("skipped test is never spawned", () => {
  throw new Error("should never run");
});
