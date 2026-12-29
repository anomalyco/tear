/**
 * A same-origin popup shares its opener's virtual clock, so the host advances one session at a
 * time, and skips a popup that has already moved with another window. The tests watch the clock
 * commands the host sends over CDP.
 */
import { afterAll, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness, ok } from "./helpers.ts";

type Params = { readonly policy: string; readonly budget?: number };
type Session = { once(event: string, fn: () => void): void; send(method: string, params?: Params): Promise<unknown> };

const clock = {
  stepping: new Set<Session>(),
  overlaps: 0,
  /** Steps told to go on after another window paused their clock. */
  resumes: 0,
  last: null as Session | null,
  dropFrom: null as Session | null,
  /** What each window shows when a step starts, once a test sets it. */
  shown: null as number[][] | null,
};
let restore = () => {};
let trialPage: Page | null = null;

afterAll(async () => {
  restore();
  await closeSharedBrowser();
});

const SAY = `window.say = (label) => log.push(label + "@" + (Date.now() - ${Number(EPOCH / MS)}));`;

const host = browser<void, string, string[]>({
  files: {
    "index.html": `<!doctype html><script>window.log = []; ${SAY}</script>`,
    "child.html": `<!doctype html><script>window.log = opener?.log; ${SAY}</script>`,
    "late.html": `<!doctype html><script>window.log = opener.log; ${SAY} onload = () => say("load"); setTimeout(() => say("timer"), 0);</script>`,
    "reload.html": `<!doctype html><script>window.log = opener.log; ${SAY} say("doc"); onload = () => say("load");
      if (!sessionStorage.reloaded) { sessionStorage.reloaded = 1; setTimeout(() => location.reload(), 7); }</script>`,
    "own.html": `<!doctype html><script>localStorage.opened = Date.now() - ${Number(EPOCH / MS)};</script>`,
  },
  start: async (page) => {
    trialPage = page;
    if (clock.last !== null) return;
    const cdp = await page.context().newCDPSession(page);
    const proto = Object.getPrototypeOf(cdp) as Session;
    const send = proto.send;
    restore = () => { proto.send = send; };
    proto.send = async function (this: Session, method, params) {
      if (method !== "Emulation.setVirtualTimePolicy") return send.call(this, method, params);
      if (params?.policy === "advance" && params.budget === undefined) clock.resumes += 1;
      if (clock.stepping.size > 0) clock.overlaps += 1;
      if (params?.budget === undefined) return send.call(this, method, params);
      clock.last = this;
      if (params.budget < 1) return send.call(this, method, params); // A pulse may never expire.
      if (this === clock.dropFrom) return;
      clock.stepping.add(this);
      const done = () => void clock.stepping.delete(this);
      if (clock.shown !== null) {
        const windows = trialPage!.context().pages();
        clock.shown.push(await Promise.all(windows.map((w) => w.evaluate((t) => Date.now() - t, Number(EPOCH / MS)))));
      }
      this.once("Emulation.virtualTimeBudgetExpired", done);
      this.once("close", done);
      return send.call(this, method, params);
    };
    await cdp.detach();
  },
  act: async (page, code) => {
    const popup = code === OPEN_NOOPENER ? page.context().waitForEvent("page") : null;
    await page.evaluate((c) => (0, eval)(c) as unknown, code);
    await (await popup)?.waitForLoadState();
  },
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
});

const OPEN = `new Promise((resolve) => {
  window.popup = open("/child.html");
  popup.addEventListener("load", () => resolve(), { once: true });
})`;

const OPEN_NOOPENER = `void open("/child.html", "_blank", "noopener")`;

test("a page and its popups advance one at a time, and every timer fires on time", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(OPEN));
    clock.overlaps = 0;
    ok(await h.act(`
      popup.eval('setTimeout(() => open("/child.html"), 15); for (const t of [10, 30, 50]) setTimeout(() => say("popup"), t);');
      setTimeout(() => open("/child.html"), 25);
      for (const t of [20, 40, 60]) setTimeout(() => say("page"), t);
    `));
    for (let t = 10n; t <= 60n; t += 10n) await h.timers(EPOCH + t * MS);
    expect(await h.observe<string[]>()).toEqual(["popup@10", "page@20", "popup@30", "page@40", "popup@50", "page@60"]);
    expect(clock.overlaps).toBe(0);
  } finally {
    await h.close();
  }
}, 60_000);

for (const [name, open, shown] of [
  ["a popup that shares the page's clock isn't stepped again", OPEN, [[0, 0]]],
  ["a popup with its own clock steps after every window shows the new time", OPEN_NOOPENER, [[0, 0], [10, 10]]],
] as const) {
  test(name, async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(open));
      ok(await h.act("setTimeout(() => {}, 10); 0"));
      clock.shown = [];
      await h.timers(EPOCH + 10n * MS);
      expect(clock.shown).toEqual(shown.map((times) => [...times]));
    } finally {
      clock.shown = null;
      await h.close();
    }
  }, 60_000);
}

test("a popup that navigates itself loads at the time it left", async () => {
  for (let run = 0; run < 15; run++) {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(OPEN));
      ok(await h.act(`popup.eval('setTimeout(() => { location = "/late.html"; }, 7)'); 0`));
      await h.timers(EPOCH + 20n * MS);
      expect(await h.observe<string[]>()).toEqual(["load@7", "timer@7"]);
    } finally {
      await h.close();
    }
  }
}, 60_000);

for (const [name, timer, log] of [
  ["another stop follows", `setTimeout(() => say("page"), 9);`, ["doc@0", "load@0", "doc@7", "load@7", "page@9"]],
  ["no stop follows", "", ["doc@0", "load@0", "doc@7", "load@7"]],
] as const) {
  test(`a popup that reloads itself starts at the time it left when ${name}`, async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(OPEN.replace("/child.html", "/reload.html")));
      ok(await h.act(`${timer} 0`));
      await h.timers(EPOCH + 10n * MS);
      await h.timers(EPOCH + 20n * MS);
      expect(await h.observe<string[]>()).toEqual([...log]);
    } finally {
      await h.close();
    }
  }, 60_000);
}

test("a popup that only changes its URL doesn't resume the clock", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(OPEN));
    ok(await h.act(`for (let i = 1; i <= 40; i++) setTimeout(() => {
      popup.history.replaceState(null, "", "?" + i);
      for (let n = 0; n < 3e6; n++) Math.sqrt(n); // Keeps the step running for a while.
    }, i * 2); 0`));
    clock.resumes = 0;
    await h.timers(EPOCH + 80n * MS);
    expect(clock.resumes).toBe(0);
  } finally {
    await h.close();
  }
}, 60_000);

// Chromium can create the popup before the host hears of it, so a few can still start at the old time.
test("noopener popups opened during a step rarely start at the old time", async () => {
  let old = 0;
  for (let run = 0; run < 15; run++) {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(OPEN));
      ok(await h.act(`setTimeout(() => open("/own.html", "_blank", "noopener"), 10); 0`));
      await h.timers(EPOCH + 20n * MS);
      ok(await h.act(`log.push(localStorage.opened ?? "not yet")`));
      if ((await h.observe<string[]>())[0] === "0") old += 1;
    } finally {
      await h.close();
    }
  }
  expect(old).toBeLessThan(6);
}, 60_000);

test("a step that never ends fails the turn and names the popup", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(OPEN_NOOPENER));
    await h.timers(EPOCH + 5n * MS);
    clock.dropFrom = clock.last; // The popup's session: it steps after the page's.
    const error = await h.timers(EPOCH + 10n * MS).then(() => null, String);
    expect(error).toContain("the clock of the popup http://web.tear.localhost/child.html didn't advance by 5 ms");
  } finally {
    clock.dropFrom = null;
    await h.close();
  }
}, 60_000);
