import { expect, test } from "@jest/globals";

test("t07-04 / t11: user env vars and JEST_WORKER_ID are forwarded to worker", () => {
  expect(process.env.TEAR_ENV_CANARY).toBe("canary-value");
  expect(process.env.CI).toBe("true");
  expect(typeof process.env.JEST_WORKER_ID).toBe("string");
  expect(process.env.JEST_WORKER_ID.length).toBeGreaterThan(0);
});
