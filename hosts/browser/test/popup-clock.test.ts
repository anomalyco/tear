/**
 * A same-origin popup shares its opener's virtual clock, so the host advances one session at a
 * time. The tests watch the clock commands the host sends over CDP.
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
    "child.html": `<!doctype html><script>window.log = opener.log; ${SAY}</script>`,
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
  act: (page, code) => page.evaluate((c) => (0, eval)(c) as unknown, code),
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
});

const OPEN = `new Promise((resolve) => {
  window.popup = open("/child.html");
  popup.addEventListener("load", () => resolve(), { once: true });
})`;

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

test("every window shows the new time before a popup advances", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(OPEN));
    ok(await h.act("setTimeout(() => {}, 10); 0"));
    clock.shown = [];
    await h.timers(EPOCH + 10n * MS);
    expect(clock.shown).toEqual([[0, 0], [10, 10]]);
  } finally {
    clock.shown = null;
    await h.close();
  }
}, 60_000);

test("a step that never ends fails the turn and names the popup", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(OPEN));
    clock.dropFrom = clock.last; // The popup's session: it steps after the page's.
    await expect(h.timers(EPOCH + 10n * MS)).rejects.toThrow("the clock of the popup http://web.tear.localhost/child.html didn't advance by 10 ms");
  } finally {
    clock.dropFrom = null;
    await h.close();
  }
}, 60_000);
