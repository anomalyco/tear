import { expect, test } from "@jest/globals";

let moduleSingletonCounter = 0;

test("cold-per-test 1 increments module singleton", () => {
  moduleSingletonCounter += 1;
  expect(moduleSingletonCounter).toBe(1);
});

test("cold-per-test 2 sees fresh module singleton under isolate=test", () => {
  moduleSingletonCounter += 1;
  expect(moduleSingletonCounter).toBe(1);
});
