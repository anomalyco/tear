/**
 * Comprehensive deterministic Web Worker & SharedWorker tests:
 * - Classic Worker (self.onmessage, addEventListener, self.name, importScripts, close, terminate)
 * - ES Module Worker ({ type: "module" }: static & dynamic import, top-level await, import.meta.url)
 * - Worker-relative fetch / new Request / XHR / Tear-routed API fetch + egress blocking
 * - Blob URL workers (including immediate URL.revokeObjectURL right after construction) & data: URLs
 * - Nested module workers + recursive terminate() cleanup
 * - Direct worker <-> worker MessagePort transfer & ArrayBuffer neutering
 * - SharedWorker (classic & { type: "module" }, shared state across multiple ports)
 * - Spec errors (invalid type enum, importScripts in module worker, cross-origin escape, 404,
 *   self.close() during top-level eval without hanging)
 * - Multi-trial determinism (3 cold runs identical for same seed; different seed differs)
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const evalHost = (files: Record<string, string>) =>
  browser<void, string, unknown>({
    files,
    act: (page, code) => page.evaluate((c) => (0, eval)(c) as unknown, code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { __obs?: unknown }).__obs ?? null),
  });

describe("Web Workers (classic + ES module + SharedWorker) determinism", () => {
  test("ES module worker supports static/dynamic import, top-level await, import.meta.url, self.name, and early postMessage queueing", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "workers/math.mjs": "export const double = (n) => n * 2;",
      "workers/dyn.mjs": "export const tag = 'dynamic-ok';",
      "workers/data.json": JSON.stringify({ factor: 3 }),
      "workers/main.mjs": [
        'import { double } from "./math.mjs";',
        'const cfg = await fetch("./data.json").then((r) => r.json());',
        'const reqCfg = await fetch(new Request("./data.json")).then((r) => r.json());',
        'const dyn = await import("./dyn.mjs");',
        'postMessage({ kind: "boot", name: self.name, metaUrl: import.meta.url, now: Date.now(), uuid: crypto.randomUUID(), tag: dyn.tag, factor: cfg.factor, reqFactor: reqCfg.factor });',
        'self.onmessage = (e) => {',
        '  const val = double(e.data.n) * cfg.factor;',
        '  setTimeout(() => { postMessage({ kind: "reply", id: e.data.id, val, now: Date.now(), r: Math.random() }); }, e.data.delay);',
        '};',
      ].join("\n"),
    });

    const runs: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const h = harness(host);
      await h.open({ seed: 42n });
      ok(
        await h.act([
          "(() => {",
          "  window.__obs = [];",
          "  const w = new Worker(new URL('/workers/main.mjs', location.href), { type: 'module', name: 'calc-mod' });",
          "  w.onmessage = (e) => window.__obs.push(e.data);",
          "  w.postMessage({ id: 'slow', n: 5, delay: 40 });",
          "  w.postMessage({ id: 'fast', n: 7, delay: 10 });",
          "  window.__w = w;",
          "  return 'ok';",
          "})()",
        ].join("\n")),
      );
      await h.timers(EPOCH + 100n * MS);
      runs.push(await h.observe());
      await h.close();
    }

    expect(runs[0]).toEqual(runs[1]);
    expect(runs[1]).toEqual(runs[2]);

    const obs = runs[0] as Array<Record<string, unknown>>;
    expect(obs).toHaveLength(3);
    expect(obs[0]).toMatchObject({
      kind: "boot",
      name: "calc-mod",
      metaUrl: "http://web.tear.localhost/workers/main.mjs",
      now: Number(EPOCH / MS),
      tag: "dynamic-ok",
      factor: 3,
      reqFactor: 3,
    });
    expect(obs[1]).toMatchObject({ kind: "reply", id: "fast", val: 42, now: Number((EPOCH + 10n * MS) / MS) });
    expect(obs[2]).toMatchObject({ kind: "reply", id: "slow", val: 30, now: Number((EPOCH + 40n * MS) / MS) });

    const h2 = harness(host);
    await h2.open({ seed: 99n });
    ok(
      await h2.act("(() => { window.__obs = []; const w = new Worker('/workers/main.mjs', { type: 'module', name: 'calc-mod' }); w.onmessage = (e) => window.__obs.push(e.data); return 'ok'; })()"),
    );
    const diffObs = (await h2.observe()) as Array<Record<string, unknown>>;
    await h2.close();
    expect(diffObs[0]?.uuid).not.toBe(obs[0]?.uuid);
  });

  test("classic worker importScripts works synchronously; module worker importScripts throws TypeError; external importScripts reports escape", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "lib/a.js": "var A_VAL = 10; function addA(x) { return x + A_VAL; }",
      "lib/b.js": "var B_VAL = addA(5);",
      "classic.js": "importScripts('./lib/a.js', '/lib/b.js'); self.onmessage = (e) => postMessage({ name: self.name, sum: B_VAL + e.data });",
      "mod-bad-importscripts.mjs": "let errName = null; try { importScripts('/lib/a.js'); } catch (e) { errName = e.name; } postMessage({ errName });",
      "classic-escape.js": "let errName = null; try { importScripts('https://evil.example/pwn.js'); } catch (e) { errName = e.name; } postMessage({ errName });",
    });

    const h = harness(host);
    await h.open({ seed: 7n });
    ok(
      await h.act([
        "(() => {",
        "  window.__obs = {};",
        "  const c = new Worker('/classic.js', { name: 'cls-1' });",
        "  c.onmessage = (e) => { window.__obs.classic = e.data; };",
        "  c.postMessage(7);",
        "  const m = new Worker('/mod-bad-importscripts.mjs', { type: 'module' });",
        "  m.onmessage = (e) => { window.__obs.mod = e.data; };",
        "  return 'ok';",
        "})()",
      ].join("\n")),
    );
    const obs = (await h.observe()) as { classic: { name: string; sum: number }; mod: { errName: string } };
    expect(obs.classic).toEqual({ name: "cls-1", sum: 22 });
    expect(obs.mod).toEqual({ errName: "TypeError" });
    await h.close();

    const hEsc = harness(host);
    await hEsc.open({ seed: 7n });
    const res = await hEsc.act("(() => { const w = new Worker('/classic-escape.js'); w.onmessage = (e) => { window.__obs = e.data; }; return 'ok'; })()");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.kind).toBe("unhooked-traffic");
      expect(res.error.message).toContain("evil.example");
    }
    await hEsc.close();
  });

  test("Blob URL module & classic workers survive immediate URL.revokeObjectURL, and data: URL workers work", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "shared-helper.mjs": "export const greeting = 'hello-from-static';",
    });

    const h = harness(host);
    await h.open({ seed: 11n });
    ok(
      await h.act([
        "(() => {",
        "  window.__obs = {};",
        "  const modSrc = \"import { greeting } from 'http://web.tear.localhost/shared-helper.mjs'; postMessage({ kind: 'blob-mod', greeting, uuid: crypto.randomUUID() });\";",
        "  const modUrl = URL.createObjectURL(new Blob([modSrc], { type: 'text/javascript' }));",
        "  const mw = new Worker(modUrl, { type: 'module' });",
        "  URL.revokeObjectURL(modUrl);",
        "  mw.onmessage = (e) => { window.__obs.blobMod = e.data; };",
        "  const clsUrl = URL.createObjectURL(new Blob([\"postMessage({ kind: 'blob-cls', now: Date.now() });\"], { type: 'text/javascript' }));",
        "  const cw = new Worker(clsUrl);",
        "  URL.revokeObjectURL(clsUrl);",
        "  cw.onmessage = (e) => { window.__obs.blobCls = e.data; };",
        "  const dw = new Worker('data:text/javascript,' + encodeURIComponent('postMessage({ kind: \"data\", ok: true });'));",
        "  dw.onmessage = (e) => { window.__obs.data = e.data; };",
        "  return 'ok';",
        "})()",
      ].join("\n")),
    );
    const obs = (await h.observe()) as Record<string, Record<string, unknown>>;
    expect(obs.blobMod?.kind).toBe("blob-mod");
    expect(obs.blobMod?.greeting).toBe("hello-from-static");
    expect(typeof obs.blobMod?.uuid).toBe("string");
    expect(obs.blobCls).toEqual({ kind: "blob-cls", now: Number(EPOCH / MS) });
    expect(obs.data).toEqual({ kind: "data", ok: true });
    await h.close();
  });

  test("nested module workers resolve relative paths, relay messages, and clean up recursively on parent.terminate()", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "workers/child.mjs": [
        "let ticks = 0;",
        "self.onmessage = (e) => { postMessage({ from: 'child', meta: import.meta.url, got: e.data, uuid: crypto.randomUUID() }); };",
        "setInterval(() => { ticks += 1; postMessage({ from: 'child-tick', ticks }); }, 25);",
      ].join("\n"),
      "workers/parent.mjs": [
        "const child = new Worker('./child.mjs', { type: 'module' });",
        "child.onmessage = (e) => postMessage(e.data);",
        "self.onmessage = (e) => child.postMessage(e.data);",
      ].join("\n"),
    });

    const h = harness(host);
    await h.open({ seed: 13n });
    ok(
      await h.act([
        "(() => {",
        "  window.__obs = [];",
        "  const p = new Worker('/workers/parent.mjs', { type: 'module' });",
        "  p.onmessage = (e) => window.__obs.push(e.data);",
        "  p.postMessage('ping');",
        "  window.__p = p;",
        "  return 'ok';",
        "})()",
      ].join("\n")),
    );
    await h.timers(EPOCH + 30n * MS);
    const beforeTerm = (await h.observe()) as Array<Record<string, unknown>>;
    expect(beforeTerm[0]).toMatchObject({
      from: "child",
      meta: "http://web.tear.localhost/workers/child.mjs",
      got: "ping",
    });
    expect(beforeTerm.some((x) => x.from === "child-tick")).toBe(true);

    const countBefore = beforeTerm.length;
    const iframeCount = ok(
      await h.act("(() => { window.__p.terminate(); return document.querySelectorAll('iframe[data-tear-worker]').length; })()"),
    );
    expect(iframeCount.result).toBe(0);

    await h.timers(EPOCH + 200n * MS);
    const afterTerm = (await h.observe()) as Array<Record<string, unknown>>;
    expect(afterTerm.length).toBe(countBefore);
    await h.close();
  });

  test("direct worker <-> worker MessagePort transfer & ArrayBuffer transfer work deterministically", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "workers/sender.mjs": [
        "self.onmessage = (e) => {",
        "  const port = e.ports[0];",
        "  const buf = new Uint8Array([10, 20, 30, 40]).buffer;",
        "  port.postMessage({ bytes: buf }, [buf]);",
        "  postMessage({ senderByteLenAfterTransfer: buf.byteLength });",
        "};",
      ].join("\n"),
      "workers/receiver.mjs": [
        "self.onmessage = (e) => {",
        "  const port = e.ports[0];",
        "  port.onmessage = (ev) => { postMessage({ received: Array.from(new Uint8Array(ev.data.bytes)) }); };",
        "  port.start();",
        "};",
      ].join("\n"),
    });

    const h = harness(host);
    await h.open({ seed: 19n });
    ok(
      await h.act([
        "(() => {",
        "  window.__obs = {};",
        "  const a = new Worker('/workers/sender.mjs', { type: 'module' });",
        "  const b = new Worker('/workers/receiver.mjs', { type: 'module' });",
        "  a.onmessage = (e) => { window.__obs.a = e.data; };",
        "  b.onmessage = (e) => { window.__obs.b = e.data; };",
        "  const ch = new MessageChannel();",
        "  b.postMessage('init', [ch.port2]);",
        "  a.postMessage('go', [ch.port1]);",
        "  return 'ok';",
        "})()",
      ].join("\n")),
    );
    const obs = (await h.observe()) as { a: { senderByteLenAfterTransfer: number }; b: { received: number[] } };
    expect(obs.a).toEqual({ senderByteLenAfterTransfer: 0 });
    expect(obs.b).toEqual({ received: [10, 20, 30, 40] });
    await h.close();
  });

  test("SharedWorker with { type: 'module' } shares state across multiple clients and honors name & top-level await", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "workers/inc.mjs": "export const step = (n) => n + 1;",
      "workers/shared.mjs": [
        "import { step } from './inc.mjs';",
        "await Promise.resolve();",
        "let count = 0;",
        "self.onconnect = (ev) => {",
        "  const port = ev.ports[0];",
        "  port.onmessage = (m) => { count = step(count); port.postMessage({ name: self.name, count, msg: m.data, uuid: crypto.randomUUID() }); };",
        "  port.start();",
        "};",
      ].join("\n"),
    });

    const runs: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const h = harness(host);
      await h.open({ seed: 23n });
      ok(
        await h.act([
          "(() => {",
          "  window.__obs = [];",
          "  const s1 = new SharedWorker('/workers/shared.mjs', { type: 'module', name: 'hub' });",
          "  const s2 = new SharedWorker('/workers/shared.mjs', { type: 'module', name: 'hub' });",
          "  s1.port.onmessage = (e) => window.__obs.push({ client: 1, ...e.data });",
          "  s2.port.onmessage = (e) => window.__obs.push({ client: 2, ...e.data });",
          "  s1.port.start();",
          "  s2.port.start();",
          "  s1.port.postMessage('first');",
          "  s2.port.postMessage('second');",
          "  return 'ok';",
          "})()",
        ].join("\n")),
      );
      runs.push(await h.observe());
      await h.close();
    }

    expect(runs[0]).toEqual(runs[1]);
    const obs = runs[0] as Array<Record<string, unknown>>;
    expect(obs).toHaveLength(2);
    expect(obs[0]).toMatchObject({ client: 1, name: "hub", count: 1, msg: "first" });
    expect(obs[1]).toMatchObject({ client: 2, name: "hub", count: 2, msg: "second" });
  });

  test("error handling, invalid type enum, cross-origin blocking, and top-level self.close() without hang", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "workers/self-close.mjs": "postMessage('closing'); self.close();",
      "workers/bad-import.mjs": "import { x } from './does-not-exist.mjs'; postMessage(x);",
    });

    const h = harness(host);
    await h.open({ seed: 29n });
    const res = ok(
      await h.act([
        "(() => {",
        "  window.__obs = { events: [] };",
        "  let invalidTypeErr = null;",
        "  try { new Worker('/workers/self-close.mjs', { type: 'bogus' }); } catch (e) { invalidTypeErr = e.name; }",
        "  window.__obs.invalidTypeErr = invalidTypeErr;",
        "  const sc = new Worker('/workers/self-close.mjs', { type: 'module' });",
        "  sc.onmessage = (e) => window.__obs.events.push('sc:' + e.data);",
        "  const missing = new Worker('/workers/bad-import.mjs', { type: 'module' });",
        "  missing.onerror = (e) => { e.preventDefault(); window.__obs.events.push('missing-err'); };",
        "  return 'ok';",
        "})()",
      ].join("\n")),
    );
    expect(res.result).toBe("ok");
    const obs = (await h.observe()) as { invalidTypeErr: string; events: string[] };
    expect(obs.invalidTypeErr).toBe("TypeError");
    expect(obs.events).toContain("sc:closing");
    expect(obs.events).toContain("missing-err");
    await h.close();

    const hCross = harness(host);
    await hCross.open({ seed: 29n });
    const rCross = await hCross.act("(() => { const w = new Worker('https://evil.example/w.js', { type: 'module' }); w.onerror = (e) => e.preventDefault(); return 'ok'; })()");
    expect(rCross.ok).toBe(false);
    if (!rCross.ok) {
      expect(rCross.error.kind).toBe("unhooked-traffic");
      expect(rCross.error.message).toContain("evil.example");
    }
    await hCross.close();
  });
  test("cross-realm worker fetch(Request/FormData/Blob/ArrayBuffer) and WebSocket.send(Blob) preserve bodies with deterministic FormData boundaries", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "workers/net.mjs": [
        "const r1 = fetch(new Request('http://server.tear.test/req', { method: 'POST', body: 'req-payload' }));",
        "const fd = new FormData(); fd.append('k', 'v');",
        "const r2 = fetch('http://server.tear.test/fd', { method: 'POST', body: fd });",
        "const r3 = fetch('http://server.tear.test/blob', { method: 'POST', body: new Blob(['blob-hi']) });",
        "const r4 = fetch('http://server.tear.test/ab', { method: 'POST', body: new Uint8Array([65, 66, 67]).buffer });",
        "const ws = new WebSocket('ws://server.tear.test/ws');",
        "ws.onopen = () => ws.send(new Blob(['ws-bin']));",
        "Promise.all([r1, r2, r3, r4]).catch(() => {});",
      ].join("\n"),
    });

    const sentSnapshots: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const h = harness(host);
      await h.open({ seed: 31n });
      ok(await h.act("new Worker('/workers/net.mjs', { type: 'module' }); 'ok'"));
      const wsOpen = h.sent.find((m) => m.kind === "ws-open");
      expect(wsOpen).toBeDefined();
      await h.deliver({ conn: wsOpen!.conn, kind: "ws-accept" });
      sentSnapshots.push(structuredClone(h.sent));
      await h.close();
    }

    // Byte-identical across 2 cold runs (including seeded FormData multipart boundary!)
    expect(sentSnapshots[0]).toEqual(sentSnapshots[1]);
    const msgs = sentSnapshots[0] as Array<Record<string, unknown>>;
    const reqMsg = msgs.find((m) => m.kind === "request" && String(m.url).endsWith("/req")) as { body?: { bytes?: string; text?: string } };
    expect(reqMsg?.body?.bytes ? Buffer.from(reqMsg.body.bytes, "base64").toString("utf8") : reqMsg?.body?.text).toBe("req-payload");
    const fdMsg = msgs.find((m) => m.kind === "request" && String(m.url).endsWith("/fd")) as { headers?: Record<string, string>; body?: { bytes?: string } };
    expect(fdMsg?.headers?.["content-type"]).toContain("multipart/form-data; boundary=----WebKitFormBoundary");
    const fdText = Buffer.from(fdMsg!.body!.bytes!, "base64").toString("utf8");
    expect(fdText).toContain("name=\"k\"");
    expect(fdText).toContain("v");
    const blobMsg = msgs.find((m) => m.kind === "request" && String(m.url).endsWith("/blob")) as { body?: { bytes?: string } };
    expect(Buffer.from(blobMsg!.body!.bytes!, "base64").toString("utf8")).toBe("blob-hi");
    const abMsg = msgs.find((m) => m.kind === "request" && String(m.url).endsWith("/ab")) as { body?: { bytes?: string } };
    expect(Buffer.from(abMsg!.body!.bytes!, "base64").toString("utf8")).toBe("ABC");
    const wsMsg = msgs.find((m) => m.kind === "ws-message") as { body?: { bytes?: string } };
    expect(Buffer.from(wsMsg!.body!.bytes!, "base64").toString("utf8")).toBe("ws-bin");
  });

  test("module worker top-level await on peer fetch or setTimeout does not stall turn or block sibling worker", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "workers/tla-fetch.mjs": [
        "const cfg = await fetch('http://server.tear.test/cfg').then((r) => r.json());",
        "postMessage({ kind: 'tla-fetch', val: cfg.val });",
      ].join("\n"),
      "workers/tla-timer.mjs": [
        "await new Promise((r) => setTimeout(r, 50));",
        "postMessage({ kind: 'tla-timer', now: Date.now() });",
      ].join("\n"),
      "workers/fast.mjs": "postMessage({ kind: 'fast-sibling' });",
    });

    const h = harness(host);
    await h.open({ seed: 37n });
    const t0 = Date.now();
    ok(
      await h.act([
        "(() => {",
        "  window.__obs = [];",
        "  const w1 = new Worker('/workers/tla-fetch.mjs', { type: 'module' });",
        "  const w2 = new Worker('/workers/tla-timer.mjs', { type: 'module' });",
        "  const w3 = new Worker('/workers/fast.mjs', { type: 'module' });",
        "  for (const w of [w1, w2, w3]) w.onmessage = (e) => window.__obs.push(e.data);",
        "  return 'ok';",
        "})()",
      ].join("\n")),
    );
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(3000); // must NOT hit 10s deadline!
    const obsBefore = (await h.observe()) as Array<Record<string, unknown>>;
    expect(obsBefore).toEqual([{ kind: "fast-sibling" }]);

    const cfgReq = h.sent.find((m) => m.kind === "request" && String(m.url).endsWith("/cfg"));
    expect(cfgReq).toBeDefined();
    await h.deliver({ conn: cfgReq!.conn, kind: "response", status: 200, headers: { "content-type": "application/json" }, body: { text: JSON.stringify({ val: 99 }) } });
    await h.timers(EPOCH + 50n * MS);
    const obsAfter = (await h.observe()) as Array<Record<string, unknown>>;
    expect(obsAfter).toContainEqual({ kind: "tla-fetch", val: 99 });
    expect(obsAfter).toContainEqual({ kind: "tla-timer", now: Number((EPOCH + 50n * MS) / MS) });
    await h.close();
  });

  test("in-worker AudioContext refusal + self.close() and nested cross-origin Worker report deterministically on spawning act", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "workers/audio-escape.mjs": "try { new AudioContext(); } catch {} self.close();",
      "workers/nested-escape.mjs": "const c = new Worker('https://evil.example/sub.js', { type: 'module' }); c.onerror = (e) => e.preventDefault();",
    });

    for (let i = 0; i < 2; i++) {
      const h1 = harness(host);
      await h1.open({ seed: 41n });
      const r1 = await h1.act("new Worker('/workers/audio-escape.mjs', { type: 'module' }); 'ok'");
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.error.kind).toBe("unhooked-time");
      await h1.close();

      const h2 = harness(host);
      await h2.open({ seed: 41n });
      const r2 = await h2.act("new Worker('/workers/nested-escape.mjs', { type: 'module' }); 'ok'");
      expect(r2.ok).toBe(false);
      if (!r2.ok) {
        expect(r2.error.kind).toBe("unhooked-traffic");
        expect(r2.error.message).toContain("evil.example");
      }
      await h2.close();
    }
  });

  test("distinct nested parent workers derive distinct child seeds; subframe removal cleans up workers; popup workers stay deterministic", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body></body>",
      "workers/leaf.mjs": "postMessage({ uuid: crypto.randomUUID(), r: Math.random(), now: Date.now() });",
      "workers/parent-a.mjs": "const c = new Worker('./leaf.mjs', { type: 'module' }); c.onmessage = (e) => postMessage({ parent: 'a', ...e.data });",
      "workers/parent-b.mjs": "const c = new Worker('./leaf.mjs', { type: 'module' }); c.onmessage = (e) => postMessage({ parent: 'b', ...e.data });",
      "subframe.html": "<!doctype html><body><script>const w = new Worker('/workers/tick.mjs', { type: 'module' }); w.onmessage = (e) => window.top.__subTicks.push(e.data);</script></body>",
      "workers/tick.mjs": "let n = 0; setInterval(() => { n += 1; postMessage(n); }, 20);",
      "popup.html": "<!doctype html><body><script>const w = new Worker('/workers/leaf.mjs', { type: 'module' }); w.onmessage = (e) => { window.opener.__popObs = { ...e.data, isDet: true }; };</script></body>",
    });

    const runs: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const h = harness(host);
      await h.open({ seed: 53n });
      ok(
        await h.act([
          "(() => {",
          "  window.__obs = { leaves: [], subTicksAfterRemove: 0, pop: null };",
          "  window.__subTicks = [];",
          "  const a = new Worker('/workers/parent-a.mjs', { type: 'module' });",
          "  const b = new Worker('/workers/parent-b.mjs', { type: 'module' });",
          "  a.onmessage = (e) => window.__obs.leaves.push(e.data);",
          "  b.onmessage = (e) => window.__obs.leaves.push(e.data);",
          "  const f = document.createElement('iframe'); f.src = '/subframe.html'; document.body.appendChild(f); window.__sub = f;",
          "  window.open('/popup.html', '_blank');",
          "  return 'ok';",
          "})()",
        ].join("\n")),
      );
      await h.timers(EPOCH + 25n * MS);
      const ticksBefore = ok(await h.act("(() => { const n = window.__subTicks.length; window.__sub.remove(); return n; })()")).result as number;
      expect(ticksBefore).toBeGreaterThanOrEqual(1);
      await h.timers(EPOCH + 150n * MS);
      const snap = ok(await h.act("({ leaves: window.__obs.leaves, ticksAfter: window.__subTicks.length, pop: window.__popObs })")).result;
      runs.push({ ticksBefore, snap });
      await h.close();
    }

    expect(runs[0]).toEqual(runs[1]);
    const r0 = runs[0] as { ticksBefore: number; snap: { leaves: Array<{ parent: string; uuid: string; r: number }>; ticksAfter: number; pop: { uuid: string; now: number } } };
    expect(r0.snap.leaves).toHaveLength(2);
    expect(r0.snap.leaves[0]!.uuid).not.toBe(r0.snap.leaves[1]!.uuid);
    expect(r0.snap.leaves[0]!.r).not.toBe(r0.snap.leaves[1]!.r);
    expect(r0.snap.ticksAfter).toBe(r0.ticksBefore);
    expect(typeof r0.snap.pop?.uuid).toBe("string");
  });

  test("subframe coexisting with TLA-parked module worker (peer fetch + timer) settles cleanly without 20-round failure", async () => {
    const host = evalHost({
      "index.html": "<!doctype html><body><iframe src='/child.html'></iframe></body>",
      "child.html": "<!doctype html><body>child-frame</body>",
      "workers/tla-peer.mjs": [
        "const res = await fetch('http://server.tear.test/data').then((r) => r.json());",
        "await new Promise((r) => setTimeout(r, 30));",
        "postMessage({ done: true, v: res.v, now: Date.now() });",
      ].join("\n"),
    });

    const h = harness(host);
    await h.open({ seed: 61n });
    ok(
      await h.act([
        "(() => {",
        "  window.__obs = [];",
        "  const w = new Worker('/workers/tla-peer.mjs', { type: 'module' });",
        "  w.onmessage = (e) => window.__obs.push(e.data);",
        "  return 'ok';",
        "})()",
      ].join("\n")),
    );
    expect(await h.observe<unknown[]>()).toEqual([]);
    const req = h.sent.find((m) => m.kind === "request" && String(m.url).endsWith("/data"));
    expect(req).toBeDefined();
    await h.deliver({ conn: req!.conn, kind: "response", status: 200, headers: { "content-type": "application/json" }, body: { text: JSON.stringify({ v: 7 }) } });
    await h.timers(EPOCH + 30n * MS);
    expect(await h.observe<unknown[]>()).toEqual([{ done: true, v: 7, now: Number((EPOCH + 30n * MS) / MS) }]);
    await h.close();
  });
});

describe("R5-11: dedicated Web Worker fetch() PerformanceResourceTiming", () => {
  const host = browser<void, string, unknown>({
    files: {
      "page.js": "window.PAGE = 1;",
      "h.mjs": "export const helper = (n) => n + 1;",
      "wdata.json": JSON.stringify({ n: 41 }),
      "wreq.json": JSON.stringify({ n: 9 }),
      "w.mjs": [
        'import { helper } from "./h.mjs";',
        'const r1 = await fetch("/wdata.json").then((x) => x.json());',
        'const r2 = await fetch(new Request("/wreq.json")).then((x) => x.json());',
        'const mine = performance.getEntriesByType("resource").map((e) => [new URL(e.name).pathname, e.initiatorType, e.startTime, e.duration]);',
        'postMessage({ v: helper(r1.n) + r2.n, mine });',
      ].join("\n"),
      "w-classic.js": [
        '(async () => {',
        '  const r = await fetch("/wdata.json").then((x) => x.json());',
        '  const mine = performance.getEntriesByType("resource").map((e) => [new URL(e.name).pathname, e.initiatorType, e.startTime, e.duration]);',
        '  postMessage({ n: r.n, mine });',
        '})();',
      ].join("\n"),
      "index.html": [
        '<!doctype html><html><body><script src="/page.js"></script><script>',
        'window.R = { mod: null, classic: null };',
        'window.start = () => {',
        '  const wm = new Worker("/w.mjs", { type: "module" });',
        '  wm.onmessage = (e) => { window.R.mod = e.data; };',
        '  const wc = new Worker("/w-classic.js");',
        '  wc.onmessage = (e) => { window.R.classic = e.data; };',
        '  return "started";',
        '};',
        '</script></body></html>',
      ].join("\n"),
    },
    act: (page, code) => page.evaluate((c) => (0, eval)(c) as unknown, code),
    observe: (page) =>
      page.evaluate(() => ({
        mod: (globalThis as unknown as { R: { mod: unknown; classic: unknown } }).R.mod,
        classic: (globalThis as unknown as { R: { mod: unknown; classic: unknown } }).R.classic,
        pageRes: performance
          .getEntriesByType("resource")
          .map((e) => [new URL(e.name).pathname, (e as unknown as { initiatorType?: string }).initiatorType, e.startTime, e.duration]),
      })),
  });

  test("worker fetch() records PerformanceResourceTiming on worker timeline, not parent document", async () => {
    const runs: unknown[] = [];
    for (let trial = 0; trial < 2; trial++) {
      const h = harness(host);
      await h.open({ seed: 3n });
      ok(await h.act("window.start()"));
      await h.timers(EPOCH + 100n * MS);
      runs.push(await h.observe());
      await h.close();
    }
    expect(runs[0]).toEqual(runs[1]);
    expect(runs[0]).toEqual({
      mod: {
        v: 51,
        mine: [
          ["/h.mjs", "script", 0, 0],
          ["/w.mjs", "script", 0, 0],
          ["/wdata.json", "fetch", 0, 0],
          ["/wreq.json", "fetch", 0, 0],
        ],
      },
      classic: {
        n: 41,
        mine: [["/wdata.json", "fetch", 0, 0]],
      },
      pageRes: [
        ["/page.js", "script", 0, 0],
        ["/w-classic.js", "fetch", 0, 0],
      ],
    });
  });
});

describe("Atomics.wait in workers (#74)", () => {
  // Wasm shared memory is available even without crossOriginIsolated.
  const cell = "const cell = new Int32Array(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer);";
  const files = {
    "index.html": "<!doctype html><body></body>",
    "wait.js": `${cell} Atomics.wait(cell, 0, 0);`,
    "caught.js": `${cell} try { Atomics.wait(cell, 0, 0, 10); } catch { self.close(); }`,
    "wait.mjs": `${cell} export default Atomics.wait(cell, 0, 0);`,
    "on-message.js": "onmessage = (e) => { Atomics.wait(e.data, 0, 0n); };",
    "outer.js": "new Worker('/wait.js').onerror = (e) => e.preventDefault();",
    "spawns.html": "<!doctype html><script>new Worker('/wait.js').onerror = (e) => e.preventDefault();</script>",
  };
  const origin = "http://web.tear.localhost";
  const cases = [
    ["classic worker at boot", "new Worker('/wait.js')", `${origin}/wait.js`],
    ["caught in the worker", "new Worker('/caught.js')", `${origin}/caught.js`],
    ["module worker at boot", "new Worker('/wait.mjs', { type: 'module' })", `${origin}/wait.mjs`],
    ["BigInt64Array in a message handler", "new Worker('/on-message.js').postMessage(new BigInt64Array(new SharedArrayBuffer(8)))", `${origin}/on-message.js`, true],
    ["shared worker with a prevented error event", "new SharedWorker('/wait.js').onerror = (e) => e.preventDefault()", `${origin}/wait.js`],
    ["nested worker", "new Worker('/outer.js')", `${origin}/wait.js`],
    ["blob worker with importScripts", `new Worker(URL.createObjectURL(new Blob(["importScripts('/wait.js')"])))`, `blob:${origin}/`],
    ["worker spawned by a subframe", "document.body.appendChild(document.createElement('iframe')).src = '/spawns.html'", `${origin}/wait.js`],
    ["worker spawned by a popup", "window.open('/spawns.html')", `${origin}/wait.js`],
  ] as const;

  for (const [name, code, script, crossOriginIsolated = false] of cases) {
    test(`${name}: a blocking wait fails as unhooked-time and names the worker script`, async () => {
      const host = browser<void, string, null>({
        files,
        crossOriginIsolated,
        act: (page, source) => page.evaluate((c) => void (0, eval)(c), source),
      });
      const h = harness(host);
      try {
        await h.open();
        const r = await h.act(code);
        expect(r.ok ? "ok" : r.error.kind).toBe("unhooked-time");
        if (!r.ok) expect(r.error.message).toContain(`Atomics.wait (worker script ${script}`);
      } finally {
        await h.close();
      }
    });
  }

  test("waits that return at once and invalid arguments behave as in a real worker", async () => {
    const probe = `${cell}
      const attempt = (...args) => { try { return Atomics.wait(...args); } catch (e) { return e.name; } };
      let timeoutCoercions = 0;
      postMessage([
        attempt(cell, 0, 1), attempt(cell, 0, 1, 10), attempt(cell, 0, 0, 0), attempt(cell, 0, 0, -1), attempt(cell, 0, 0, null),
        attempt(new Int32Array(1), 0, 0), attempt(new Float32Array(cell.buffer), 0, 0), attempt(cell, 1e9, 0), attempt(cell, 0, 1, 0n),
        attempt(cell, 0, 0, { valueOf() { timeoutCoercions++; Atomics.store(cell, 0, 1); return 0; } }), timeoutCoercions,
      ]);`;
    const h = harness(evalHost({ ...files, "probe.js": probe }));
    await h.open();
    try {
      ok(await h.act("new Worker('/probe.js').onmessage = (e) => { window.__obs = e.data; }; 'ok'"));
      expect(await h.observe()).toEqual([
        "not-equal", "not-equal", "timed-out", "timed-out", "timed-out",
        "TypeError", "TypeError", "RangeError", "TypeError",
        "not-equal", 1,
      ]);
    } finally {
      await h.close();
    }
  });

  test("Atomics.wait in the page and a subframe still throws Chromium's TypeError", async () => {
    const h = harness(evalHost(files));
    await h.open();
    try {
      const r = ok(await h.act(`(() => {
        ${cell}
        const frame = document.body.appendChild(document.createElement('iframe')).contentWindow;
        return [window, frame].map((w) => {
          try { return w.Atomics.wait(cell, 0, 0); }
          catch (e) { return e instanceof w.TypeError && e.message.includes('Atomics.wait cannot be called'); }
        });
      })()`));
      expect(r.result).toEqual([true, true]);
    } finally {
      await h.close();
    }
  });
});
