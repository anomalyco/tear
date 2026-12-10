import { expect, test } from "@jest/globals";

test("planted assertion failure is reported cleanly", () => {
  expect(1 + 1).toBe(3);
});
