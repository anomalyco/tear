/**
 * Clock edge cases: AbortSignal.timeout on T, delays that aren't small integers, timers fired at
 * their own due times across a jump, a navigated page that starts at T, observe at the request's
 * T, and Web API fidelity (Date.length, getRandomValues' accepted views).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

type G = { log: unknown[] };
const host = browser<void, string, unknown[]>({
  files: {
    "index.html": "<!doctype html><script>window.log = [];</script><a id='next' href='/p2.html'>next</a>",
    "p2.html": "<!doctype html><script>window.log = ['p2 boot ' + (Date.now() - 1767225600000)]; setTimeout(() => log.push('p2 timer ' + (Date.now() - 1767225600000)), 1000);</script>",
  },
  act: async (page, code) => {
    if (code === "navigate") await page.click("#next");
    else await page.evaluate((c) => void (0, eval)(c), code);
  },
  observe: (page) => page.evaluate(() => (globalThis as unknown as G).log),
});

describe("clock edge cases", () => {
  test("AbortSignal.timeout runs on T, not on real time", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("const s = AbortSignal.timeout(30); s.onabort = () => log.push('aborted ' + s.reason.name); log.push('armed');");
    expect(r.nextTimerNs).toBe(EPOCH + 30n * MS);
    await Bun.sleep(100);
    expect(await h.observe<string[]>()).toEqual(["armed"]);
    await h.timers(EPOCH + 30n * MS);
    expect(await h.observe<string[]>()).toEqual(["armed", "aborted TimeoutError"]);
    await h.close();
  });

  test("Infinity, NaN and huge delays don't throw and keep every timer on the wire", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("for (const d of [Infinity, NaN, -5, 'x']) setTimeout(() => log.push('fired ' + d), d); setTimeout(() => log.push('huge'), Number.MAX_SAFE_INTEGER); setTimeout(() => log.push('max'), 2147483647);");
    expect(r.ok ? "ok" : r.error.message).toBe("ok");
    expect(await h.observe<string[]>()).toEqual(["fired Infinity", "fired NaN", "fired -5", "fired x", "huge"]);
    expect(r.nextTimerNs).toBe(EPOCH + 2147483647n * MS);
    await h.close();
  });

  test("a jump past several timers fires each at its own due time, and nested timers keep causal order", async () => {
    const h = harness(host);
    await h.open();
    await h.act(`const t0 = Date.now();
      setTimeout(() => { log.push('t50 ' + (Date.now() - t0)); setTimeout(() => log.push('t80 ' + (Date.now() - t0) + ' ' + performance.now()), 30); }, 50);
      setTimeout(() => log.push('t100 ' + (Date.now() - t0)), 100);
      requestAnimationFrame((ts) => log.push('raf ' + ts));`);
    await h.timers(EPOCH + 1000n * MS);
    expect(await h.observe<string[]>()).toEqual(["raf 16", "t50 50", "t80 80 80", "t100 100"]);
    await h.close();
  });

  test("a page the app navigates to starts at T, and its timers count from there", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("navigate", EPOCH + 5000n * MS);
    expect(r.ok ? "ok" : r.error.message).toBe("ok");
    expect(await h.observe<string[]>()).toEqual(["p2 boot 5000"]);
    expect(r.nextTimerNs).toBe(EPOCH + 6000n * MS);
    await h.timers(EPOCH + 6000n * MS);
    expect(await h.observe<string[]>()).toEqual(["p2 boot 5000", "p2 timer 6000"]);
    await h.close();
  });

  test("observe reads the page at the request's T", async () => {
    const at = browser<void, null, number>({ html: "<!doctype html><p>hi</p>", observe: (page) => page.evaluate(() => Date.now() - 1767225600000) });
    const h = harness(at);
    await h.open();
    h.now = EPOCH + 700n * MS;
    expect(await h.observe<number>()).toBe(700);
    await h.close();
  });

  test("Date.length is 7, and getRandomValues refuses float arrays and DataViews", async () => {
    const h = harness(host);
    await h.open();
    await h.act(`log.push(Date.length);
      for (const v of [new Float32Array(2), new Float64Array(2), new DataView(new ArrayBuffer(4))]) {
        try { crypto.getRandomValues(v); log.push('filled'); } catch (e) { log.push(e.name); }
      }
      log.push(crypto.getRandomValues(new BigUint64Array(1)).length);`);
    expect(await h.observe<unknown[]>()).toEqual([7, "TypeMismatchError", "TypeMismatchError", "TypeMismatchError", 1]);
    await h.close();
  });
});
