/**
 * Round-4 audit regression tests for @tear/browser (Workstream W5):
 * - R4-21: bounded CDP VirtualTime chunking (>65-day jumps) & virtualized Document.prototype.lastModified
 * - R4-22: SVGSVGElement.prototype.getCurrentTime / setCurrentTime & deterministic SMIL <animate>
 * - R4-69: deterministic serialization of concurrent sibling subframe document loads
 * - R4-70: deterministic (startTime, name) sorting of performance.getEntries*
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const DAY = 24n * 3600n * 1000n * MS;

describe("R4-21: bounded virtual-time jumps & document.lastModified", () => {
  const host = browser<void, string, unknown>({
    files: {
      "ping.json": JSON.stringify({ ok: true }),
      "index.html": `<!doctype html><html><body><script>
      window.R = {
        bootNow: Date.now() - 1767225600000,
        bootLm: document.lastModified,
        fired: [],
        asyncLog: null,
        chained: null,
      };
      window.arm20d = () => {
        setTimeout(() => {
          window.R.fired.push([Date.now() - 1767225600000, document.lastModified]);
        }, 20 * 24 * 3600 * 1000);
        return "armed20d";
      };
      window.armAfterJump = () => {
        setTimeout(() => {
          window.R.fired.push([Date.now() - 1767225600000, document.lastModified]);
        }, 5000);
        return "armed";
      };
      window.armAsyncAfterJump = () => {
        setTimeout(async () => {
          const a = Date.now() - 1767225600000;
          await Promise.resolve();
          const b = Date.now() - 1767225600000;
          const res = await fetch("/ping.json");
          const data = await res.json();
          const c = Date.now() - 1767225600000;
          window.R.asyncLog = { a, b, c, ok: data.ok, lm: document.lastModified };
          setTimeout(() => {
            window.R.chained = [Date.now() - 1767225600000, document.lastModified];
          }, 25);
        }, 50);
        return "armedAsync";
      };
      window.checkBrand = () => {
        try {
          Object.getOwnPropertyDescriptor(Document.prototype, "lastModified").get.call({});
          return "no-throw";
        } catch (e) {
          return e.name;
        }
      };
      window.readLm = () => ({
        now: Date.now() - 1767225600000,
        lm: document.lastModified,
        lmDelta: new Date(document.lastModified).getTime() - 1767225600000,
      });
    </script></body></html>`,
    },
    act: (page, code) => page.evaluate((c) => (globalThis as unknown as Record<string, () => unknown>)[c]!(), code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { R: unknown }).R),
  });

  test("document.lastModified, async continuations, local fetch, and chained timers stay exact across >65-day jumps", async () => {
    const snapshots: unknown[] = [];
    for (let trial = 0; trial < 2; trial++) {
      const h = harness(host);
      await h.open({ seed: 7n });
      const brand = ok(await h.act("checkBrand")).result;
      ok(await h.act("arm20d"));
      const d100 = EPOCH + 100n * DAY;
      await h.timers(d100);
      const at100 = ok(await h.act("readLm", d100)).result;
      ok(await h.act("armAsyncAfterJump", d100));
      await h.timers(d100 + 100n * MS);
      await h.timers(d100 + 150n * MS);
      ok(await h.act("armAfterJump", d100 + 150n * MS));
      const d100Plus5s = d100 + 5150n * MS;
      await h.timers(d100Plus5s);
      const d200 = EPOCH + 200n * DAY;
      await h.timers(d200);
      const at200 = ok(await h.act("readLm", d200)).result;
      const obs = await h.observe();
      await h.close();
      snapshots.push({ brand, at100, at200, obs });
    }
    expect(snapshots[0]).toEqual(snapshots[1]);
    const first = snapshots[0] as {
      brand: string;
      at100: { now: number; lm: string; lmDelta: number };
      at200: { now: number; lm: string; lmDelta: number };
      obs: {
        bootNow: number;
        bootLm: string;
        fired: [number, string][];
        asyncLog: { a: number; b: number; c: number; ok: boolean; lm: string };
        chained: [number, string];
      };
    };
    expect(first.brand).toBe("TypeError");
    expect(first.obs.bootNow).toBe(0);
    expect(first.obs.bootLm).toBe("01/01/2026 00:00:00");
    expect(first.at100).toEqual({
      now: 100 * 86_400_000,
      lm: "04/11/2026 00:00:00",
      lmDelta: 100 * 86_400_000,
    });
    expect(first.obs.asyncLog.a).toBe(100 * 86_400_000 + 50);
    expect(first.obs.asyncLog.b).toBe(100 * 86_400_000 + 50);
    expect(first.obs.asyncLog.c).toBeGreaterThanOrEqual(100 * 86_400_000 + 50);
    expect(first.obs.asyncLog.c).toBeLessThanOrEqual(100 * 86_400_000 + 100);
    expect(first.obs.asyncLog.ok).toBe(true);
    expect(first.obs.asyncLog.lm).toBe("04/11/2026 00:00:00");
    expect(first.obs.chained).toEqual([first.obs.asyncLog.c + 25, "04/11/2026 00:00:00"]);
    expect(first.at200).toEqual({
      now: 200 * 86_400_000,
      lm: "07/20/2026 00:00:00",
      lmDelta: 200 * 86_400_000,
    });
    expect(first.obs.fired).toEqual([
      [20 * 86_400_000, "01/21/2026 00:00:00"],
      [100 * 86_400_000 + 5150, "04/11/2026 00:00:05"],
    ]);
  }, 30_000);
});

describe("R4-22: SVGSVGElement SMIL timeline anchored to virtual T=0", () => {
  const host = browser<void, string, unknown>({
    html: `<!doctype html><html><body>
      <svg id="s" width="100" height="20">
        <rect id="long" x="0" y="0" width="10" height="10">
          <animate attributeName="x" from="0" to="90" dur="10s" fill="freeze"/>
        </rect>
        <rect id="short" x="0" y="10" width="10" height="10">
          <animate attributeName="x" from="0" to="90" dur="0.001s" fill="freeze"/>
        </rect>
      </svg>
      <script>
        window.R = {
          bootShortX: Math.round(document.getElementById("short").x.animVal.value),
          bootCt: document.getElementById("s").getCurrentTime(),
          timerX: null,
        };
        window.armTimerRead = () => {
          setTimeout(() => {
            window.R.timerX = Math.round(document.getElementById("long").x.animVal.value);
          }, 2000);
          return "armed";
        };
        window.readSvg = () => {
          const svg = document.getElementById("s");
          return {
            now: Date.now() - 1767225600000,
            ct: svg.getCurrentTime(),
            paused: svg.animationsPaused(),
            longX: Math.round(document.getElementById("long").x.animVal.value),
            shortX: Math.round(document.getElementById("short").x.animVal.value),
          };
        };
        window.seekAndPause = () => {
          const svg = document.getElementById("s");
          svg.setCurrentTime(2);
          svg.pauseAnimations();
          return { ct: svg.getCurrentTime(), paused: svg.animationsPaused() };
        };
        window.unpause = () => {
          const svg = document.getElementById("s");
          svg.unpauseAnimations();
          return { ct: svg.getCurrentTime(), paused: svg.animationsPaused() };
        };
      </script>
    </body></html>`,
    act: (page, code) => page.evaluate((c) => (globalThis as unknown as Record<string, () => unknown>)[c]!(), code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { R: unknown }).R),
  });

  test("getCurrentTime(), short <animate>, setCurrentTime(), and pause/unpause are 100% deterministic", async () => {
    const runs: unknown[] = [];
    for (let trial = 0; trial < 2; trial++) {
      const h = harness(host);
      await h.open({ seed: 7n });
      const boot = await h.observe();
      const at0 = ok(await h.act("readSvg", EPOCH)).result;
      ok(await h.act("armTimerRead", EPOCH));
      const at10ms = ok(await h.act("readSvg", EPOCH + 10n * MS)).result;
      const at5s = ok(await h.act("readSvg", EPOCH + 5000n * MS)).result;
      const afterTimer = await h.observe();
      const paused = ok(await h.act("seekAndPause", EPOCH + 5000n * MS)).result;
      const stillPaused = ok(await h.act("readSvg", EPOCH + 8000n * MS)).result;
      const resumed = ok(await h.act("unpause", EPOCH + 8000n * MS)).result;
      const afterResume = ok(await h.act("readSvg", EPOCH + 9000n * MS)).result;
      await h.close();
      runs.push({ boot, at0, at10ms, at5s, afterTimer, paused, stillPaused, resumed, afterResume });
    }
    expect(runs[0]).toEqual(runs[1]);
    const r = runs[0] as {
      boot: { bootShortX: number; bootCt: number; timerX: number | null };
      at0: { ct: number; longX: number; shortX: number; paused: boolean };
      at10ms: { ct: number; shortX: number };
      at5s: { ct: number; longX: number; shortX: number };
      afterTimer: { timerX: number | null };
      paused: { ct: number; paused: boolean };
      stillPaused: { ct: number; paused: boolean };
      resumed: { ct: number; paused: boolean };
      afterResume: { ct: number; paused: boolean };
    };
    expect(r.boot.bootShortX).toBe(0);
    expect(r.boot.bootCt).toBe(0);
    expect(r.afterTimer.timerX).toBe(18);
    expect(r.at0.ct).toBe(0);
    expect(r.at0.longX).toBe(0);
    expect(r.at0.shortX).toBe(0);
    expect(r.at0.paused).toBe(false);
    expect(r.at10ms.ct).toBe(0.01);
    expect(r.at10ms.shortX).toBe(90);
    expect(r.at5s.ct).toBe(5);
    expect(r.at5s.longX).toBe(45);
    expect(r.paused).toEqual({ ct: 2, paused: true });
    expect(r.stillPaused.ct).toBe(2);
    expect(r.stillPaused.paused).toBe(true);
    expect(r.resumed).toEqual({ ct: 2, paused: false });
    expect(r.afterResume.ct).toBe(3);
  });
});

describe("R4-69: deterministic sibling subframe load ordering", () => {
  const host = browser<void, string, unknown>({
    files: {
      "seq.js": `window.seq = function () {
        var b = new Uint8Array(4);
        crypto.getRandomValues(b);
        return [Math.random(), crypto.randomUUID(), Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join("")];
      };`,
      "c.html": `<!doctype html><html><head><title>c</title></head><body>
        <script src="/seq.js"></script>
        <script>
          window.mine = seq();
          var n = new URLSearchParams(location.search).get("n");
          window.parent.R.order.push(n);
        </script>
      </body></html>`,
      "index.html": `<!doctype html><html><head><title>frames</title></head><body>
        <script src="/seq.js"></script>
        <script>
          window.R = { order: [], frames: {} };
          window.make = function () {
            for (var i = 0; i < 6; i++) {
              var f = document.createElement("iframe");
              f.dataset.n = String(i);
              f.src = "/c.html?n=" + i;
              document.body.appendChild(f);
            }
            return "made";
          };
          window.grab = function () {
            var fs = document.querySelectorAll("iframe");
            for (var i = 0; i < fs.length; i++) {
              var n = fs[i].dataset.n;
              R.frames[n] = fs[i].contentWindow && fs[i].contentWindow.mine ? fs[i].contentWindow.mine : null;
            }
            return Object.keys(R.frames).length;
          };
        </script>
      </body></html>`,
    },
    act: (page, code) => page.evaluate((c) => (globalThis as unknown as Record<string, () => unknown>)[c]!(), code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { R: unknown }).R),
  });

  test("six concurrent same-origin iframes execute scripts and seed PRNGs in exact order across runs", async () => {
    const runs: unknown[] = [];
    for (let trial = 0; trial < 3; trial++) {
      const h = harness(host);
      await h.open({ seed: 7n });
      h.now = EPOCH + 300n * MS;
      ok(await h.act("make"));
      h.now = EPOCH + 600n * MS;
      await h.timers(h.now);
      ok(await h.act("grab"));
      runs.push(await h.observe());
      await h.close();
    }
    expect(runs[0]).toEqual(runs[1]);
    expect(runs[1]).toEqual(runs[2]);
    const first = runs[0] as { order: string[]; frames: Record<string, unknown> };
    expect(first.order).toEqual(["0", "1", "2", "3", "4", "5"]);
    for (let i = 0; i < 6; i++) {
      expect(first.frames[String(i)]).not.toBeNull();
    }
  });

  test("immediate post-make observe() settles all dynamically appended iframes without intervening timers()", async () => {
    const runs: unknown[] = [];
    for (let trial = 0; trial < 2; trial++) {
      const h = harness(host);
      await h.open({ seed: 7n });
      ok(await h.act("make", EPOCH + 100n * MS));
      const obs = await h.observe();
      await h.close();
      runs.push(obs);
    }
    expect(runs[0]).toEqual(runs[1]);
    const first = runs[0] as { order: string[] };
    expect(first.order).toEqual(["0", "1", "2", "3", "4", "5"]);
  });

  test("static sibling iframes at boot() load deterministically without 2s VirtualTime stalls", async () => {
    const staticHost = browser<void, string, unknown>({
      files: {
        "seq.js": `window.seq = function () { return [Math.random(), crypto.randomUUID()]; };`,
        "c.html": `<!doctype html><html><body>
          <script src="/seq.js"></script>
          <script>
            window.mine = seq();
            var n = new URLSearchParams(location.search).get("n");
            window.parent.R.order.push(n);
            window.parent.R.frames[n] = window.mine;
          </script>
        </body></html>`,
        "index.html": `<!doctype html><html><body>
          <script>window.R = { order: [], frames: {} };</script>
          <iframe src="/c.html?n=0"></iframe>
          <iframe src="/c.html?n=1"></iframe>
          <iframe src="/c.html?n=2"></iframe>
        </body></html>`,
      },
      observe: (page) => page.evaluate(() => (globalThis as unknown as { R: unknown }).R),
    });
    const runs: unknown[] = [];
    const t0 = Date.now();
    for (let trial = 0; trial < 2; trial++) {
      const h = harness(staticHost);
      await h.open({ seed: 7n });
      runs.push(await h.observe());
      await h.close();
    }
    expect(Date.now() - t0).toBeLessThan(8000);
    expect(runs[0]).toEqual(runs[1]);
    const first = runs[0] as { order: string[]; frames: Record<string, unknown> };
    expect(first.order).toEqual(["0", "1", "2"]);
    expect(Object.keys(first.frames).sort()).toEqual(["0", "1", "2"]);
  });

  test("subframe pre-DOMContentLoaded redirect does not self-deadlock waitForSubframeReady", async () => {
    const redirHost = browser<void, string, unknown>({
      files: {
        "a.html": `<!doctype html><html><body><script>window.parent.R.log.push("a"); location.replace("/b.html");</script></body></html>`,
        "b.html": `<!doctype html><html><body><script>window.parent.R.log.push("b");</script></body></html>`,
        "index.html": `<!doctype html><html><body>
          <script>
            window.R = { log: [] };
            window.go = () => {
              const f = document.createElement("iframe");
              f.src = "/a.html";
              document.body.appendChild(f);
              return "ok";
            };
          </script>
        </body></html>`,
      },
      act: (page, code) => page.evaluate((c) => (globalThis as unknown as Record<string, () => unknown>)[c]!(), code),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { R: unknown }).R),
    });
    const h = harness(redirHost);
    await h.open({ seed: 7n });
    const t0 = Date.now();
    ok(await h.act("go", EPOCH + 50n * MS));
    const elapsed = Date.now() - t0;
    const obs = (await h.observe()) as { log: string[] };
    await h.close();
    expect(obs.log).toEqual(["a", "b"]);
    expect(elapsed).toBeLessThan(1800);
  });
});

describe("R4-70: deterministic performance.getEntries* ordering", () => {
  const host = browser<void, string, unknown>({
    files: {
      "z.js": "window.__z = 1;",
      "a.js": "window.__a = 1;",
      "m.js": "window.__m = 1;",
      "index.html": `<!doctype html><html><body>
        <script src="/z.js"></script>
        <script src="/a.js"></script>
        <script src="/m.js"></script>
        <script>
          window.readPerf = () => {
            performance.mark("mark-b");
            performance.mark("mark-a");
            return {
              resources: performance.getEntriesByType("resource").map((e) => [e.startTime, e.name]),
              all: performance.getEntries().map((e) => [e.startTime, e.name, e.entryType]),
              byName: performance.getEntriesByName("mark-a").map((e) => [e.startTime, e.name]),
            };
          };
          window.markLater = () => {
            performance.mark("mark-later");
            return performance.getEntriesByType("mark").map((e) => [e.startTime, e.name]);
          };
        </script>
      </body></html>`,
    },
    act: (page, code) => page.evaluate((c) => (globalThis as unknown as Record<string, () => unknown>)[c]!(), code),
  });

  test("performance.getEntries* sorts deterministically by (startTime, name)", async () => {
    const runs: unknown[] = [];
    for (let trial = 0; trial < 2; trial++) {
      const h = harness(host);
      await h.open({ seed: 7n });
      const r1 = ok(await h.act("readPerf", EPOCH + 100n * MS)).result;
      const r2 = ok(await h.act("markLater", EPOCH + 250n * MS)).result;
      await h.close();
      runs.push({ r1, r2 });
    }
    expect(runs[0]).toEqual(runs[1]);
    const { r1, r2 } = runs[0] as {
      r1: { resources: [number, string][]; all: [number, string, string][]; byName: [number, string][] };
      r2: [number, string][];
    };
    const resNames = r1.resources.map(([, name]) => new URL(name).pathname);
    expect(resNames).toEqual(["/a.js", "/m.js", "/z.js"]);
    expect(r2).toEqual([
      [100, "mark-a"],
      [100, "mark-b"],
      [250, "mark-later"],
    ]);
  });
});

describe("R5-10: deterministic curNs() across bulk timers() jump with mid-jump await fetch()", () => {
  const E = Number(EPOCH / MS);
  const DAY = 24n * 3600n * 1000n * MS;
  const host = browser<void, string, unknown>({
    files: {
      "ping.json": JSON.stringify({ ok: true }),
      "index.html": `<!doctype html><html><body><script>
        window.E = ${E};
        window.R = { log: [] };
        window.arm = (atDays) => {
          setTimeout(async () => {
            window.R.log.push(["a", Date.now() - window.E]);
            const res = await fetch("/ping.json");
            await res.json();
            window.R.log.push(["b", Date.now() - window.E, performance.now(), document.lastModified]);
          }, atDays * 24 * 3600 * 1000);
          return "armed";
        };
      </script></body></html>`,
    },
    act: (page, code) => page.evaluate((c) => (0, eval)(c) as unknown, code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { R: unknown }).R),
  });

  test("30d and 137d bulk jumps keep curNs() pinned to timer dueMs across await fetch()", async () => {
    for (const [atDays, jumpDays, expectedLastMod] of [
      [20, 30, "01/21/2026 00:00:00"],
      [20, 137, "01/21/2026 00:00:00"],
      [24, 137, "01/25/2026 00:00:00"],
    ] as const) {
      const expectedMs = atDays * 24 * 3600 * 1000;
      const runs: unknown[] = [];
      for (let trial = 0; trial < 2; trial++) {
        const h = harness(host);
        await h.open({ seed: 17n });
        ok(await h.act(`window.arm(${atDays})`));
        await h.timers(EPOCH + BigInt(jumpDays) * DAY);
        runs.push(await h.observe());
        await h.close();
      }
      expect(runs[0]).toEqual(runs[1]);
      expect(runs[0]).toEqual({
        log: [
          ["a", expectedMs],
          ["b", expectedMs, expectedMs, expectedLastMod],
        ],
      });
    }
  });
});

describe("CSS scroll-driven animation-timeline", () => {
  test("scroll(), view(), unattached timeline-scope, and animation-timeline: none do not throw and keep scroll progress deterministic", async () => {
    const html = [
      "<!doctype html>",
      "<style>",
      "  @keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }",
      "  body { timeline-scope: --deferred; }",
      "  #scroller { width: 200px; height: 100px; overflow: auto; }",
      "  #spacer { height: 600px; }",
      "  #fade { animation-name: fade-in; animation-timing-function: linear; animation-fill-mode: both; animation-timeline: scroll(nearest); }",
      "  #viewbox { animation-name: fade-in; animation-timing-function: linear; animation-fill-mode: both; animation-timeline: view(); }",
      "  #deferred { animation-name: fade-in; animation-timing-function: linear; animation-fill-mode: both; animation-timeline: --deferred; }",
      "  #none { animation: fade-in 200ms linear both; animation-timeline: none; }",
      "</style>",
      "<body><div id='scroller'><div id='fade'>fade</div><div id='viewbox'>view</div><div id='spacer'></div></div><div id='deferred'>d</div><div id='none'>n</div></body>",
    ].join("");
    const host = browser<void, string, unknown>({
      files: { "index.html": html },
      act: (page, code) => page.evaluate((c) => (0, eval)(c) as unknown, code),
      observe: (page) =>
        page.evaluate(`(() => {
          const obs = globalThis.__obs ?? {};
          const fade = document.getElementById("fade");
          return { ...obs, observedOpacity: fade ? Number(getComputedStyle(fade).opacity) : -1 };
        })()`),
    });
    const runs: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const h = harness(host);
      await h.open({ seed: 17n });
      ok(
        await h.act(`(() => {
          const s = document.getElementById("scroller");
          s.scrollTop = 250;
          requestAnimationFrame(() => {});
          setTimeout(() => {
            const fade = document.getElementById("fade");
            window.__obs = {
              top: s.scrollTop,
              anims: document.getAnimations().length,
              fadeOpacity: Number(getComputedStyle(fade).opacity),
              now: Date.now(),
            };
          }, 50);
          return "ok";
        })()`),
      );
      await h.timers(EPOCH + 100n * MS);
      runs.push(await h.observe());
      await h.close();
    }
    expect(runs[0]).toEqual(runs[1]);
    const r0 = runs[0] as { top: number; anims: number; fadeOpacity: number; observedOpacity: number; now: number };
    expect(r0.top).toBe(250);
    expect(r0.anims).toBeGreaterThanOrEqual(2);
    expect(Math.max(r0.fadeOpacity, r0.observedOpacity)).toBeGreaterThan(0);
    expect(r0.now).toBe(Number((EPOCH + 50n * MS) / MS));
  });
});
