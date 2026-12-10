/**
 * Network edge cases: WebSocket frame order with Blob sends and close, close-code validation, local
 * data: and blob: URLs, EventSource closed mid-chunk, XMLHttpRequest timeouts and reuse, throwing
 * on* handlers, and mixed-case response headers.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { MS, harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const host = (failOnPageError = true) =>
  browser<void, string, string[]>({
    html: "<!doctype html><script>window.log = []; window.S = 'http://server.tear.test';</script>",
    act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
    failOnPageError,
  });

const WS = "window.ws = new WebSocket('ws://server.tear.test/ws'); ws.onclose = (e) => log.push('close ' + e.code);";

describe("WebSocket", () => {
  test("a Blob send keeps its place: frames go out in call order", async () => {
    const h = harness(host());
    await h.open();
    await h.act(WS);
    await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: null });
    const r = await h.act("ws.send(new Blob(['first'])); ws.send('second'); ws.send(new Uint8Array([1, 2]));");
    expect(r.out.map((m) => ("body" in m ? m.body : null))).toEqual([{ bytes: Buffer.from("first").toString("base64") }, { text: "second" }, { bytes: "AQI=" }]);
    await h.close();
  });

  test("close() after a Blob send sends the frame first, then the close", async () => {
    const h = harness(host());
    await h.open();
    await h.act(WS);
    await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: null });
    const r = await h.act("ws.send(new Blob(['goodbye'])); ws.close(1000, 'done');");
    expect(r.out.map((m) => m.kind)).toEqual(["ws-message", "ws-close"]);
    expect(r.out[1]).toMatchObject({ code: 1000, reason: "done" });
    await h.close();
  });

  test("close() refuses invalid codes and long reasons in the page, as browsers do", async () => {
    const h = harness(host());
    await h.open();
    await h.act(WS);
    await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: null });
    const r = await h.act(`for (const [c, why] of [[NaN, ''], [-1, ''], [1.5, ''], [1001, ''], [70000, ''], [1000, 'x'.repeat(124)]]) {
      try { ws.close(c, why); log.push('closed ' + c); } catch (e) { log.push(e.name); }
    }`);
    expect(r.ok).toBe(true);
    expect(r.out).toEqual([]);
    expect(await h.observe<string[]>()).toEqual(["InvalidAccessError", "InvalidAccessError", "InvalidAccessError", "InvalidAccessError", "InvalidAccessError", "SyntaxError"]);
    const ok = await h.act("ws.close(4001, 'bye');");
    expect(ok.out).toEqual([expect.objectContaining({ kind: "ws-close", code: 4001, reason: "bye" })]);
    await h.close();
  });
});

describe("local URLs", () => {
  test("fetch and XMLHttpRequest read data: and blob: URLs in memory", async () => {
    const h = harness(host());
    await h.open();
    const r = await h.act(`(async () => {
      log.push('data ' + await (await fetch('data:text/plain,hello')).text());
      log.push('blob ' + await (await fetch(URL.createObjectURL(new Blob(['bytes'])))).text());
      const x = new XMLHttpRequest(); x.open('GET', 'data:text/plain,xhr'); x.onload = () => log.push('xhr ' + x.responseText); x.send();
    })();`);
    expect(r.ok ? "ok" : r.error.message).toBe("ok");
    expect(r.out).toEqual([]);
    expect(await h.observe<string[]>()).toEqual(["data hello", "blob bytes", "xhr xhr"]);
    await h.close();
  });
});

describe("EventSource and XMLHttpRequest edge cases", () => {
  test("close() in onmessage stops the rest of the chunk's events", async () => {
    const h = harness(host());
    await h.open();
    await h.act("const es = new EventSource(S + '/e'); es.onmessage = (e) => { log.push(e.data); es.close(); };");
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "Content-Type": "text/event-stream" }, stream: true });
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "data: 1\n\ndata: 2\n\n" } });
    expect(await h.observe<string[]>()).toEqual(["1"]);
    await h.close();
  });

  test("mixed-case response headers are read case-insensitively", async () => {
    const h = harness(host());
    await h.open();
    await h.act("const es = new EventSource(S + '/e'); es.onopen = () => log.push('open'); const x = new XMLHttpRequest(); x.open('GET', S + '/x'); x.onload = () => log.push(x.getResponseHeader('content-type')); x.send();");
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "Content-Type": "text/event-stream" }, stream: true });
    await h.deliver({ conn: "web/1", kind: "response", status: 200, headers: { "Content-Type": "text/plain" }, body: { text: "" } });
    expect(await h.observe<string[]>()).toEqual(["open", "text/plain"]);
    await h.close();
  });

  test("xhr.timeout runs on tear's clock: ontimeout fires and the request is reset", async () => {
    const h = harness(host());
    await h.open();
    const r = await h.act("const x = new XMLHttpRequest(); x.open('GET', S + '/x'); x.timeout = 500; x.ontimeout = () => log.push('timeout ' + x.readyState); x.onloadend = () => log.push('loadend'); x.send();");
    expect(r.nextTimerNs).toBe(h.now + 500n * MS);
    await Bun.sleep(600);
    expect(await h.observe<string[]>()).toEqual([]);
    const t = await h.timers(h.now + 500n * MS);
    expect(t.out).toEqual([expect.objectContaining({ conn: "web/0", kind: "reset" })]);
    expect(await h.observe<string[]>()).toEqual(["timeout 4", "loadend"]);
    await h.close();
  });

  test("open() on a used XMLHttpRequest resets it and drops the old request", async () => {
    const h = harness(host());
    await h.open();
    await h.act("window.x = new XMLHttpRequest(); x.open('GET', S + '/a'); x.onload = () => log.push('load ' + x.responseURL + ' ' + x.responseText); x.send();");
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, body: { text: "A" } });
    const r = await h.act("x.open('GET', S + '/b'); log.push('reset ' + x.status + ' [' + x.responseText + '] ' + x.readyState); x.send();");
    expect(r.out).toEqual([expect.objectContaining({ conn: "web/1", url: "http://server.tear.test/b" })]);
    await h.deliver({ conn: "web/1", kind: "response", status: 200, headers: {}, body: { text: "B" } });
    expect(await h.observe<string[]>()).toEqual(["load http://server.tear.test/a A", "reset 0 [] 1", "load http://server.tear.test/b B"]);
    await h.close();
  });

  test("a throwing on* handler doesn't stop addEventListener listeners or loadend", async () => {
    const h = harness(host(false));
    await h.open();
    await h.act("const x = new XMLHttpRequest(); x.open('GET', S + '/x'); x.onload = () => { throw new Error('boom'); }; x.addEventListener('load', () => log.push('listener')); x.onloadend = () => log.push('loadend'); x.send();");
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, body: { text: "" } });
    expect(await h.observe<string[]>()).toEqual(["listener", "loadend"]);
    await h.close();
  });

  test("a throwing on* handler is reported as the page's error", async () => {
    const h = harness(host());
    await h.open();
    await h.act("const x = new XMLHttpRequest(); x.open('GET', S + '/x'); x.onload = () => { throw new Error('boom'); }; x.send();");
    const r = await h.deliverRaw({ conn: "web/0", kind: "response", status: 200, headers: {}, body: { text: "" } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("boom");
    await h.close();
  });
});
