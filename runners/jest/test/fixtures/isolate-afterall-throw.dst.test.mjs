import { afterAll, expect, test } from "@jest/globals";

afterAll(() => {
  throw new Error("afterAll boom");
});

test("passing test whose afterAll throws", () => {
  expect(1 + 1).toBe(2);
});
