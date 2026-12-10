import { aroundEach, beforeEach, expect, test, vi } from "vitest";
import { dst } from "../../src/index.ts";

aroundEach(async (runTest) => {
  await runTest();
}, 50);

beforeEach(async () => {
  await dst.advanceMs(10_000);
}, 50);

test("explicit 50ms timeout survives 300s virtual advance", { timeout: 50 }, async () => {
  setTimeout(() => {}, 60_000);
  await dst.advanceMs(300_000);
  expect(dst.elapsedMs()).toBe(310_000);
});

test("vi.waitFor runs on virtual timers and cleans up cleanly", async () => {
  let ready = false;
  setTimeout(() => {
    ready = true;
  }, 150);

  const waitPromise = vi.waitFor(
    () => {
      if (!ready) throw new Error("not ready");
      return "ok";
    },
    { timeout: 1_000, interval: 50 },
  );

  await dst.advanceMs(200);
  await expect(waitPromise).resolves.toBe("ok");
});

test("user class named TaskDeadline still observes advancing performance.now()", async () => {
  class TaskDeadline {
    measure() {
      return performance.now();
    }
  }
  const td = new TaskDeadline();
  const t0 = td.measure();
  await dst.advanceMs(250);
  const t1 = td.measure();
  expect(t1 - t0).toBe(250);
});
