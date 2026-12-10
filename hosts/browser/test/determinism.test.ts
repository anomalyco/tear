/**
 * Phase 2B determinism proofs (T08, T09, T61, T63):
 * - T08/T09: AbortSignal.timeout & scheduler.postTask virtualized natively by CDP VirtualTime.
 * - T61: CSS @keyframes, CSS transition, WAAPI, Canvas 2D, WebGL SwiftShader, and full-page PNG
 *   SHA-256 100% identical across 2 independent cold browser launches.
 * - T63: http://<node>.tear.localhost/ native W3C Secure Context + deterministic SubtleCrypto
 *   (AES-GCM, Ed25519, ECDSA P-256 with native verify).
 * - Gate 4: DetWorker / DetSharedWorker deterministic ordering + peer fetch routing.
 */
import { createHash } from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

describe("Phase 2B CDP VirtualTime & Secure Context determinism", () => {
  test("T08 & T09: scheduler.postTask and AbortSignal.timeout run natively on CDP VirtualTime", async () => {
    const host = browser<void, string, string[]>({
      html: "<!doctype html><script>window.log = [];</script>",
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
    });
    const h = harness(host);
    await h.open();
    const r = ok(
      await h.act([
        "const t0 = Date.now();",
        "if (window.scheduler && scheduler.postTask) scheduler.postTask(() => log.push('postTask:150@' + (Date.now() - t0)), { delay: 150 });",
        "else setTimeout(() => log.push('postTask:150@' + (Date.now() - t0)), 150);",
        "AbortSignal.timeout(300).addEventListener('abort', (e) => log.push('abort:300:' + e.target.reason.name + '@' + (Date.now() - t0)));",
        "setTimeout(() => log.push('timeout:100@' + (Date.now() - t0)), 100);",
      ].join("\n")),
    );
    expect(r.nextTimerNs).toBe(EPOCH + 100n * MS);
    await Bun.sleep(150);
    expect(await h.observe<string[]>()).toEqual([]);
    await h.timers(EPOCH + 400n * MS);
    const log = await h.observe<string[]>();
    expect(log).toHaveLength(3);
    expect(log[0]).toStartWith("timeout:100@");
    expect(log[1]).toStartWith("postTask:150@");
    expect(log[2]).toStartWith("abort:300:TimeoutError@");
    await h.close();
  });

  test("T63: http://<node>.tear.localhost/ is a native Secure Context with deterministic SubtleCrypto (AES, Ed25519, ECDSA P-256)", async () => {
    const host = browser<void, null, Record<string, unknown>>({
      html: "<!doctype html><script>window.res = null;</script>",
      act: async (page) => {
        await page.evaluate(
          `(async () => {
            const hex = (buf) => Array.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
            const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
            const aesRaw = hex(await crypto.subtle.exportKey("raw", aes));
            const ed = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
            const edPub = hex(await crypto.subtle.exportKey("raw", ed.publicKey));
            const msg = new TextEncoder().encode("tear-deterministic-crypto");
            const edSig = await crypto.subtle.sign({ name: "Ed25519" }, ed.privateKey, msg);
            const edValid = await crypto.subtle.verify({ name: "Ed25519" }, ed.publicKey, edSig, msg);
            const ec = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
            const ecSig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, ec.privateKey, msg);
            const ecValid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, ec.publicKey, ecSig, msg);
            window.res = {
              origin: location.origin,
              isSecureContext: window.isSecureContext,
              hasSubtle: Boolean(crypto.subtle),
              hasCaches: typeof caches !== "undefined",
              aesRaw,
              edPub,
              edSig: hex(edSig),
              edValid,
              ecSig: hex(ecSig),
              ecValid,
            };
          })()`,
        );
      },
      observe: (page) => page.evaluate(() => (globalThis as unknown as { res: Record<string, unknown> }).res),
    });

    async function runOnce(seed: bigint) {
      const h = harness(host);
      await h.open({ seed });
      ok(await h.act(null));
      const snap = await h.observe<Record<string, unknown>>();
      await h.close();
      return snap;
    }

    const r1 = await runOnce(42n);
    const r2 = await runOnce(42n);
    const r3 = await runOnce(99n);

    expect(r1["origin"]).toBe("http://web.tear.localhost");
    expect(r1["isSecureContext"]).toBe(true);
    expect(r1["hasSubtle"]).toBe(true);
    expect(r1["hasCaches"]).toBe(true);
    expect(r1["edValid"]).toBe(true);
    expect(r1["ecValid"]).toBe(true);
    expect(r1).toEqual(r2);
    expect(r3["aesRaw"]).not.toBe(r1["aesRaw"]);
    expect(r3["ecSig"]).not.toBe(r1["ecSig"]);
  });

  test("T61: CSS @keyframes, CSS transition, WAAPI, Canvas 2D, WebGL SwiftShader, and full-page PNG SHA-256 match across 2 cold browser launches", async () => {
    const RICH_HTML = [
      "<!doctype html><html><head><meta charset=\"utf-8\"><style>",
      "body { margin: 0; background: #111827; color: #f9fafb; font: 16px sans-serif; }",
      "#kf { width: 60px; height: 30px; background: #10b981; animation: slide 1000ms linear forwards; }",
      "@keyframes slide { from { transform: translateX(0px); opacity: 0.2; } to { transform: translateX(400px); opacity: 1; } }",
      "#tr { width: 60px; height: 30px; background: #3b82f6; transform: translateX(0px); transition: transform 400ms linear; }",
      "#tr.go { transform: translateX(100px); }",
      "#wa { width: 60px; height: 30px; background: #f59e0b; }",
      "</style></head><body>",
      "<div id=\"kf\"></div><div id=\"tr\"></div><div id=\"wa\"></div>",
      "<canvas id=\"c2d\" width=\"120\" height=\"80\"></canvas>",
      "<canvas id=\"cgl\" width=\"120\" height=\"80\"></canvas>",
      "<script>",
      "window.__waAnim = document.getElementById('wa').animate([{ transform: 'translateX(0px)' }, { transform: 'translateX(200px)' }], { duration: 1000, fill: 'forwards' });",
      "window.drawCanvases = (t) => {",
      "  const c2 = document.getElementById('c2d').getContext('2d');",
      "  c2.fillStyle = '#0f172a'; c2.fillRect(0, 0, 120, 80);",
      "  const g = c2.createLinearGradient(0, 0, 120, 80); g.addColorStop(0, '#38bdf8'); g.addColorStop(1, '#a855f7');",
      "  c2.fillStyle = g; c2.beginPath(); c2.arc(20 + t * 0.08, 40, 22, 0, Math.PI * 2); c2.fill();",
      "  const gl = document.getElementById('cgl').getContext('webgl', { preserveDrawingBuffer: true, antialias: true });",
      "  if (gl) {",
      "    gl.viewport(0, 0, 120, 80); gl.clearColor(0.1, 0.15, 0.25, 1.0); gl.clear(gl.COLOR_BUFFER_BIT);",
      "    const vs = gl.createShader(gl.VERTEX_SHADER); gl.shaderSource(vs, 'attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }'); gl.compileShader(vs);",
      "    const fs = gl.createShader(gl.FRAGMENT_SHADER); gl.shaderSource(fs, 'precision mediump float; void main(){ gl_FragColor = vec4(0.9, 0.3, 0.4, 1.0); }'); gl.compileShader(fs);",
      "    const prog = gl.createProgram(); gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog); gl.useProgram(prog);",
      "    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf); const dx = (t / 1000) * 0.4;",
      "    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5 + dx, -0.5, 0.5 + dx, -0.5, dx, 0.6]), gl.STATIC_DRAW);",
      "    const loc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);",
      "    gl.drawArrays(gl.TRIANGLES, 0, 3);",
      "  }",
      "};",
      "window.drawCanvases(0);",
      "</script></body></html>",
    ].join("\n");

    async function coldRun() {
      await closeSharedBrowser();
      const host = browser<void, string, Record<string, unknown>>({
        html: RICH_HTML,
        viewport: { width: 480, height: 320 },
        act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
        observe: (page) =>
          page.evaluate(
            `(() => {
              const kf = getComputedStyle(document.getElementById("kf"));
              const tr = getComputedStyle(document.getElementById("tr"));
              const wa = getComputedStyle(document.getElementById("wa"));
              const c2 = document.getElementById("c2d");
              const c2Bytes = Array.from(c2.getContext("2d").getImageData(0, 0, 120, 80).data);
              const cgl = document.getElementById("cgl");
              const gl = cgl.getContext("webgl");
              const glBuf = new Uint8Array(120 * 80 * 4);
              if (gl) gl.readPixels(0, 0, 120, 80, gl.RGBA, gl.UNSIGNED_BYTE, glBuf);
              return {
                kfTransform: kf.transform,
                kfOpacity: kf.opacity,
                trTransform: tr.transform,
                waTransform: wa.transform,
                hasWebGL: Boolean(gl),
                c2Len: c2Bytes.length,
                c2Sum: c2Bytes.reduce((a, b) => (a + b) | 0, 0),
                glNonZero: glBuf.some((x) => x !== 0),
                glSum: Array.from(glBuf).reduce((a, b) => (a + b) | 0, 0),
              };
            })()`,
          ) as Promise<Record<string, unknown>>,
      });
      const h = harness(host);
      await h.open({ seed: 1337n });
      const png0 = sha256(await host.platform().capturePng());
      ok(await h.act("document.getElementById('tr').classList.add('go'); window.drawCanvases(250);", EPOCH + 250n * MS));
      await h.timers(EPOCH + 450n * MS);
      ok(await h.act("window.drawCanvases(450);", EPOCH + 450n * MS));
      const png450 = sha256(await host.platform().capturePng());
      const state450 = await h.observe<Record<string, unknown>>();
      await h.close();
      await closeSharedBrowser();
      return { png0, png450, state450 };
    }

    const launch1 = await coldRun();
    const launch2 = await coldRun();

    expect(launch1.state450["hasWebGL"]).toBe(true);
    expect(launch1.state450["glNonZero"]).toBe(true);
    expect(launch1.png0).not.toBe(launch1.png450);
    expect(launch1).toEqual(launch2);
    console.log("T61 cold-launch PNG SHA-256 (Launch 1 === Launch 2):", { png0: launch1.png0, png450: launch1.png450 });
  }, 30_000);

  test("DetWorker & DetSharedWorker: deterministic message ordering (no OS-thread race) + peer fetch routing", async () => {
    const host = browser<void, string, Record<string, unknown>>({
      files: {
        "index.html": "<!doctype html><script>window.res = { order: [], shared: [], peer: null };</script>",
        "worker.js": [
          "self.onmessage = async (ev) => {",
          "  const { name, work } = ev.data;",
          "  let acc = 0; for (let i = 0; i < work; i++) acc = (acc + i) | 0;",
          "  if (name === 'peer') {",
          "    const txt = await (await fetch('http://server.tear.test/from-worker')).text();",
          "    self.postMessage({ name, txt, uuid: crypto.randomUUID() });",
          "  } else {",
          "    self.postMessage({ name, acc, uuid: crypto.randomUUID() });",
          "  }",
          "};",
        ].join("\n"),
        "shared.js": [
          "let connects = 0;",
          "self.onconnect = (ev) => {",
          "  const id = ++connects; const port = ev.ports[0];",
          "  port.onmessage = (m) => port.postMessage({ reply: m.data, connects: id });",
          "};",
        ].join("\n"),
      },
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { res: Record<string, unknown> }).res),
    });

    async function runWorkerTrial() {
      const h = harness(host);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act([
          "const w1 = new Worker('/worker.js');",
          "const w2 = new Worker('/worker.js');",
          "const wp = new Worker('/worker.js');",
          "w1.onmessage = (e) => { res.order.push(e.data); w1.terminate(); };",
          "w2.onmessage = (e) => { res.order.push(e.data); w2.terminate(); };",
          "wp.onmessage = (e) => { res.peer = e.data; wp.terminate(); };",
          "w1.postMessage({ name: 'A', work: 50000 });",
          "w2.postMessage({ name: 'B', work: 100 });",
          "wp.postMessage({ name: 'peer', work: 10 });",
          "const s1 = new SharedWorker('/shared.js', 'pool');",
          "const s2 = new SharedWorker('/shared.js', 'pool');",
          "s1.port.onmessage = (e) => res.shared.push(e.data);",
          "s2.port.onmessage = (e) => res.shared.push(e.data);",
          "s1.port.postMessage('p1');",
          "s2.port.postMessage('p2');",
        ].join("\n")),
      );
      const workerReq = r.out.find((m) => m.kind === "request" && (m as unknown as { url: string }).url.endsWith("/from-worker"));
      expect(workerReq).toBeDefined();
      await h.deliver({ conn: workerReq!.conn, kind: "response", status: 200, headers: { "content-type": "text/plain" }, body: { text: "worker-peer-ok" } });
      const snap = await h.observe<Record<string, unknown>>();
      await h.close();
      return snap;
    }

    const run1 = await runWorkerTrial();
    const run2 = await runWorkerTrial();

    expect((run1["order"] as { name: string }[]).map((x) => x.name)).toEqual(["A", "B"]);
    expect(run1["shared"]).toEqual([
      { reply: "p1", connects: 1 },
      { reply: "p2", connects: 2 },
    ]);
    expect((run1["peer"] as { txt: string }).txt).toBe("worker-peer-ok");
    expect(run1).toEqual(run2);
  });

  test("C1 regression: Blink VirtualTime drift never fires 5ms/50ms timers early or drifts File.lastModified across 40 WS frames", async () => {
    const host = browser<void, string, Record<string, unknown>>({
      html: [
        "<!doctype html><script>",
        "window.log = [];",
        "const t0 = Date.now();",
        "setTimeout(() => log.push('t5@' + (Date.now() - t0)), 5);",
        "setTimeout(() => log.push('t50@' + (Date.now() - t0)), 50);",
        "</script>",
      ].join("\n"),
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) =>
        page.evaluate(() => {
          const g = globalThis as unknown as { log: string[] };
          const f = new File(["x"], "a.txt");
          return { log: g.log, fileLastModDelta: f.lastModified - 1767225600000 };
        }),
    });
    const h = harness(host);
    const opened = await h.open();
    expect(opened.nextTimerNs).toBe(EPOCH + 5n * MS);
    expect(await h.observe<Record<string, unknown>>()).toEqual({ log: [], fileLastModDelta: 0 });

    // Open WebSocket and deliver 40 ws-message frames at T=0 + arm an 11ms timer.
    ok(await h.act("setTimeout(() => log.push('t11@' + (Date.now() - 1767225600000)), 11); window.ws = new WebSocket('ws://server.tear.test/ws');"));
    await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: null });
    for (let i = 0; i < 40; i++) {
      await h.deliver({ conn: "web/0", kind: "ws-message", body: { text: "m" + i } });
    }
    expect(await h.observe<Record<string, unknown>>()).toEqual({ log: [], fileLastModDelta: 0 });

    // At T=5ms, only t5 fires; at T=40ms, t50 still must NOT fire!
    await h.timers(EPOCH + 5n * MS);
    expect((await h.observe<{ log: string[] }>()).log).toEqual(["t5@5"]);
    await h.timers(EPOCH + 40n * MS);
    expect((await h.observe<{ log: string[] }>()).log).toEqual(["t5@5", "t11@11"]);
    await h.timers(EPOCH + 50n * MS);
    expect((await h.observe<{ log: string[] }>()).log).toEqual(["t5@5", "t11@11", "t50@50"]);
    await h.close();
  });

  test("C2 regression: DetWorker clock tracks topWin T (200ms, 900ms) and Worker setTimeout reports nextTimerNs", async () => {
    const host = browser<void, string, Record<string, unknown>>({
      files: {
        "index.html": "<!doctype html><script>window.res = { replies: [], timerLog: [] };</script>",
        "w.js": [
          "self.onmessage = (ev) => {",
          "  const d = Date.now() - 1767225600000;",
          "  if (ev.data === 'arm') {",
          "    setTimeout(() => self.postMessage({ kind: 'timer', t: Date.now() - 1767225600000 }), 500);",
          "  }",
          "  self.postMessage({ kind: 'echo', msg: ev.data, t: d });",
          "};",
        ].join("\n"),
      },
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { res: Record<string, unknown> }).res),
    });
    const h = harness(host);
    await h.open();
    ok(await h.act("window.wk = new Worker('/w.js'); wk.onmessage = (e) => { if (e.data.kind === 'timer') res.timerLog.push(e.data.t); else res.replies.push(e.data); };"));
    const r200 = ok(await h.act("wk.postMessage('arm');", EPOCH + 200n * MS));
    expect(r200.nextTimerNs).toBe(EPOCH + 700n * MS);
    await h.timers(EPOCH + 700n * MS);
    ok(await h.act("wk.postMessage('late');", EPOCH + 900n * MS));
    const snap = await h.observe<{ replies: { msg: string; t: number }[]; timerLog: number[] }>();
    expect(snap.replies).toEqual([
      { kind: "echo", msg: "arm", t: 200 },
      { kind: "echo", msg: "late", t: 900 },
    ] as unknown as { msg: string; t: number }[]);
    expect(snap.timerLog).toEqual([700]);
    await h.close();
  });

  test("H4 regression: page.click in start() and MessageChannel/IndexedDB inside act() succeed while 0ms timer stays held during act()", async () => {
    const host = browser<void, string, Record<string, unknown>>({
      html: [
        "<!doctype html><button id='btn'>go</button><script>",
        "window.log = [];",
        "document.getElementById('btn').addEventListener('click', () => log.push('clicked'));",
        "</script>",
      ].join("\n"),
      start: async (page) => {
        await page.click("#btn");
      },
      act: async (page) => {
        await page.evaluate(
          `(async () => {
            setTimeout(() => log.push("t0-after-act"), 0);
            const mc = await new Promise((resolve) => {
              const ch = new MessageChannel();
              ch.port1.onmessage = (e) => resolve(e.data);
              ch.port2.postMessage("mc-ok");
            });
            log.push(mc);
            const idb = await new Promise((resolve, reject) => {
              const req = indexedDB.open("tear_h4_db", 1);
              req.onupgradeneeded = () => req.result.createObjectStore("s");
              req.onerror = () => reject(req.error);
              req.onsuccess = () => {
                const db = req.result;
                const tx = db.transaction("s", "readwrite");
                tx.objectStore("s").put("idb-ok", "k");
                tx.oncomplete = () => {
                  const r2 = db.transaction("s").objectStore("s").get("k");
                  r2.onsuccess = () => { db.close(); resolve(r2.result); };
                };
              };
            });
            log.push(idb);
          })()`,
        );
      },
      observe: (page) => page.evaluate(() => ({ log: (globalThis as unknown as { log: string[] }).log })),
    });
    const h = harness(host);
    await h.open();
    expect(await h.observe<{ log: string[] }>()).toEqual({ log: ["clicked"] });
    ok(await h.act("run"));
    expect(await h.observe<{ log: string[] }>()).toEqual({ log: ["clicked", "mc-ok", "idb-ok", "t0-after-act"] });
    await h.close();
  });

  test("H6 regression: mid-jump CSS transition started inside setTimeout(250) reaches exact 50px at T=500ms", async () => {
    const host = browser<void, null, string>({
      html: [
        "<!doctype html><style>",
        "#tr { width: 40px; height: 40px; background: #3b82f6; transform: translateX(0px); transition: transform 500ms linear; }",
        "#tr.go { transform: translateX(100px); }",
        "</style><div id='tr'></div><script>",
        "setTimeout(() => document.getElementById('tr').classList.add('go'), 250);",
        "</script>",
      ].join("\n"),
      observe: (page) => page.evaluate("getComputedStyle(document.getElementById('tr')).transform") as Promise<string>,
    });
    const h = harness(host);
    await h.open();
    await h.timers(EPOCH + 500n * MS);
    expect(await h.observe<string>()).toBe("matrix(1, 0, 0, 1, 50, 0)");
    await h.close();
  });

  test("H8 regression: SubtleCrypto ECDSA SHA-384/SHA-512, PKCS#8 importKey, Request(blobUrl), URL(blobUrl), and Worker blob URLs", async () => {
    const host = browser<void, null, Record<string, unknown>>({
      files: {
        "index.html": "<!doctype html><script>window.res = null;</script>",
        "w.js": [
          "self.onmessage = async () => {",
          "  const u = URL.createObjectURL(new Blob(['from-worker-blob']));",
          "  const t = await (await fetch(u)).text();",
          "  self.postMessage({ u, t });",
          "};",
        ].join("\n"),
      },
      act: async (page) => {
        await page.evaluate(
          `(async () => {
            const hex = (b) => Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join("");
            const msg = new TextEncoder().encode("h8-ecdsa-test");
            const ec = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
            const s384 = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-384" }, ec.privateKey, msg);
            const v384 = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-384" }, ec.publicKey, s384, msg);
            const s512 = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-512" }, ec.privateKey, msg);
            const v512 = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-512" }, ec.publicKey, s512, msg);
            const pkcs8 = await crypto.subtle.exportKey("pkcs8", ec.privateKey);
            const reimp = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
            const sReimp = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, reimp, msg);
            const vReimp = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, ec.publicKey, sReimp, msg);

            const blobUrl = URL.createObjectURL(new Blob(["hello-blob"]));
            const viaReq = await (await fetch(new Request(blobUrl))).text();
            const viaUrl = await (await fetch(new URL(blobUrl))).text();
            const wRes = await new Promise((resolve) => {
              const w = new Worker("/w.js");
              w.onmessage = (e) => { w.terminate(); resolve(e.data); };
              w.postMessage("go");
            });
            window.res = { v384, v512, vReimp, s384: hex(s384), s512: hex(s512), sReimp: hex(sReimp), viaReq, viaUrl, wRes };
          })()`,
        );
      },
      observe: (page) => page.evaluate(() => (globalThis as unknown as { res: Record<string, unknown> }).res),
    });

    async function coldOnce() {
      await closeSharedBrowser();
      const h = harness(host);
      await h.open({ seed: 123n });
      ok(await h.act(null));
      const snap = await h.observe<Record<string, unknown>>();
      await h.close();
      await closeSharedBrowser();
      return snap;
    }

    const a = await coldOnce();
    const b = await coldOnce();
    expect(a["v384"]).toBe(true);
    expect(a["v512"]).toBe(true);
    expect(a["vReimp"]).toBe(true);
    expect(a["viaReq"]).toBe("hello-blob");
    expect(a["viaUrl"]).toBe("hello-blob");
    expect((a["wRes"] as { t: string }).t).toBe("from-worker-blob");
    expect(a).toEqual(b);
  }, 30_000);

  test("C1 follow-up: held 5ms/6ms timers fire before 20ms/25ms native timers (clearTimeout works), setInterval(5) fires once, and AbortSignal.timeout(5) holds at T=0", async () => {
    // 1. Out-of-order heldTimers vs Blink native timers + clearTimeout
    {
      const host = browser<void, null, string[]>({
        html: [
          "<!doctype html><script>",
          "window.log = [];",
          "const t0 = Date.now();",
          "setTimeout(() => log.push('t20@' + (Date.now() - t0)), 20);",
          "setTimeout(() => log.push('t5@' + (Date.now() - t0)), 5);",
          "const cancel25 = setTimeout(() => log.push('t25@' + (Date.now() - t0)), 25);",
          "setTimeout(() => clearTimeout(cancel25), 6);",
          "</script>",
        ].join("\n"),
        observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
      });
      const h = harness(host);
      await h.open();
      expect(await h.observe<string[]>()).toEqual([]);
      await h.timers(EPOCH + 50n * MS);
      expect(await h.observe<string[]>()).toEqual(["t5@5", "t20@20"]);
      await h.close();
    }

    // 2. setInterval(5) at boot fires ONCE at T=5ms, never twice
    {
      const host = browser<void, null, string[]>({
        html: [
          "<!doctype html><script>",
          "window.log = [];",
          "const t0 = Date.now();",
          "setInterval(() => log.push('iv@' + (Date.now() - t0)), 5);",
          "</script>",
        ].join("\n"),
        observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
      });
      const h = harness(host);
      await h.open();
      expect(await h.observe<string[]>()).toEqual([]);
      await h.timers(EPOCH + 5n * MS);
      expect(await h.observe<string[]>()).toEqual(["iv@5"]);
      await h.close();
    }

    // 3. AbortSignal.timeout(5) at boot stays un-aborted at T=0ms and aborts at T=5ms
    {
      const host = browser<void, null, boolean>({
        html: "<!doctype html><script>window.sig = AbortSignal.timeout(5);</script>",
        observe: (page) => page.evaluate(() => (globalThis as unknown as { sig: { aborted: boolean } }).sig.aborted),
      });
      const h = harness(host);
      await h.open();
      expect(await h.observe<boolean>()).toBe(false);
      await h.timers(EPOCH + 5n * MS);
      expect(await h.observe<boolean>()).toBe(true);
      await h.close();
    }
  });
});
