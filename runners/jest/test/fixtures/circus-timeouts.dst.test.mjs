import { beforeEach, expect, test } from "@jest/globals";
import { dst } from "@tear/jest-runner";

beforeEach(async () => {
  await dst.advanceMs(10_000);
}, 50);

test("t06-01: 60s budget with two virtual timers + 5min advance", async () => {
  setTimeout(() => {}, 60_000);
  setTimeout(() => {}, 120_000);
  await dst.advanceMs(300_000);
  expect(dst.elapsedMs()).toBe(310_000);
}, 60_000);

test("t04-b7: 50ms budget survives >24.85-day (10 year) virtual jump + async I/O", async () => {
  const tenYearsMs = 10 * 365 * 86_400_000;
  await dst.advanceMs(tenYearsMs);
  await new Promise((resolve) => setImmediate(resolve));
  expect(dst.elapsedMs()).toBe(tenYearsMs + 10_000);
}, 50);

test("t06-08: user cannot spoof jest-circus timeout filter", async () => {
  globalThis._makeTimeoutMessage = (ms) => "spoof:" + ms;
  let fired = 0;
  const reject = () => {
    fired++;
  };
  setTimeout(() => reject(_makeTimeoutMessage(100)), 100);
  expect(dst.pendingTimers().length).toBe(1);
  await dst.advanceMs(200);
  expect(fired).toBe(1);
  delete globalThis._makeTimeoutMessage;
});
