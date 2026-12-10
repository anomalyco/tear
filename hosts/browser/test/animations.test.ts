/**
 * Phase 2 Virtual Animation Controller + CDP Animation.setPlaybackRate(0) test suite.
 * Covers all findings from the 6-track adversarial animation audit:
 * - Track A: CSS transitions (transitionrun/start/end/cancel, Kobalte unmount, delay, retarget, @starting-style)
 * - Track B: CSS @keyframes (events without rAF/observers, delays, infinite, animation-play-state, fill-mode, mid-jump, zero rAF lag)
 * - Track C: WAAPI full API (playState, deterministic startTime, ready/finished, pause/play, currentTime seek, reverse, playbackRate/updatePlaybackRate, cancel, finish)
 * - Track D: Scroll-driven timelines (scroll()/view() record === no-record), document.startViewTransition(), late-born animations
 * - Track E: rAF clock alignment, SVG SMIL exact animVal & beginElement/endEvent precision, mid-jump animation chaining
 * - Track F: 3x cold-launch full-page PNG SHA-256 determinism on a heavy mixed animation scene
 */
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const T = (ms: number) => EPOCH + BigInt(ms) * MS;
const EPOCH_MS = Number(EPOCH / MS);
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

// -----------------------------------------------------------------------------------------------
// Track A: CSS transitions
// -----------------------------------------------------------------------------------------------
describe("animations: Track A — CSS transitions", () => {
  const HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
body { margin: 0; }
.el { width: 40px; height: 40px; }
#a { transform: translateX(0px); transition: transform 200ms linear; }
#a.go { transform: translateX(100px); }
#b { transform: translateX(0px); transition: transform 200ms linear; }
#b.go { transform: translateX(100px); }
#d { opacity: 0; transition: opacity 200ms linear 150ms; }
#d.go { opacity: 1; }
#e { display: none; opacity: 0; transition: opacity 300ms linear; }
#e.on { display: block; opacity: 1; }
@starting-style { #e.on { opacity: 0; } }
#r { transform: translateX(0px); transition: transform 500ms linear; }
#r.go { transform: translateX(100px); }
</style></head><body>
<div id="a" class="el"></div><div id="b" class="el"></div><div id="d" class="el"></div><div id="e" class="el"></div><div id="r" class="el"></div>
<script>
window.log = []; window.t0 = 0;
window.mark = function (name, extra) { log.push(name + "@" + (Date.now() - t0) + (extra === undefined ? "" : ":" + extra)); };
window.on = function (id, ev, fn) { document.getElementById(id).addEventListener(ev, fn); };
window.px = function (id) {
  var el = document.getElementById(id);
  if (!el) return null;
  var m = getComputedStyle(el).transform;
  return m === "none" ? 0 : parseFloat(m.split(",")[4]);
};
window.op = function (id) {
  var el = document.getElementById(id);
  return el ? parseFloat(getComputedStyle(el).opacity) : null;
};
window.disp = function (id) { return getComputedStyle(document.getElementById(id)).display; };
window.snap = function () {
  return {
    log: log.slice(),
    now: Date.now() - t0,
    px: { a: px("a"), b: px("b"), d: px("d"), e: px("e"), r: px("r") },
    op: { a: op("a"), b: op("b"), d: op("d"), e: op("e"), r: op("r") },
    disp: { e: disp("e") },
    els: document.querySelectorAll(".el").length,
    hasB: document.getElementById("b") !== null,
    states: document.getAnimations().map(function (x) { return x.playState; }),
  };
};
</script></body></html>`;

  type Snap = {
    log: string[];
    now: number;
    px: { a: number | null; b: number | null; d: number | null; e: number | null; r: number | null };
    op: { a: number | null; b: number | null; d: number | null; e: number | null; r: number | null };
    disp: { e: string };
    els: number;
    hasB: boolean;
    states: string[];
  };

  const host = browser<void, string, Snap>({
    html: HTML,
    act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
    observe: (page) => page.evaluate("window.snap()") as Promise<Snap>,
  });

  test("transitionrun/start/end, playState running, and WAAPI finish fire at exact timestamps", async () => {
    const h = harness(host);
    await h.open();
    ok(
      await h.act(
        [
          "window.t0 = Date.now();",
          "['transitionrun','transitionstart','transitionend','transitioncancel'].forEach(function (e) { on('a', e, function () { mark(e); }); });",
          "window.__wa = document.getElementById('a').animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 100 });",
          "window.__wa.onfinish = function () { mark('wa-onfinish'); };",
          "window.__wa.finished.then(function () { mark('wa-resolved'); });",
          "document.getElementById('a').classList.add('go');",
        ].join("\n"),
      ),
    );
    await h.timers(T(50));
    let s = await h.observe<Snap>();
    expect(s.states).toEqual(["running", "running"]);
    expect(s.log).toEqual(["transitionrun@0", "transitionstart@0"]);

    await h.timers(T(199));
    s = await h.observe<Snap>();
    expect(s.px.a).toBeCloseTo(99.5, 1);
    expect(s.log).toContain("wa-onfinish@100");
    expect(s.log).toContain("wa-resolved@100");
    expect(s.log.filter((l) => l.startsWith("transitionend"))).toEqual([]);

    await h.timers(T(300));
    s = await h.observe<Snap>();
    expect(s.px.a).toBe(100);
    expect(s.log.filter((l) => l.startsWith("transitionend"))).toEqual(["transitionend@200"]);
    await h.close();
  });

  test("Kobalte/Radix unmount inside transitionend removes the exiting node cleanly at T=200", async () => {
    const h = harness(host);
    await h.open();
    ok(
      await h.act(
        [
          "window.t0 = Date.now();",
          "var b = document.getElementById('b');",
          "['transitionrun','transitionstart','transitionend'].forEach(function (e) { b.addEventListener(e, function () { mark(e); if (e === 'transitionend') b.remove(); }); });",
          "b.classList.add('go');",
        ].join("\n"),
      ),
    );
    await h.timers(T(250));
    let s = await h.observe<Snap>();
    expect(s.log).toEqual(["transitionrun@0", "transitionstart@0", "transitionend@200"]);
    expect(s.hasB).toBe(false);
    expect(s.els).toBe(4);
    await h.timers(T(2000));
    s = await h.observe<Snap>();
    expect(s.log.filter((l) => l.startsWith("transitionend"))).toHaveLength(1);
    await h.close();
  });

  test("transition-delay 150ms + 200ms linear fires run@0, start@150, end@350", async () => {
    const h = harness(host);
    await h.open();
    ok(
      await h.act(
        [
          "window.t0 = Date.now();",
          "['transitionrun','transitionstart','transitionend'].forEach(function (e) { on('d', e, function () { mark(e); }); });",
          "document.getElementById('d').classList.add('go');",
        ].join("\n"),
      ),
    );
    let s = await h.observe<Snap>();
    expect(s.op.d).toBe(0);
    expect(s.log).toEqual(["transitionrun@0"]);

    await h.timers(T(250));
    s = await h.observe<Snap>();
    expect(s.op.d).toBeCloseTo(0.5, 2);
    expect(s.log).toEqual(["transitionrun@0", "transitionstart@150"]);

    await h.timers(T(400));
    s = await h.observe<Snap>();
    expect(s.op.d).toBe(1);
    expect(s.log).toEqual(["transitionrun@0", "transitionstart@150", "transitionend@350"]);
    await h.close();
  });

  test("mid-flight retarget fires transitioncancel@150, reverses without snap, and ends@300", async () => {
    const h = harness(host);
    await h.open();
    ok(
      await h.act(
        [
          "window.t0 = Date.now();",
          "['transitionrun','transitionstart','transitionend','transitioncancel'].forEach(function (e) { on('r', e, function () { mark(e, px('r').toFixed(2)); }); });",
          "document.getElementById('r').classList.add('go');",
        ].join("\n"),
      ),
    );
    await h.timers(T(150));
    let s = await h.observe<Snap>();
    expect(s.px.r).toBeCloseTo(30, 1);

    ok(await h.act("document.getElementById('r').classList.remove('go');", T(150)));
    s = await h.observe<Snap>();
    expect(s.px.r).toBeCloseTo(30, 1);
    expect(s.log.filter((l) => l.startsWith("transitioncancel@150"))).toHaveLength(1);

    await h.timers(T(300));
    s = await h.observe<Snap>();
    expect(s.px.r).toBe(0);
    expect(s.log.filter((l) => l.startsWith("transitionend@300"))).toHaveLength(1);
    await h.close();
  });

  test("@starting-style entry transition fires run@0, start@0, interpolates, and ends@300", async () => {
    const h = harness(host);
    await h.open();
    ok(
      await h.act(
        [
          "window.t0 = Date.now();",
          "['transitionrun','transitionstart','transitionend'].forEach(function (e) { on('e', e, function () { mark(e); }); });",
          "document.getElementById('e').classList.add('on');",
        ].join("\n"),
      ),
    );
    let s = await h.observe<Snap>();
    expect(s.disp.e).toBe("block");
    expect(s.op.e).toBe(0);

    await h.timers(T(150));
    s = await h.observe<Snap>();
    expect(s.op.e).toBeCloseTo(0.5, 2);

    await h.timers(T(350));
    s = await h.observe<Snap>();
    expect(s.op.e).toBe(1);
    expect(s.log).toEqual(["transitionrun@0", "transitionstart@0", "transitionend@300"]);
    await h.close();
  });
});

// -----------------------------------------------------------------------------------------------
// Track B: CSS @keyframes
// -----------------------------------------------------------------------------------------------
describe("animations: Track B — CSS @keyframes", () => {
  const HTML = `<!doctype html><html><head><style>
@keyframes slide { from { transform: translateX(0px); } to { transform: translateX(100px); } }
@keyframes slide400 { from { transform: translateX(0px); } to { transform: translateX(400px); } }
</style></head><body><script>
window.log = [];
for (const type of ["animationstart", "animationiteration", "animationend", "animationcancel"]) {
  document.addEventListener(type, (e) => log.push([type, e.animationName, Math.round(e.elapsedTime * 1000), Date.now() - ${EPOCH_MS}]), true);
}
window.at = (id) => { const t = getComputedStyle(document.getElementById(id)).transform; return t === "none" ? "none" : Math.round(new DOMMatrix(t).m41 * 100) / 100; };
window.mk = (id, anim) => { const d = document.createElement("div"); d.id = id; d.style.cssText = "width:10px;height:10px;animation:" + anim; document.body.appendChild(d); return id; };
window.xs = (...ids) => ids.map(at);
window.st = (id) => { const a = document.getElementById(id).getAnimations()[0]; return [a.playState, a.currentTime === null ? null : Math.round(Number(a.currentTime))]; };
window.raf = () => requestAnimationFrame(() => raf());
</script></body></html>`;

  const host = browser<void, string, unknown[]>({
    html: HTML,
    act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
    observe: (page) => page.evaluate("window.log") as Promise<unknown[]>,
  });

  test("2x 100ms iterations without rAF/observers fire start@0, iteration@100, end@200", async () => {
    const h = harness(host);
    await h.open();
    ok(await h.act("mk('e1', 'slide 100ms linear 2')", T(0)));
    ok(await h.act("log.push(['x', at('e1')])", T(50)));
    ok(await h.act("log.push(['x', at('e1')])", T(100)));
    ok(await h.act("log.push(['x', at('e1')])", T(150)));
    ok(await h.act("log.push(['x', at('e1')])", T(200)));
    ok(await h.act("log.push(['x', at('e1')])", T(210)));
    expect(await h.observe<unknown[]>()).toEqual([
      ["animationstart", "slide", 0, 0],
      ["x", 50],
      ["animationiteration", "slide", 100, 100],
      ["x", 0],
      ["x", 50],
      ["animationend", "slide", 200, 200],
      ["x", "none"],
      ["x", "none"],
    ]);
    await h.close();
  });

  test("animation-play-state: paused freezes until switched to running, then finishes at T=200", async () => {
    const h = harness(host);
    await h.open();
    ok(await h.act("mk('p', 'slide 100ms linear both'); document.getElementById('p').style.animationPlayState = 'paused'", T(0)));
    ok(await h.act("log.push(['T50', at('p')])", T(50)));
    ok(await h.act("log.push(['T100', at('p')])", T(100)));
    ok(await h.act("document.getElementById('p').style.animationPlayState = 'running'; log.push(['resumed', at('p')])", T(100)));
    ok(await h.act("log.push(['T150', at('p')])", T(150)));
    ok(await h.act("log.push(['T250', at('p')])", T(250)));
    expect(await h.observe<unknown[]>()).toEqual([
      ["animationstart", "slide", 0, 0],
      ["T50", 0],
      ["T100", 0],
      ["resumed", 0],
      ["T150", 50],
      ["animationend", "slide", 100, 200],
      ["T250", 100],
    ]);
    await h.close();
  });

  test("infinite alternate/reverse report playState running and exact transforms", async () => {
    const h = harness(host);
    await h.open();
    ok(await h.act("mk('alt', 'slide 100ms linear infinite alternate'); mk('rev', 'slide 100ms linear infinite reverse')", T(0)));
    for (const ms of [0, 100, 250, 500, 750]) ok(await h.act(`log.push(['T${ms}', ...xs('alt','rev')])`, T(ms)));
    ok(await h.act("log.push(['state', st('alt')[0], st('rev')[0]])", T(900)));
    const log = await h.observe<unknown[]>();
    const samples = log.filter((e) => Array.isArray(e) && !String(e[0]).startsWith("animation"));
    expect(samples).toEqual([
      ["T0", 0, 100],
      ["T100", 100, 100],
      ["T250", 50, 50],
      ["T500", 100, 100],
      ["T750", 50, 50],
      ["state", "running", "running"],
    ]);
    await h.close();
  });

  test("short 20ms animation born inside a single 500ms jump emits start@100 and end@120", async () => {
    const h = harness(host);
    await h.open();
    ok(await h.act("setTimeout(() => mk('s', 'slide 20ms linear forwards'), 100); log.push(['armed'])", T(0)));
    ok(await h.act("log.push(['T500', at('s')])", T(500)));
    expect(await h.observe<unknown[]>()).toEqual([
      ["armed"],
      ["animationstart", "slide", 0, 100],
      ["animationend", "slide", 20, 120],
      ["T500", 100],
    ]);
    await h.close();
  });

  test("rAF page fires @keyframes events at exact 0/100/200ms with zero +1-frame lag", async () => {
    const h = harness(host);
    await h.open();
    ok(await h.act("raf(); mk('r', 'slide 100ms linear 2')", T(0)));
    for (const ms of [50, 100, 150, 200, 210]) ok(await h.act("void 0", T(ms)));
    expect(await h.observe<unknown[]>()).toEqual([
      ["animationstart", "slide", 0, 0],
      ["animationiteration", "slide", 100, 100],
      ["animationend", "slide", 200, 200],
    ]);
    await h.close();
  });
});

// -----------------------------------------------------------------------------------------------
// Track C: WAAPI full API + Promises
// -----------------------------------------------------------------------------------------------
describe("animations: Track C — WAAPI", () => {
  interface Snap {
    playState: string;
    currentTime: number | null;
    startTime: number | null;
    playbackRate: number;
    opacity: string;
    log: unknown[];
  }

  const PAGE = `<!doctype html><title>waapi</title><style>
#box { width: 100px; height: 100px; background: rgb(255, 0, 0); opacity: 1; }
</style><div id="box"></div><script>
window.T0 = Date.now();
window.log = [];
window.anims = {};
window.cur = "";
window.mk = function (name) {
  var el = document.getElementById("box");
  var a = el.animate([{ opacity: "0" }, { opacity: "0.5" }], { duration: 1000, fill: "both" });
  window.anims[name] = a;
  window.cur = name;
  return a;
};
window.snap = function (name) {
  var a = window.anims[name || window.cur];
  return {
    playState: a.playState,
    currentTime: a.currentTime,
    startTime: a.startTime,
    playbackRate: a.playbackRate,
    opacity: getComputedStyle(document.getElementById("box")).opacity,
    log: window.log.slice()
  };
};
(function tick() { requestAnimationFrame(tick); })();
</script>`;

  const host = browser<void, string, Snap>({
    html: PAGE,
    act: (page, code) => page.evaluate("(function(){" + code + "})()"),
    observe: (page) => page.evaluate("window.snap()") as Promise<Snap>,
  });

  test("playState running, deterministic startTime=0 across cold runs, ready@0 & finished@1000", async () => {
    const runs: Snap[][] = [];
    for (let i = 0; i < 2; i++) {
      await closeSharedBrowser();
      const h = harness(host);
      await h.open();
      ok(
        await h.act(
          'var a = window.mk("p1"); a.ready.then(function () { window.log.push(["ready", Date.now() - window.T0]); }); a.finished.then(function () { window.log.push(["finished", Date.now() - window.T0]); });',
        ),
      );
      const at0 = await h.observe<Snap>();
      await h.timers(T(100));
      const at100 = await h.observe<Snap>();
      await h.timers(T(1200));
      const at1200 = await h.observe<Snap>();
      runs.push([at0, at100, at1200]);
      await h.close();
    }
    expect(runs[1]).toEqual(runs[0]);
    expect(runs[0]![0]!.playState).toBe("running");
    expect(runs[0]![0]!.startTime).toBe(0);
    expect(runs[0]![1]!.playState).toBe("running");
    expect(runs[0]![1]!.currentTime).toBe(100);
    expect(runs[0]![2]!.playState).toBe("finished");
    expect(runs[0]![2]!.log).toEqual([
      ["ready", 0],
      ["finished", 1000],
    ]);
  }, 60_000);

  test("pause/play, currentTime seek, reverse, playbackRate/updatePlaybackRate, cancel, finish", async () => {
    const h = harness(host);
    await h.open();

    // pause + seek + play
    ok(await h.act('window.mk("a");'));
    await h.timers(T(200));
    ok(await h.act("window.anims.a.pause();"));
    await h.timers(T(400));
    let s = await h.observe<Snap>();
    expect(s.playState).toBe("paused");
    expect(s.currentTime).toBe(200);
    expect(s.startTime).toBeNull();

    ok(await h.act("window.anims.a.currentTime = 300;"));
    await h.timers(T(500));
    s = await h.observe<Snap>();
    expect(s.currentTime).toBe(300);
    expect(s.opacity).toBe("0.15");

    ok(await h.act("window.anims.a.play();"));
    await h.timers(T(600));
    s = await h.observe<Snap>();
    expect(s.playState).toBe("running");
    expect(s.currentTime).toBe(400);

    // reverse() counts down to 0 and finishes
    ok(await h.act("window.anims.a.reverse();"));
    s = await h.observe<Snap>();
    expect(s.playbackRate).toBe(-1);
    expect(s.playState).toBe("running");
    await h.timers(T(700));
    s = await h.observe<Snap>();
    expect(s.currentTime).toBe(300);
    await h.timers(T(1100));
    s = await h.observe<Snap>();
    expect(s.currentTime).toBe(0);
    expect(s.playState).toBe("finished");

    // playbackRate = 2 & updatePlaybackRate(0.5) preserve currentTime
    ok(await h.act('window.mk("r1"); window.mk("r2");'));
    await h.timers(T(1600));
    ok(await h.act("window.anims.r1.playbackRate = 2; window.anims.r2.updatePlaybackRate(0.5); window.cur = 'r1';"));
    const setR1 = await h.observe<Snap>();
    ok(await h.act("window.cur = 'r2';"));
    const setR2 = await h.observe<Snap>();
    expect(setR1.playbackRate).toBe(2);
    expect(setR1.currentTime).toBe(500);
    expect(setR2.playbackRate).toBe(0.5);
    expect(setR2.currentTime).toBe(500);
    await h.timers(T(1700));
    ok(await h.act("window.cur = 'r1';"));
    expect((await h.observe<Snap>()).currentTime).toBe(700);
    ok(await h.act("window.cur = 'r2';"));
    expect((await h.observe<Snap>()).currentTime).toBe(550);

    // finish() holds finished state across advances; cancel() returns to idle
    ok(await h.act("window.anims.r1.finish(); window.cur = 'r1';"));
    await h.timers(T(1900));
    s = await h.observe<Snap>();
    expect(s.playState).toBe("finished");
    expect(s.currentTime).toBe(1000);
    ok(await h.act("window.anims.r1.cancel(); window.anims.r2.cancel(); window.anims.a.cancel();"));
    await h.timers(T(2000));
    s = await h.observe<Snap>();
    expect(s.playState).toBe("idle");
    expect(s.currentTime).toBeNull();
    expect(s.opacity).toBe("1");
    await h.close();
  }, 60_000);
});

// -----------------------------------------------------------------------------------------------
// Track D: Scroll-driven timelines & document.startViewTransition()
// -----------------------------------------------------------------------------------------------
describe("animations: Track D — scroll/view timelines & startViewTransition", () => {
  const SCROLL_HTML = [
    '<!doctype html><html><head><meta charset="utf-8"><style>',
    "html, body { margin: 0; }",
    "#scroller { width: 200px; height: 100px; overflow-y: scroll; }",
    "#pad1 { height: 400px; }",
    "#box, #vbox { width: 50px; height: 40px; }",
    "#pad2 { height: 400px; }",
    "@keyframes fadescroll { from { opacity: 0.1; transform: translateX(0px); } to { opacity: 1; transform: translateX(100px); } }",
    "#box { animation: fadescroll auto linear both; animation-timeline: scroll(nearest block); }",
    "#vbox { animation: fadescroll auto linear both; animation-timeline: view(); }",
    "</style></head><body>",
    '<div id="scroller"><div id="pad1"></div><div id="box"></div><div id="vbox"></div><div id="pad2"></div></div>',
    "<script>",
    "window.measure = () => {",
    '  const sc = document.getElementById("scroller");',
    '  const b = document.getElementById("box");',
    '  const v = document.getElementById("vbox");',
    "  return { top: sc.scrollTop, box: Number(getComputedStyle(b).opacity), vbox: Number(getComputedStyle(v).opacity) };",
    "};",
    "</script></body></html>",
  ].join("\n");

  test("scroll() and view() update identically whether recording or not", async () => {
    type Row = { top: number; box: number; vbox: number };
    const run = async (recordDir?: string) => {
      const host = browser<void, string, Row>({
        html: SCROLL_HTML,
        act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
        observe: (page) => page.evaluate("window.measure()") as Promise<Row>,
      });
      const h = harness(host);
      await h.open(recordDir ? { recordDir } : {});
      const out: Row[] = [];
      for (const [i, top] of [0, 185, 370, 740].entries()) {
        const at = T(100 + i * 100);
        ok(await h.act(`document.getElementById('scroller').scrollTop = ${top};`, at));
        out.push(await h.observe<Row>());
      }
      await h.close();
      return out;
    };
    const recDir = "/tmp/opencode/tear-anim-scroll-rec";
    try {
      const unrec = await run();
      const rec = await run(recDir);
      expect(rec).toEqual(unrec);
      expect(unrec[0]!.box).toBeCloseTo(0.1, 2);
      expect(unrec[3]!.box).toBeCloseTo(0.95, 1);
      expect(unrec[0]!.vbox).toBeCloseTo(0.1, 2);
      expect(unrec[3]!.vbox).toBeCloseTo(1, 2);
    } finally {
      rmSync(recDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("document.startViewTransition() runs callback and resolves updateCallbackDone/ready/finished deterministically", async () => {
    const VT_HTML = [
      '<!doctype html><html><head><meta charset="utf-8"><style>',
      "html, body { margin: 0; }",
      "#target { width: 120px; height: 60px; background: #0a0; }",
      "::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation-duration: 300ms; }",
      '</style></head><body><div id="target">A</div><script>',
      'window.res = { cb: "no", ready: "pending", update: "pending", finished: "pending", second: "no" };',
      "</script></body></html>",
    ].join("\n");
    const host = browser<void, string, Record<string, string>>({
      html: VT_HTML,
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate("window.res") as Promise<Record<string, string>>,
    });
    const h = harness(host);
    await h.open();
    ok(
      await h.act(
        [
          `const t = document.startViewTransition(() => { res.cb = "ran@" + (Date.now() - ${EPOCH_MS}); document.getElementById("target").textContent = "B"; });`,
          `t.ready.then(() => { res.ready = "resolved@" + (Date.now() - ${EPOCH_MS}); });`,
          `t.updateCallbackDone.then(() => { res.update = "resolved@" + (Date.now() - ${EPOCH_MS}); });`,
          `t.finished.then(() => { res.finished = "resolved@" + (Date.now() - ${EPOCH_MS}); });`,
        ].join("\n"),
        T(0),
      ),
    );
    const s0 = await h.observe<Record<string, string>>();
    expect(s0.cb).toBe("ran@0");
    expect(s0.update).toBe("resolved@0");
    expect(s0.ready).toBe("resolved@0");
    await h.timers(T(400));
    const s400 = await h.observe<Record<string, string>>();
    expect(s400.finished).toBe("resolved@300");

    ok(
      await h.act(
        'const t2 = document.startViewTransition(() => { res.second = "ran"; }); t2.ready.then(() => { res.second = "ready"; });',
        T(400),
      ),
    );
    expect((await h.observe<Record<string, string>>()).second).toBe("ready");
    await h.close();
  }, 60_000);
});

// -----------------------------------------------------------------------------------------------
// Track E: SVG SMIL precision & mid-jump chaining
// -----------------------------------------------------------------------------------------------
describe("animations: Track E — SVG SMIL & mid-jump chaining", () => {
  test("SMIL beginElement() and begin=0s hit exact animVal and fire endEvent at exact virtual instants", async () => {
    const HTML = `<!doctype html><svg id="s" width="200" height="40">
      <rect id="r2" x="0" y="0" width="10" height="10">
        <animate id="a2" attributeName="x" from="0" to="40" begin="indefinite" dur="500ms" fill="freeze"/>
      </rect>
      <rect id="r3" x="0" y="20" width="10" height="10">
        <animate id="a3" attributeName="x" from="0" to="40" begin="0s" dur="500ms" fill="freeze"/>
      </rect>
    </svg><script>
    window.ev = [];
    for (const id of ["a2", "a3"]) {
      const el = document.getElementById(id);
      el.addEventListener("beginEvent", () => ev.push({ id, e: "begin", now: Date.now() - ${EPOCH_MS} }));
      el.addEventListener("endEvent", () => ev.push({ id, e: "end", now: Date.now() - ${EPOCH_MS} }));
    }
    window.read = () => ({ x2: document.getElementById("r2").x.animVal.value, x3: document.getElementById("r3").x.animVal.value, ev: ev.slice() });
    </script>`;
    const host = browser<void, string, { x2: number; x3: number; ev: unknown[] }>({
      html: HTML,
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate("window.read()") as Promise<{ x2: number; x3: number; ev: unknown[] }>,
    });
    const h = harness(host);
    await h.open();
    ok(await h.act('document.getElementById("a2").beginElement()', T(200)));
    await h.timers(T(450));
    const at450 = await h.observe<{ x2: number; x3: number; ev: unknown[] }>();
    expect(at450.x2).toBe(20);
    expect(at450.x3).toBe(36);
    await h.timers(T(700));
    const at700 = await h.observe<{ x2: number; x3: number; ev: unknown[] }>();
    expect(at700.x2).toBe(40);
    expect(at700.x3).toBe(40);
    await h.timers(T(1500));
    const later = await h.observe<{ x2: number; x3: number; ev: unknown[] }>();
    expect(later.ev).toEqual([
      { id: "a3", e: "begin", now: 0 },
      { id: "a2", e: "begin", now: 200 },
      { id: "a3", e: "end", now: 500 },
      { id: "a2", e: "end", now: 700 },
    ]);
    await h.close();
  });

  test("mid-jump chain (timer@200 -> 300ms animation -> animationend@500 -> timer@600) completes in one jump", async () => {
    const HTML = `<!doctype html><style>
      #c { width: 10px; height: 10px; }
      #c.go { animation: move 300ms linear forwards; }
      @keyframes move { from { transform: translateX(0px); } to { transform: translateX(30px); } }
      #d { width: 10px; height: 10px; animation: move 100ms linear forwards; }
    </style><div id="c"></div><div id="d"></div><script>
      window.log = [];
      const c = document.getElementById("c");
      c.addEventListener("animationstart", () => log.push("c:start@" + (Date.now() - ${EPOCH_MS})));
      c.addEventListener("animationend", () => {
        log.push("c:end@" + (Date.now() - ${EPOCH_MS}));
        setTimeout(() => log.push("done@" + (Date.now() - ${EPOCH_MS})), 100);
      });
      const d = document.getElementById("d");
      d.addEventListener("animationstart", () => log.push("d:start@" + (Date.now() - ${EPOCH_MS})));
      d.addEventListener("animationend", () => log.push("d:end@" + (Date.now() - ${EPOCH_MS})));
      window.arm = () => setTimeout(() => { log.push("timer@" + (Date.now() - ${EPOCH_MS})); c.classList.add("go"); }, 200);
    </script>`;
    const host = browser<void, string, string[]>({
      html: HTML,
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate("window.log") as Promise<string[]>,
    });
    const h = harness(host);
    await h.open();
    ok(await h.act("window.arm()", T(0)));
    await h.timers(T(1000));
    expect(await h.observe<string[]>()).toEqual([
      "d:start@0",
      "d:end@100",
      "timer@200",
      "c:start@200",
      "c:end@500",
      "done@600",
    ]);
    await h.close();
  });
});

// -----------------------------------------------------------------------------------------------
// Track F: 3x cold-launch PNG SHA-256 determinism
// -----------------------------------------------------------------------------------------------
describe("animations: Track F — 3x cold-launch PNG SHA-256 parity", () => {
  const HEAVY = [
    '<!doctype html><html><head><meta charset="utf-8"><style>',
    "body { margin: 0; background: #0b1220; }",
    "#kf { width: 60px; height: 24px; background: #10b981; animation: slide 1000ms linear forwards; }",
    "@keyframes slide { from { transform: translateX(0) rotate(0deg); opacity: .25; } to { transform: translateX(260px) rotate(90deg); opacity: 1; } }",
    "#tr { width: 60px; height: 24px; background: #3b82f6; transform: translateX(0); transition: transform 300ms ease-in-out, background-color 300ms linear; }",
    "#tr.go { transform: translateX(180px); background: #f472b6; }",
    "#wa { width: 60px; height: 24px; background: #f59e0b; }",
    "</style></head><body>",
    '<div id="kf"></div><div id="tr"></div><div id="wa"></div>',
    '<svg id="sv" width="220" height="60"><rect id="svr" x="0" y="10" width="20" height="20" fill="#22d3ee"><animate attributeName="width" from="20" to="160" dur="1s" fill="freeze" /></rect></svg>',
    '<canvas id="cv" width="200" height="60"></canvas>',
    "<script>",
    "window.__raf = { frames: 0, last: -1 };",
    "window.__wa = document.getElementById('wa').animate([{ transform: 'translateX(0px)' }, { transform: 'translateX(200px)' }], { duration: 1000, fill: 'forwards' });",
    "const cv = document.getElementById('cv'), cx = cv.getContext('2d');",
    "window.draw = (t) => { cx.fillStyle = '#0f172a'; cx.fillRect(0, 0, 200, 60); cx.fillStyle = '#38bdf8'; cx.beginPath(); cx.arc(10 + (t % 1000) * 0.16, 30, 16, 0, Math.PI * 2); cx.fill(); };",
    "function loop(t) { __raf.frames += 1; __raf.last = t; window.draw(t); if (__raf.frames < 60) requestAnimationFrame(loop); }",
    "requestAnimationFrame(loop);",
    "</script></body></html>",
  ].join("\n");

  test("mixed scene (CSS keyframes + transition + WAAPI + SMIL + rAF canvas) produces identical PNG SHA-256 across 3 cold launches", async () => {
    const host = browser<void, string, string[]>({
      html: HEAVY,
      viewport: { width: 480, height: 320 },
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate("document.getAnimations().map((a) => a.playState)") as Promise<string[]>,
    });

    async function coldRun() {
      await closeSharedBrowser();
      const h = harness(host);
      await h.open({ seed: 1337n });
      const png0 = sha256(await host.platform().capturePng());
      const st0 = await h.observe<string[]>();
      ok(await h.act("document.getElementById('tr').classList.add('go');", T(150)));
      const png150 = sha256(await host.platform().capturePng());
      ok(await h.act("void 0", T(400)));
      const png400 = sha256(await host.platform().capturePng());
      const st400 = await h.observe<string[]>();
      await h.close();
      await closeSharedBrowser();
      return { png0, png150, png400, st0, st400 };
    }

    const r1 = await coldRun();
    const r2 = await coldRun();
    const r3 = await coldRun();
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(r1.png0).not.toBe(r1.png400);
    expect(r1.st0).toEqual(["running", "running"]);
    expect(r1.st400).toEqual(["running", "running", "running", "running"]);
  }, 90_000);
});

// -----------------------------------------------------------------------------------------------
// Review regressions: rAF+setTimeout(0), >5-deep clamped timers, postTask abort, mid-jump style
// & animation-play-state sync, WAAPI reverse() boundary + idempotent play(), DocumentTimeline originTime
// -----------------------------------------------------------------------------------------------
describe("animations: review regression checks", () => {
  test("rAF scheduling both rAF and setTimeout(0), >5-deep clamped timers, and aborted postTask do not spin or skip rAFs", async () => {
    const html = [
      '<!doctype html><html><head><meta charset="utf-8"></head><body><script>',
      "window.__log = { rafs: 0, t0s: 0, deep: 0, postAbortedRan: false };",
      "function loop() {",
      "  __log.rafs += 1;",
      "  setTimeout(() => { __log.t0s += 1; }, 0);",
      "  if (__log.rafs < 10) requestAnimationFrame(loop);",
      "}",
      "requestAnimationFrame(loop);",
      "function nest(n) { __log.deep += 1; if (n < 8) setTimeout(() => nest(n + 1), 0); }",
      "setTimeout(() => nest(1), 0);",
      "if (window.scheduler && scheduler.postTask) {",
      "  const ac = new AbortController();",
      "  scheduler.postTask(() => { __log.postAbortedRan = true; }, { delay: 10, signal: ac.signal }).catch(() => {});",
      "  ac.abort();",
      "}",
      "</script></body></html>",
    ].join("\n");
    const host = browser<void, string, { rafs: number; t0s: number; deep: number; postAbortedRan: boolean }>({
      html,
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate("window.__log") as Promise<{ rafs: number; t0s: number; deep: number; postAbortedRan: boolean }>,
    });
    const h = harness(host);
    await h.open({ seed: 1n });
    await h.timers(T(200));
    const res = await h.observe<{ rafs: number; t0s: number; deep: number; postAbortedRan: boolean }>();
    await h.close();
    expect(res.rafs).toBe(10);
    expect(res.t0s).toBe(10);
    expect(res.deep).toBe(8);
    expect(res.postAbortedRan).toBe(false);
  }, 30_000);

  test("mid-jump setTimeout sees synced computed styles, reverses CSS transitions, and tracks animation-play-state toggles", async () => {
    const html = [
      '<!doctype html><html><head><meta charset="utf-8"><style>',
      "#tr { width: 20px; height: 20px; transform: translateX(0px); transition: transform 500ms linear; }",
      "#tr.go { transform: translateX(100px); }",
      "#kf { width: 20px; height: 20px; animation: slide 1000ms linear forwards; }",
      "@keyframes slide { from { transform: translateX(0px); } to { transform: translateX(200px); } }",
      '</style></head><body><div id="tr"></div><div id="kf"></div><script>',
      "window.__res = { midX: null, reversed: false, kfEndedAt: null };",
      "const tx = (el) => { const m = getComputedStyle(el).transform; const p = m.match(/matrix\\([^,]+,[^,]+,[^,]+,[^,]+,\\s*([^,]+),/); return p ? Number(p[1]) : 0; };",
      "const tr = document.getElementById('tr');",
      "const kf = document.getElementById('kf');",
      "kf.addEventListener('animationend', () => { __res.kfEndedAt = Math.round(performance.now()); });",
      "window.kick = () => {",
      "  tr.classList.add('go');",
      "  setTimeout(() => {",
      "    __res.midX = Math.round(tx(tr));",
      "    tr.classList.remove('go');",
      "  }, 150);",
      "  setTimeout(() => {",
      "    __res.reversed = Math.round(tx(tr)) < __res.midX;",
      "  }, 250);",
      "  setTimeout(() => { kf.style.animationPlayState = 'paused'; }, 200);",
      "  setTimeout(() => { kf.style.animationPlayState = 'running'; }, 400);",
      "};",
      "</script></body></html>",
    ].join("\n");
    const host = browser<void, string, { midX: number | null; reversed: boolean; kfEndedAt: number | null }>({
      html,
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate("window.__res") as Promise<{ midX: number | null; reversed: boolean; kfEndedAt: number | null }>,
    });
    const h = harness(host);
    await h.open({ seed: 1n });
    ok(await h.act("window.kick()", T(0)));
    await h.timers(T(1300));
    const res = await h.observe<{ midX: number | null; reversed: boolean; kfEndedAt: number | null }>();
    await h.close();
    expect(res.midX).toBe(30);
    expect(res.reversed).toBe(true);
    expect(res.kfEndedAt).toBe(1200);
  }, 30_000);

  test("WAAPI reverse() at T=0 auto-seeks to endTime, idempotent play() preserves mid-flight currentTime, and DocumentTimeline honors originTime", async () => {
    const html = [
      '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="a"></div><div id="b"></div><script>',
      "window.__wa = {};",
      "const a = document.getElementById('a').animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000, fill: 'both' });",
      "a.reverse();",
      "a.onfinish = () => { __wa.revFinishedAt = Math.round(performance.now()); };",
      "const b = document.getElementById('b').animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000, fill: 'both' });",
      "window.__a = a; window.__b = b;",
      "window.__dt = new DocumentTimeline({ originTime: 100 });",
      "</script></body></html>",
    ].join("\n");
    const host = browser<void, string, { aCT: number; bCT: number; revFinishedAt: number | null; dtCT: number }>({
      html,
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) =>
        page.evaluate(
          "({ aCT: Math.round(__a.currentTime), bCT: Math.round(__b.currentTime), revFinishedAt: __wa.revFinishedAt ?? null, dtCT: Math.round(__dt.currentTime) })",
        ) as Promise<{ aCT: number; bCT: number; revFinishedAt: number | null; dtCT: number }>,
    });
    const h = harness(host);
    await h.open({ seed: 1n });
    const s0 = await h.observe<{ aCT: number; bCT: number; revFinishedAt: number | null; dtCT: number }>();
    expect(s0.aCT).toBe(1000);
    expect(s0.dtCT).toBe(-100);
    ok(await h.act("__b.play();", T(250)));
    const s250 = await h.observe<{ aCT: number; bCT: number; revFinishedAt: number | null; dtCT: number }>();
    expect(s250.aCT).toBe(750);
    expect(s250.bCT).toBe(250);
    expect(s250.dtCT).toBe(150);
    await h.timers(T(1000));
    const s1000 = await h.observe<{ aCT: number; bCT: number; revFinishedAt: number | null; dtCT: number }>();
    await h.close();
    expect(s1000.aCT).toBe(0);
    expect(s1000.revFinishedAt).toBe(1000);
    expect(s1000.bCT).toBe(1000);
  }, 30_000);

  test("rAF-started CSS transition fires transitionrun/transitionstart at @16 with time-splitting invariance", async () => {
    const html = [
      '<!doctype html><html><head><meta charset="utf-8"><style>',
      "#box { width: 20px; height: 20px; opacity: 0; transition: opacity 200ms linear; }",
      "#box.open { opacity: 1; }",
      '</style></head><body><div id="box"></div><script>',
      "window.__log = [];",
      "const box = document.getElementById('box');",
      `for (const ev of ['transitionrun', 'transitionstart', 'transitionend']) box.addEventListener(ev, () => __log.push(ev + '@' + (Date.now() - ${EPOCH_MS})));`,
      "window.arm = () => requestAnimationFrame(() => box.classList.add('open'));",
      "window.snap = () => ({ log: __log.slice(), opacity: Number(getComputedStyle(box).opacity) });",
      "</script></body></html>",
    ].join("\n");
    type Snap = { log: string[]; opacity: number };
    const run = async (split: boolean) => {
      const host = browser<void, string, Snap>({
        html,
        act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
        observe: (page) => page.evaluate("window.snap()") as Promise<Snap>,
      });
      const h = harness(host);
      await h.open({ seed: 1n });
      ok(await h.act("window.arm()", T(0)));
      if (split) await h.timers(T(16));
      await h.timers(T(100));
      const at100 = await h.observe<Snap>();
      await h.timers(T(300));
      const at300 = await h.observe<Snap>();
      await h.close();
      return { at100, at300 };
    };
    const single = await run(false);
    const split = await run(true);
    expect(single.at100.log).toEqual(["transitionrun@16", "transitionstart@16"]);
    expect(single.at100).toEqual(split.at100);
    expect(single.at300.log).toEqual(["transitionrun@16", "transitionstart@16", "transitionend@216"]);
    expect(single.at300).toEqual(split.at300);
  }, 30_000);

  test("mid-jump setTimeout(() => document.startViewTransition(...), 100) runs callback at @100 during timers(T(500))", async () => {
    const html = [
      '<!doctype html><html><head><meta charset="utf-8"><style>',
      "html, body { margin: 0; }",
      "#vt { width: 80px; height: 40px; background: #0a0; }",
      "::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation-duration: 300ms; }",
      '</style></head><body><div id="vt">A</div><script>',
      'window.__vt = { cb: "no", update: "pending", ready: "pending", finished: "pending" };',
      "window.arm = () => setTimeout(() => {",
      `  const t = document.startViewTransition(() => { __vt.cb = "ran@" + (Date.now() - ${EPOCH_MS}); document.getElementById("vt").textContent = "B"; });`,
      `  t.updateCallbackDone.then(() => { __vt.update = "resolved@" + (Date.now() - ${EPOCH_MS}); });`,
      `  t.ready.then(() => { __vt.ready = "resolved@" + (Date.now() - ${EPOCH_MS}); });`,
      `  t.finished.then(() => { __vt.finished = "resolved@" + (Date.now() - ${EPOCH_MS}); });`,
      "}, 100);",
      "</script></body></html>",
    ].join("\n");
    const host = browser<void, string, Record<string, string>>({
      html,
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate("window.__vt") as Promise<Record<string, string>>,
    });
    const h = harness(host);
    await h.open({ seed: 1n });
    ok(await h.act("window.arm()", T(0)));
    await h.timers(T(500));
    const res = await h.observe<Record<string, string>>();
    await h.close();
    expect(res.cb).toBe("ran@100");
    expect(res.update).toBe("resolved@100");
    expect(res.ready).toBe("resolved@100");
    expect(res.finished).toBe("resolved@400");
  }, 30_000);
});
