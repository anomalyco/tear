/**
 * Navigations and reloads: each document of a trial draws its own seeded randomness (the same
 * for the same seed, never the previous document's), and a document that goes away resets the
 * connections it left open, every report it sent taken first.
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const DRAW = "<script>window.log = []; window.S = 'http://server.tear.test'; window.draw = { path: location.pathname, uuid: crypto.randomUUID(), r: Math.random() };</script>";

interface Draw {
  path: string;
  uuid: string;
  r: number;
}

/** Runs `code` in the page and waits for the navigation it starts to load. */
async function navigating(page: Page, code: string): Promise<void> {
  await Promise.all([page.waitForEvent("load"), page.evaluate((c) => void (0, eval)(c), code)]);
}

const host = browser<void, string, { draw: Draw; log: unknown[] }>({
  files: {
    "index.html": `<!doctype html>${DRAW}`,
    "p2.html": `<!doctype html>${DRAW}`,
    "redirect.html": `<!doctype html>${DRAW}<script>location.replace('/p2.html');</script>`,
  },
  act: async (page, code) => {
    if (code === "reload") await navigating(page, "location.reload()");
    else if (code.startsWith("until:")) {
      const [, url, js] = /^until:(\S+) ([\s\S]*)$/.exec(code)!;
      await Promise.all([page.waitForURL((u) => u.href === url || u.pathname === url, { waitUntil: "load" }), page.evaluate((c) => void (0, eval)(c), js!)]);
    }
    else if (code === "nav") await navigating(page, "location.href = '/p2.html'");
    else if (code.startsWith("nav:")) await navigating(page, code.slice(4));
    else await page.evaluate((c) => void (0, eval)(c), code);
  },
  observe: (page) =>
    page.evaluate(() => ({ draw: (globalThis as unknown as { draw?: Draw }).draw ?? null, log: (globalThis as unknown as { log?: unknown[] }).log ?? null })) as Promise<{ draw: Draw; log: unknown[] }>,
});

async function draws(seed: bigint): Promise<Draw[]> {
  const h = harness(host);
  await h.open({ seed });
  const out: Draw[] = [(await h.observe()).draw];
  ok(await h.act("reload"));
  out.push((await h.observe()).draw);
  ok(await h.act("nav"));
  out.push((await h.observe()).draw);
  ok(await h.act("reload"));
  out.push((await h.observe()).draw);
  await h.close();
  return out;
}

describe("randomness across documents", () => {
  test("a reload or a navigation draws new values, the same ones for the same seed", async () => {
    const a = await draws(7n);
    expect(a.map((d) => d.path)).toEqual(["/", "/", "/p2.html", "/p2.html"]);
    expect(new Set(a.map((d) => d.uuid)).size).toBe(4);
    expect(new Set(a.map((d) => d.r)).size).toBe(4);
    const b = await draws(7n);
    expect(b).toEqual(a);
    const c = await draws(8n);
    for (let i = 0; i < 4; i++) expect(c[i]!.uuid).not.toBe(a[i]!.uuid);
  });
});

const OPEN = "window.ws = new WebSocket('ws://server.tear.test/ws'); window.es = new EventSource(S + '/e'); fetch(S + '/slow').catch(() => {});";

describe("connections across documents", () => {
  test("a reload resets the WebSocket, EventSource and fetch the old document left open", async () => {
    const h = harness(host);
    await h.open();
    const opened = ok(await h.act(OPEN));
    expect(opened.out.map((m) => [m.conn, m.kind])).toEqual([
      ["web/0", "ws-open"],
      ["web/1", "request"],
      ["web/2", "request"],
    ]);
    await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: null });
    await h.deliver({ conn: "web/1", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
    const r = ok(await h.act("reload"));
    expect(r.out).toEqual([
      expect.objectContaining({ conn: "web/0", to: "server", kind: "reset", reason: "navigated" }),
      expect.objectContaining({ conn: "web/1", to: "server", kind: "reset", reason: "navigated" }),
      expect.objectContaining({ conn: "web/2", to: "server", kind: "reset", reason: "navigated" }),
    ]);
    // What the server sent before it saw the resets reaches nobody, and fails nothing.
    const late = ok(await h.deliver({ conn: "web/1", kind: "chunk", body: { text: "data: stale\n\n" } }));
    expect(late.out).toEqual([]);
    ok(await h.deliver({ conn: "web/0", kind: "ws-message", body: { text: "stale" } }));
    // The new document opens its own connections.
    const next = ok(await h.act("fetch(S + '/again').then((r) => r.text()).then((t) => log.push(t));"));
    expect(next.out).toEqual([expect.objectContaining({ conn: "web/3", kind: "request", url: "http://server.tear.test/again" })]);
    await h.deliver({ conn: "web/3", kind: "response", status: 200, headers: {}, body: { text: "fresh" } });
    expect((await h.observe()).log).toEqual(["fresh"]);
    await h.close();
  });

  test("the hand-over to the next document leaves the app's sessionStorage as it was", async () => {
    const h = harness(host);
    await h.open();
    ok(await h.act("sessionStorage.setItem('app', 'kept'); window.ws = new WebSocket('ws://server.tear.test/ws');"));
    ok(await h.act("reload"));
    ok(await h.act("log.push(sessionStorage.length, sessionStorage.key(0), sessionStorage.getItem('app'));"));
    expect((await h.observe()).log).toEqual([1, "app", "kept"]);
    await h.close();
  });

  test("closed and answered connections aren't reset again", async () => {
    const h = harness(host);
    await h.open();
    ok(await h.act("window.ws = new WebSocket('ws://server.tear.test/ws'); fetch(S + '/done');"));
    await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: null });
    await h.deliver({ conn: "web/1", kind: "response", status: 200, headers: {}, body: { text: "ok" } });
    ok(await h.act("ws.close(1000, 'bye');"));
    await h.deliver({ conn: "web/0", kind: "ws-close", code: 1000, reason: "bye" });
    const r = ok(await h.act("reload"));
    expect(r.out).toEqual([]);
    await h.close();
  });

  test("a request sent just before navigating is taken, then reset, and the next step doesn't fail", async () => {
    for (let i = 0; i < 3; i++) {
      const h = harness(host);
      await h.open();
      const r = ok(await h.act("nav:fetch(S + '/logout', { method: 'POST', body: 'x' }); location.href = '/p2.html';"));
      expect(r.out).toEqual([
        expect.objectContaining({ conn: "web/0", kind: "request", url: "http://server.tear.test/logout" }),
        expect.objectContaining({ conn: "web/0", kind: "reset", reason: "navigated" }),
      ]);
      expect((await h.observe()).draw.path).toBe("/p2.html");
      const t = ok(await h.timers(h.now));
      expect(t.out).toEqual([]);
      await h.close();
    }
  });

  const RESETS = (conns: string[]) => conns.map((conn) => expect.objectContaining({ conn, to: "server", kind: "reset", reason: "navigated" }));

  async function opened(h: ReturnType<typeof harness>): Promise<void> {
    ok(await h.act(OPEN));
    await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: null });
    await h.deliver({ conn: "web/1", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
  }

  test("an app's pagehide sees no tear keys in sessionStorage, and clearing it doesn't keep connections open", async () => {
    const h = harness(host);
    await h.open();
    await opened(h);
    ok(await h.act("addEventListener('pagehide', () => { localStorage.setItem('keys', JSON.stringify(Object.keys(sessionStorage))); sessionStorage.clear(); });"));
    const r = ok(await h.act("reload"));
    expect(r.out).toEqual(RESETS(["web/0", "web/1", "web/2"]));
    ok(await h.act("log.push(localStorage.getItem('keys'), sessionStorage.length);"));
    expect((await h.observe()).log).toEqual(["[]", 0]);
    await h.close();
  });

  async function chained(seed: bigint): Promise<{ out: readonly unknown[]; draws: Draw[] }> {
    const h = harness(host);
    await h.open({ seed });
    const draws = [(await h.observe()).draw];
    await opened(h);
    const r = ok(await h.act("until:/p2.html location.href = '/redirect.html';"));
    draws.push((await h.observe()).draw);
    ok(await h.act("reload"));
    draws.push((await h.observe()).draw);
    await h.close();
    return { out: r.out, draws };
  }

  test("a chained navigation (index -> redirect -> p2) resets the first document's connections, and numbers documents the same way each run", async () => {
    const a = await chained(7n);
    expect(a.out).toEqual(RESETS(["web/0", "web/1", "web/2"]));
    expect(a.draws.map((d) => d.path)).toEqual(["/", "/p2.html", "/p2.html"]);
    expect(new Set(a.draws.map((d) => d.uuid)).size).toBe(3);
    const b = await chained(7n);
    expect(b.draws).toEqual(a.draws);
  });

  test("navigating to about:blank resets the connections the app's document left open", async () => {
    const h = harness(host);
    await h.open();
    await opened(h);
    const r = await h.act("until:about:blank location.href = 'about:blank';");
    expect(r.ok ? "ok" : r.error.message).toBe("ok");
    expect(r.out).toEqual(RESETS(["web/0", "web/1", "web/2"]));
    await h.close();
  });

  test("a request sent from beforeunload neither stalls the step nor skips the resets", async () => {
    for (let i = 0; i < 3; i++) {
      const h = harness(host);
      await h.open();
      await opened(h);
      ok(await h.act("addEventListener('beforeunload', () => { fetch(S + '/bye', { method: 'POST', body: 'b' }).catch(() => {}); });"));
      const started = Date.now();
      const r = ok(await h.act("reload"));
      expect(Date.now() - started).toBeLessThan(3000);
      const conns = r.out.filter((m) => m.kind === "reset").map((m) => m.conn);
      const bye = r.out.find((m) => m.kind === "request");
      // The request reaches the switch only if Chromium let it out before the page went away; then it's reset too.
      expect(conns).toEqual(bye === undefined ? ["web/0", "web/1", "web/2"] : ["web/0", "web/1", "web/2", "web/3"]);
      ok(await h.timers(h.now));
      await h.close();
    }
  });
});
