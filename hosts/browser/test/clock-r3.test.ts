/**
 * Clock fidelity: overdue timers keep their own due times after an observe at a later T, Date.now()
 * floors T exactly, and performance marks and measures, document.timeline and Temporal.Now read T.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const host = browser<void, string, unknown[]>({
  html: "<!doctype html><script>window.log = [];</script>",
  act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: unknown[] }).log),
});

describe("clock fidelity", () => {
  test("timers overdue at an observe's later T still fire at their own due times", async () => {
    const h = harness(host);
    await h.open();
    await h.act("for (const d of [500, 1000]) setTimeout(() => log.push(Date.now() - 1767225600000), d);");
    h.now = EPOCH + 2000n * MS;
    expect(await h.observe<number[]>()).toEqual([]);
    await h.timers(EPOCH + 2000n * MS);
    expect(await h.observe<number[]>()).toEqual([500, 1000]);
    await h.close();
  });

  test("Date.now() and new Date() floor T exactly, even 1 ns before a millisecond", async () => {
    const h = harness(host);
    await h.open();
    const code = "log.push(Date.now() - 1767225600000, new Date().getTime() - 1767225600000);";
    ok(await h.act(code, EPOCH + 999_999n));
    ok(await h.act(code, EPOCH + 7n * MS + 999_999n));
    expect(await h.observe<number[]>()).toEqual([0, 0, 7, 7]);
    await h.close();
  });

  test("performance.mark and measure, document.timeline and Temporal.Now read T", async () => {
    const h = harness(host);
    await h.open();
    ok(
      await h.act(
        `log.push(performance.mark('a').startTime, performance.getEntriesByName('a')[0].startTime, document.timeline.currentTime);
        log.push(typeof Temporal === 'undefined' ? 'no Temporal' : Temporal.Now.instant().epochMilliseconds - 1767225600000);`,
        EPOCH + 250n * MS,
      ),
    );
    ok(
      await h.act(
        "const m = performance.measure('m', 'a'); log.push(m.startTime, m.duration, performance.measure('n').duration, performance.measure('o', { start: 'a' }).duration, performance.mark('b', { startTime: 5 }).startTime);",
        EPOCH + 400n * MS,
      ),
    );
    const log = await h.observe<unknown[]>();
    expect(log.slice(0, 3)).toEqual([250, 250, 250]);
    expect(log[3] === "no Temporal" || log[3] === 250).toBe(true);
    expect(log.slice(4)).toEqual([250, 150, 400, 150, 5]);
    await h.close();
  });

  test("performance.mark and measure keep the native argument checks, and an empty options object measures to T", async () => {
    const h = harness(host);
    await h.open();
    ok(
      await h.act(
        `performance.mark('a');
        const t = (f) => { try { const v = f(); log.push(v === undefined ? 'ok' : v.duration ?? v.startTime); } catch (e) { log.push(e.name); } };
        t(() => performance.measure());
        t(() => performance.mark());
        t(() => performance.mark('x', 5));
        t(() => performance.measure('m', { duration: 50 }));
        t(() => performance.measure('m', { detail: 1 }));
        t(() => performance.measure('m', {}));
        t(() => performance.measure('m', null));
        t(() => performance.measure('m', { start: 'a', duration: 50 }));
        t(() => Object.getOwnPropertyDescriptor(DocumentTimeline.prototype, 'currentTime').get.call({}));`,
        EPOCH + 300n * MS,
      ),
    );
    // Chromium's measure(name, {}) is measure(name): from the time origin to now (it doesn't throw).
    expect(await h.observe<unknown[]>()).toEqual(["TypeError", "TypeError", "TypeError", "TypeError", "TypeError", 300, 300, 50, "TypeError"]);
    await h.close();
  });

  test("Temporal.Now reads T to the nanosecond", async () => {
    const h = harness(host);
    await h.open();
    ok(
      await h.act(
        `if (typeof Temporal === 'undefined') log.push('no Temporal');
        else {
          const N = Temporal.Now;
          log.push(N.instant.name, String(N.instant().epochNanoseconds - 1767225600000000000n), N.zonedDateTimeISO().toString(), N.plainDateTimeISO().toString(), N.plainDateISO().toString(), N.plainTimeISO().toString(), N.zonedDateTimeISO('Asia/Tokyo').toString());
        }`,
        EPOCH + 1234n * MS + 567n,
      ),
    );
    const log = await h.observe<string[]>();
    if (log[0] !== "no Temporal") {
      expect(log).toEqual([
        "instant",
        "1234000567",
        "2026-01-01T00:00:01.234000567+00:00[UTC]",
        "2026-01-01T00:00:01.234000567",
        "2026-01-01",
        "00:00:01.234000567",
        "2026-01-01T09:00:01.234000567+09:00[Asia/Tokyo]",
      ]);
    }
    await h.close();
  });
});
