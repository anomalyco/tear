/**
 * Acts run to completion without the page being advanced under them: a slow act with a stream open
 * since boot succeeds, the timers it queued fire only after it returns, and an act wedged on a
 * reply only tear can deliver still fails clearly.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

type G = { log: string[]; go(): Promise<void> };

const PAGE = `<!doctype html><script>
window.log = [];
const es = new EventSource("http://server.tear.test/events");
es.onopen = () => log.push("open");
window.go = async () => { const r = await fetch("http://server.tear.test/slow"); log.push("got " + r.status); };
</script>`;

const slow = browser<void, "slow", string[]>({
  html: PAGE,
  act: async (page) => {
    await page.evaluate(() => {
      setTimeout(() => (globalThis as unknown as G).log.push("timer"), 0);
      (globalThis as unknown as G).log.push("step 1");
    });
    // A slow runner, a GC pause, a heavy page: real time passes inside the act.
    await Bun.sleep(600);
    await page.evaluate(() => void (globalThis as unknown as G).log.push("step 2"));
  },
  observe: (page) => page.evaluate(() => (globalThis as unknown as G).log),
});

describe("acts", () => {
  test("a slow act with an EventSource open since boot succeeds, and its 0 ms timer fires only after it returns", async () => {
    const h = harness(slow);
    await h.open();
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
    const r = await h.act("slow");
    expect(r.ok ? "ok" : `${r.error.kind}: ${r.error.message}`).toBe("ok");
    expect(await h.observe<string[]>()).toEqual(["open", "step 1", "step 2", "timer"]);
    await h.close();
  });

  test("the same act on a fast and a slow run makes the same page history", async () => {
    const runs: string[][] = [];
    for (const ms of [0, 400]) {
      const host = browser<void, null, string[]>({
        html: "<!doctype html><script>window.log = [];</script>",
        act: async (page) => {
          await page.evaluate(() => void setTimeout(() => (globalThis as unknown as G).log.push("timer"), 0));
          if (ms > 0) await Bun.sleep(ms);
          await page.evaluate(() => void (globalThis as unknown as G).log.push("step 2"));
        },
        observe: (page) => page.evaluate(() => (globalThis as unknown as G).log),
      });
      const h = harness(host);
      await h.open();
      await h.act(null);
      runs.push(await h.observe<string[]>());
      await h.close();
    }
    expect(runs[1]).toEqual(runs[0]!);
    expect(runs[0]).toEqual(["step 2", "timer"]);
  });

  test("an act that awaits a reply only tear can deliver still fails, naming the fix, while a boot stream stays open", async () => {
    const wedged = browser<void, "go", string[]>({
      html: PAGE,
      act: (page) => page.evaluate(() => (globalThis as unknown as G).go()),
    });
    const h = harness(wedged);
    await h.open();
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
    const r = await h.act("go");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("Don't await network results in act");
    await h.close();
  }, 20_000);
});
