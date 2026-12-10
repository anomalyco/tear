/**
 * Network fidelity: EventSource commits an event's id only when the event is dispatched, and
 * responses from the switch parse formData(), report bodyUsed once their stream is read, and let
 * go of the request's AbortSignal however they end.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const APP = `window.log = [];
window.S = "http://server.tear.test";
// Counts the abort listeners on a signal.
window.track = (signal) => {
  let n = 0;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (t, f, o) => { if (t === "abort") n++; add(t, f, o); };
  signal.removeEventListener = (t, f, o) => { if (t === "abort") n--; remove(t, f, o); };
  return () => n;
};`;

const host = browser<void, string, unknown[]>({
  files: { "index.html": '<!doctype html><script src="/app.js"></script>', "app.js": APP },
  act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: unknown[] }).log),
});

describe("EventSource ids", () => {
  test("an event cut off before its blank line doesn't move Last-Event-ID", async () => {
    const h = harness(host);
    await h.open();
    await h.act("const es = new EventSource(S + '/events'); es.onmessage = (e) => log.push(e.data + ' id=' + e.lastEventId);");
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "id: 1\ndata: one\n\nid: 99\ndata: ninety-nine\n" } });
    expect(await h.observe<string[]>()).toEqual(["one id=1"]);
    const cut = await h.deliver({ conn: "web/0", kind: "reset", reason: "cut" });
    expect(cut.nextTimerNs).toBe(h.now + 3000n * MS);
    const again = await h.timers(h.now + 3000n * MS);
    expect(again.out).toEqual([expect.objectContaining({ conn: "web/1", kind: "request", headers: expect.objectContaining({ "last-event-id": "1" }) })]);
    // An event with an id and no data still commits its id when its blank line arrives.
    await h.deliver({ conn: "web/1", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
    await h.deliver({ conn: "web/1", kind: "chunk", body: { text: "id: 5\n\n" } });
    await h.deliver({ conn: "web/1", kind: "end" });
    const third = await h.timers(h.now + 3000n * MS);
    expect(third.out).toEqual([expect.objectContaining({ conn: "web/2", kind: "request", headers: expect.objectContaining({ "last-event-id": "5" }) })]);
    expect(await h.observe<string[]>()).toEqual(["one id=1"]);
    await h.close();
  });
});

describe("responses from the switch", () => {
  test("formData() parses urlencoded and multipart bodies", async () => {
    const h = harness(host);
    await h.open();
    const show = "(fd) => log.push([...fd.entries()].map(([k, v]) => k + '=' + v).join('&'))";
    await h.act(`fetch(S + '/a').then(async (r) => { (${show})(await r.formData()); log.push('used ' + r.bodyUsed); }).catch((e) => log.push('failed ' + e.name));`);
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "application/x-www-form-urlencoded" }, body: { text: "a=1&b=two+words" } });
    await h.act(`fetch(S + '/b').then((r) => r.formData()).then(${show}).catch((e) => log.push('failed ' + e.name));`);
    await h.deliver({
      conn: "web/1",
      kind: "response",
      status: 200,
      headers: { "content-type": "multipart/form-data; boundary=XyZ" },
      body: { text: '--XyZ\r\nContent-Disposition: form-data; name="f"\r\n\r\nv\r\n--XyZ--\r\n' },
    });
    expect(await h.observe<string[]>()).toEqual(["a=1&b=two words", "used true", "f=v"]);
    await h.close();
  });

  test("bodyUsed turns true once the body stream is read or iterated, as a native Response's does", async () => {
    const h = harness(host);
    await h.open();
    await h.act(`fetch(S + '/s').then(async (res) => {
      const real = new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } }));
      const rr = real.body.getReader();
      const rd = res.body.getReader();
      log.push('locked ' + res.bodyUsed + ' ' + real.bodyUsed);
      await rr.read();
      const first = rd.read();
      log.push('reading ' + res.bodyUsed + ' ' + real.bodyUsed);
      log.push('chunk ' + (await first).value.length);
    });`);
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, stream: true });
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "x" } });
    await h.act(`fetch(S + '/t').then(async (res) => {
      for await (const _ of res.body) {}
      log.push('iterated ' + res.bodyUsed);
      await res.text().catch((e) => log.push('text ' + e.name));
    });`);
    await h.deliver({ conn: "web/1", kind: "response", status: 200, headers: {}, body: { text: "y" } });
    expect(await h.observe<string[]>()).toEqual(["locked false false", "reading true true", "chunk 1", "iterated true", "text TypeError"]);
    await h.close();
  });

  test("tee() disturbs the body as a native one does, and reading a clone doesn't", async () => {
    const h = harness(host);
    await h.open();
    await h.act(`fetch(S + '/s').then(async (res) => {
      const [a] = res.body.tee();
      log.push('tee ' + res.bodyUsed);
      await a.getReader().read();
      log.push('branch read ' + res.bodyUsed);
    });`);
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, stream: true });
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "x" } });
    await h.act(`fetch(S + '/c').then(async (res) => {
      const c = res.clone();
      log.push('clone ' + (await c.text()) + ' ' + res.bodyUsed);
      log.push('original ' + (await res.text()) + ' ' + res.bodyUsed);
    });`);
    await h.deliver({ conn: "web/1", kind: "response", status: 200, headers: {}, body: { text: "y" } });
    expect(await h.observe<string[]>()).toEqual(["tee false", "branch read true", "clone y false", "original y true"]);
    await h.close();
  });

  test("a read through a released reader, or a cancel of a locked body, doesn't disturb it", async () => {
    const h = harness(host);
    await h.open();
    await h.act(`fetch(S + '/s').then(async (res) => {
      const rd = res.body.getReader();
      rd.releaseLock();
      await rd.read().catch((e) => log.push('released ' + e.name));
      res.body.getReader();
      await res.body.cancel().catch((e) => log.push('locked ' + e.name));
      log.push('used ' + res.bodyUsed);
    });`);
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, stream: true });
    expect(await h.observe<string[]>()).toEqual(["released TypeError", "locked TypeError", "used false"]);
    await h.close();
  });

  test("fetch lets go of its AbortSignal when reading the request body fails and when the response body is cancelled", async () => {
    const h = harness(host);
    await h.open();
    await h.act(`const ac = new AbortController(); const n = track(ac.signal);
      fetch(S + '/up', { method: 'POST', body: new ReadableStream({ pull(c) { c.error(new TypeError('boom')); } }), duplex: 'half', signal: ac.signal })
        .catch((e) => log.push('rejected ' + e.name + ' listeners ' + n()));`);
    await h.act(`const ac2 = new AbortController(); window.n2 = track(ac2.signal);
      fetch(S + '/s', { signal: ac2.signal }).then((res) => { window.res = res; log.push('head listeners ' + n2()); });`);
    const head = await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, stream: true });
    expect(head.out).toEqual([]);
    const cancelled = ok(await h.act("res.body.cancel().then(() => log.push('cancelled listeners ' + n2() + ' used ' + res.bodyUsed));"));
    expect(cancelled.out).toEqual([expect.objectContaining({ conn: "web/0", kind: "reset", reason: "cancelled" })]);
    expect(await h.observe<string[]>()).toEqual(["rejected TypeError listeners 0", "head listeners 1", "cancelled listeners 0 used true"]);
    await h.close();
  });
});
