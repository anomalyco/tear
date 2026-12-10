/** The page's clock is tear's: Date, performance.now, timers and frames move only with T. */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const PAGE = `<!doctype html><title>clock</title><script>
window.log = [];
const t0 = Date.now();
log.push(["boot", t0, performance.now(), new Date().toISOString(), Date()]);
setTimeout(() => log.push(["t100", Date.now() - t0, performance.now()]), 100);
let n = 0;
const iv = setInterval(() => { log.push(["iv", Date.now() - t0]); if (++n === 3) clearInterval(iv); }, 50);
requestAnimationFrame((ts) => log.push(["raf", ts, performance.now()]));
const never = setTimeout(() => log.push(["cancelled"]), 10);
clearTimeout(never);
setTimeout(() => Promise.resolve().then(() => log.push(["micro", Date.now() - t0])), 0);
</script>`;

const host = browser<void, null, unknown[]>({ html: PAGE, observe: (page) => page.evaluate(() => (globalThis as unknown as { log: unknown[] }).log) });

describe("virtual clock", () => {
  test("Date, performance.now, setTimeout, setInterval and requestAnimationFrame run on T, reporting nextTimerNs", async () => {
    const h = harness(host);
    const opened = await h.open();
    // The 0 ms timer (and its microtask) already ran at open; the next is the first frame.
    expect(opened.nextTimerNs).toBe(EPOCH + 16n * MS);
    let log = await h.observe<unknown[][]>();
    expect(log[0]).toEqual(["boot", 1767225600000, 0, "2026-01-01T00:00:00.000Z", "Thu Jan 01 2026 00:00:00 GMT+0000 (Coordinated Universal Time)"]);
    expect(log[1]).toEqual(["micro", 0]);
    expect(log.length).toBe(2);

    expect((await h.timers(EPOCH + 16n * MS)).nextTimerNs).toBe(EPOCH + 50n * MS);
    expect((await h.observe<unknown[][]>()).slice(2)).toEqual([["raf", 16, 16]]);
    expect((await h.timers(EPOCH + 50n * MS)).nextTimerNs).toBe(EPOCH + 100n * MS);
    expect((await h.timers(EPOCH + 100n * MS)).nextTimerNs).toBe(EPOCH + 150n * MS);
    expect((await h.timers(EPOCH + 150n * MS)).nextTimerNs).toBe(null);
    log = await h.observe<unknown[][]>();
    expect(log.slice(3)).toEqual([["iv", 50], ["t100", 100, 100], ["iv", 100], ["iv", 150]]);
    await h.close();
  });

  test("time never moves by itself: real time passing changes nothing", async () => {
    const h = harness(host);
    await h.open();
    await Bun.sleep(150);
    expect((await h.timers(EPOCH)).nextTimerNs).toBe(EPOCH + 16n * MS);
    expect((await h.observe<unknown[][]>()).length).toBe(2);
    // A jump past several timers fires them all, in due order, with the clock at T.
    expect((await h.timers(EPOCH + 1000n * MS)).nextTimerNs).toBe(null);
    const log = await h.observe<unknown[][]>();
    expect(log.slice(2).map((e) => e[0])).toEqual(["raf", "iv", "t100", "iv", "iv"]);
    await h.close();
  });
});
