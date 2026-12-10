import { expect, test } from "vitest";

test("planted assertion failure", () => {
  expect(1 + 1).toBe(3);
});
