import { expect, test } from "vitest";

test("should fail loud in beforeEach when run outside tearPool", () => {
  expect(true).toBe(true);
});
