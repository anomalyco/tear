/**
 * Regression suite for all Round-2 browser audit (r2-browser-all) S1 & S2 gaps:
 * 1. Unshimmed SubtleCrypto algorithms fail loudly as unhooked-time (zero BoringSSL rdrand leak).
 * 2. PerformanceNavigationTiming / PerformanceResourceTiming getters, toJSON(), and PerformanceObserver.
 * 3. Live AudioContext refused as unhooked-time while OfflineAudioContext stays deterministic.
 * 4. fetch(virtual blobUrl).url returns the virtual blob URL (never the real random UUID).
 * 5. Intl.DateTimeFormat().format() / formatToParts() with no arg on huge +200d jumps.
 * 6. Cross-frame postMessage vs BroadcastChannel deterministic FIFO ordering.
 * 7. DetWorker uncaught errors invoke worker.onerror and attribute deterministically in the same turn.
 * 8. ResizeObserver / IntersectionObserver fire deterministically without a rAF loop.
 * 9. Gate-4 mediaDevices refusal, deterministic navigator.connection/storage.estimate,
 *    tracked requestIdleCallback, and fast clean error when act wedges on setTimeout/rAF.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function expectUnhookedTime(host: ReturnType<typeof evalHost>, code: string, contains: string): Promise<void> {
  const h = harness(host);
  await h.open();
  const r = await h.act(code);
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.error.kind).toBe("unhooked-time");
    expect(r.error.message).toContain(contains);
  }
  await h.close();
}

describe("Gap 1: SubtleCrypto unshimmed algorithms refused as unhooked-time", () => {
  const host = evalHost({ "index.html": "<!doctype html><body></body>" });

  test("generateKey refuses RSA-OAEP, RSA-PSS, RSASSA-PKCS1-v1_5, ECDSA P-384, ECDH P-521, X25519", async () => {
    const cases: Array<[string, string]> = [
      [
        "crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']).catch(() => 'caught')",
        "crypto.subtle.generateKey(RSA-OAEP)",
      ],
      [
        "crypto.subtle.generateKey({ name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']).catch(() => 'caught')",
        "crypto.subtle.generateKey(RSA-PSS)",
      ],
      [
        "crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']).catch(() => 'caught')",
        "crypto.subtle.generateKey(RSASSA-PKCS1-v1_5)",
      ],
      [
        "crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign', 'verify']).catch(() => 'caught')",
        "crypto.subtle.generateKey(ECDSA/P-384)",
      ],
      [
        "crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-521' }, true, ['deriveBits']).catch(() => 'caught')",
        "crypto.subtle.generateKey(ECDH/P-521)",
      ],
      [
        "crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']).catch(() => 'caught')",
        "crypto.subtle.generateKey(X25519)",
      ],
    ];
    for (const [code, label] of cases) {
      await expectUnhookedTime(host, code, label);
    }
  });

  test("encrypt(RSA-OAEP), wrapKey(RSA-OAEP), sign(RSA-PSS), and imported P-384 ECDSA sign refuse loudly as unhooked-time", async () => {
    await expectUnhookedTime(
      host,
      "crypto.subtle.encrypt({ name: 'RSA-OAEP' }, {}, new Uint8Array([1, 2, 3])).catch(() => 'caught')",
      "crypto.subtle.encrypt(RSA-OAEP)",
    );
    await expectUnhookedTime(
      host,
      "crypto.subtle.wrapKey('raw', {}, {}, { name: 'RSA-OAEP' }).catch(() => 'caught')",
      "crypto.subtle.wrapKey(RSA-OAEP)",
    );
    await expectUnhookedTime(
      host,
      "crypto.subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, {}, new Uint8Array([1, 2, 3])).catch(() => 'caught')",
      "crypto.subtle.sign(RSA-PSS)",
    );
    await expectUnhookedTime(
      host,
      "crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-384' }, { algorithm: { name: 'ECDSA', namedCurve: 'P-384' } }, new Uint8Array([1, 2, 3])).catch(() => 'caught')",
      "crypto.subtle.sign(ECDSA/P-384)",
    );
  });

  test("deterministic SubtleCrypto subset (AES-GCM, HMAC, Ed25519, ECDSA P-256, ECDH P-256 deriveBits) repeats identically", async () => {
    const run = async () => {
      const h = harness(host);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act(`(async () => {
          const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
          const aesRaw = Array.from(new Uint8Array(await crypto.subtle.exportKey('raw', aes)));
          const hmac = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, true, ['sign', 'verify']);
          const hmacSig = Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', hmac, new Uint8Array([4, 5, 6]))));
          const ec = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
          const sig = Array.from(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ec.privateKey, new Uint8Array([1, 2, 3]))));
          const dhA = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
          const dhB = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
          const bits = Array.from(new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: dhB.publicKey }, dhA.privateKey, 256)));
          const ed = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
          const edJwk = await crypto.subtle.exportKey('jwk', ed.publicKey);
          return { aesRaw, hmacSig, sig, bits, edX: edJwk.x };
        })()`),
      );
      await h.close();
      return r.result;
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
  });
});

describe("Gap 2: PerformanceNavigationTiming / PerformanceResourceTiming & toJSON()", () => {
  const host = evalHost({
    "index.html": "<!doctype html><body><script>window.__obsEntries = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__obsEntries.push(e.toJSON()); }).observe({ type: 'resource', buffered: true });</script></body>",
    "pic.txt": "hello",
  });

  test("navigation and resource getters, toJSON(), and PerformanceObserver entries are deterministic with navigationId=1", async () => {
    const run = async () => {
      const h = harness(host);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act(`(async () => {
          await fetch('/pic.txt').then((r) => r.text());
          await new Promise((r) => queueMicrotask(r));
          const nav = performance.getEntriesByType('navigation')[0];
          const res = performance.getEntriesByType('resource').find((e) => e.name.endsWith('/pic.txt'));
          const mark = performance.mark('m1');
          return {
            navGetters: {
              startTime: nav.startTime,
              duration: nav.duration,
              fetchStart: nav.fetchStart,
              responseStart: nav.responseStart,
              responseEnd: nav.responseEnd,
              domInteractive: nav.domInteractive,
              loadEventEnd: nav.loadEventEnd,
              navigationId: nav.navigationId,
            },
            navJson: nav.toJSON(),
            resGetters: {
              startTime: res.startTime,
              duration: res.duration,
              fetchStart: res.fetchStart,
              responseStart: res.responseStart,
              responseEnd: res.responseEnd,
              navigationId: res.navigationId,
            },
            resJson: res.toJSON(),
            markStart: mark.startTime,
            obsCount: window.__obsEntries.length,
            obsSample: window.__obsEntries.find((e) => e.name.endsWith('/pic.txt')),
          };
        })()`, EPOCH + 50n * MS),
      );
      await h.close();
      return r.result as Record<string, unknown>;
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    const navJson = a["navJson"] as Record<string, unknown>;
    expect(navJson["navigationId"]).toBe(1);
    expect(navJson["startTime"]).toBe(0);
    expect(navJson["duration"]).toBe(0);
    expect(navJson["fetchStart"]).toBe(0);
    expect(navJson["responseStart"]).toBe(0);
    expect(navJson["loadEventEnd"]).toBe(0);
    const resJson = a["resJson"] as Record<string, unknown>;
    expect(resJson["navigationId"]).toBe(1);
    expect(resJson["duration"]).toBe(0);
    expect(resJson["responseStart"]).toBe(0);
    expect(a["markStart"]).toBe(50);
  });

  test("legacy performance.timing getters and toJSON() are pinned to T0 / 0 across trials", async () => {
    const run = async () => {
      const h = harness(host);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act(`(() => {
          const t = performance.timing;
          return {
            nav: t.navigationStart,
            fetch: t.fetchStart,
            resp: t.responseEnd,
            load: t.loadEventEnd,
            redir: t.redirectStart,
            secure: t.secureConnectionStart,
            json: t.toJSON(),
          };
        })()`),
      );
      await h.close();
      return r.result as Record<string, unknown>;
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    const t0 = Number(EPOCH / MS);
    expect(a["nav"]).toBe(t0);
    expect(a["fetch"]).toBe(t0);
    expect(a["resp"]).toBe(t0);
    expect(a["load"]).toBe(t0);
    expect(a["redir"]).toBe(0);
    expect(a["secure"]).toBe(0);
    const j = a["json"] as Record<string, number>;
    expect(j["navigationStart"]).toBe(t0);
    expect(j["loadEventEnd"]).toBe(t0);
    expect(j["redirectStart"]).toBe(0);
  });
});

describe("Gap 3: Live AudioContext refused while OfflineAudioContext stays deterministic", () => {
  const host = evalHost({ "index.html": "<!doctype html><body></body>" });

  test("new AudioContext() fails loudly as unhooked-time", async () => {
    await expectUnhookedTime(host, "try { new AudioContext(); } catch (e) { e.name; }", "AudioContext");
  });

  test("OfflineAudioContext renders identically across trials", async () => {
    const run = async () => {
      const h = harness(host);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act(`(async () => {
          const ctx = new OfflineAudioContext(1, 128, 44100);
          const osc = ctx.createOscillator();
          osc.frequency.value = 440;
          osc.connect(ctx.destination);
          osc.start(0);
          const buf = await ctx.startRendering();
          return Array.from(buf.getChannelData(0).slice(0, 8));
        })()`),
      );
      await h.close();
      return r.result as number[];
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    expect(a.length).toBe(8);
  });
});

describe("Gap 4: fetch(virtual blobUrl).url returns virtual blob URL", () => {
  const host = evalHost({ "index.html": "<!doctype html><body></body>" });

  test("fetch(blobUrl).url, fetch(new Request(blobUrl)).url, and clone().url all return virtual URL", async () => {
    const run = async () => {
      const h = harness(host);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act(`(async () => {
          const u = URL.createObjectURL(new Blob(['hello-blob'], { type: 'text/plain' }));
          const res = await fetch(u);
          const cloned = res.clone();
          const req = new Request(u);
          const res2 = await fetch(req);
          const body = await res.text();
          URL.revokeObjectURL(u);
          let revokedFetchFailed = false;
          try { await fetch(u); } catch { revokedFetchFailed = true; }
          return {
            u,
            resUrl: res.url,
            clonedUrl: cloned.url,
            reqUrl: req.url,
            res2Url: res2.url,
            body,
            revokedFetchFailed: String(revokedFetchFailed),
          };
        })()`),
      );
      await h.close();
      return r.result as Record<string, string>;
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    expect(a["resUrl"]).toBe(a["u"]);
    expect(a["clonedUrl"]).toBe(a["u"]);
    expect(a["reqUrl"]).toBe(a["u"]);
    expect(a["res2Url"]).toBe(a["u"]);
    expect(a["body"]).toBe("hello-blob");
    expect(a["revokedFetchFailed"]).toBe("true");
  });
});

describe("Gap 5: Intl.DateTimeFormat().format() (no-arg) on huge +200d jump", () => {
  const host = evalHost({ "index.html": "<!doctype html><body></body>" });

  test("no-arg format(), bound format(), and formatToParts() match T after +200d jump", async () => {
    const jump = EPOCH + 200n * 86_400n * 1000n * MS;
    const run = async () => {
      const h = harness(host);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act(`(() => {
          const dtf = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long' });
          const bound = dtf.format;
          return {
            noArg: dtf.format(),
            boundNoArg: bound(),
            withDate: dtf.format(new Date()),
            sameBoundRef: dtf.format === bound,
            partsNoArg: dtf.formatToParts().map((p) => p.value).join(''),
            partsDate: dtf.formatToParts(new Date()).map((p) => p.value).join(''),
          };
        })()`, jump),
      );
      await h.close();
      return r.result as Record<string, unknown>;
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    expect(a["noArg"]).toBe(a["withDate"]);
    expect(a["boundNoArg"]).toBe(a["withDate"]);
    expect(a["partsNoArg"]).toBe(a["partsDate"]);
    expect(a["sameBoundRef"]).toBe(true);
  });

  test("format(0), format(null), format(undefined) work and formatRange() with undefined throws TypeError", async () => {
    const h = harness(host);
    await h.open({ seed: 7n });
    const r = ok(
      await h.act(`(() => {
        const dtf = new Intl.DateTimeFormat('en-US', { dateStyle: 'short', timeStyle: 'short' });
        const errs = [];
        try { dtf.formatRange(); } catch (e) { errs.push(e.name); }
        try { dtf.formatRange(undefined, new Date(0)); } catch (e) { errs.push(e.name); }
        try { dtf.formatRangeToParts(); } catch (e) { errs.push(e.name); }
        return {
          zero: dtf.format(0),
          nil: dtf.format(null),
          undef: dtf.format(undefined),
          now: dtf.format(new Date()),
          errs,
        };
      })()`),
    );
    await h.close();
    const res = r.result as Record<string, unknown>;
    expect(res["zero"]).toBe(res["nil"]);
    expect(res["undef"]).toBe(res["now"]);
    expect(res["errs"]).toEqual(["TypeError", "TypeError", "TypeError"]);
  });
});

describe("Gap 6: Cross-frame postMessage vs BroadcastChannel deterministic ordering", () => {
  const host = evalHost({
    "index.html": "<!doctype html><body></body>",
    "frame.html":
      '<!doctype html><script>parent.__fl = []; const ch = new BroadcastChannel("bc"); ch.onmessage = (e) => parent.__fl.push("bc" + e.data); window.addEventListener("message", (e) => parent.__fl.push("pm" + e.data));</script>',
  });

  test("interleaved BroadcastChannel and cross-frame postMessage deliver in identical order across 4 trials", async () => {
    const runs: string[][] = [];
    for (let i = 0; i < 4; i++) {
      const h = harness(host);
      await h.open({ seed: 7n });
      ok(
        await h.act(`(async () => {
          const f = document.createElement('iframe');
          f.src = '/frame.html';
          document.body.appendChild(f);
          await new Promise((r) => { f.onload = r; });
          const ch = new BroadcastChannel('bc');
          for (let j = 0; j < 6; j++) { ch.postMessage('' + j); f.contentWindow.postMessage('' + j, '*'); }
          return 'go';
        })()`, EPOCH + 100n * MS),
      );
      await h.timers(EPOCH + 300n * MS);
      const r = ok(await h.act("window.__fl", EPOCH + 300n * MS));
      runs.push(r.result as string[]);
      await h.close();
    }
    expect(runs[0]!.length).toBe(12);
    for (let i = 1; i < runs.length; i++) {
      expect(runs[i]).toEqual(runs[0]);
    }
  });

  test("BroadcastChannel.postMessage throws DataCloneError even with 0 receivers, and sandboxed iframe rejects opaque-origin BroadcastChannel without crashing shim", async () => {
    const h = harness(host);
    await h.open({ seed: 7n });
    const r = ok(
      await h.act(`(async () => {
        const bc = new BroadcastChannel('solo');
        let cloneErr = null;
        try { bc.postMessage(() => {}); } catch (e) { cloneErr = e.name; }
        bc.close();
        const f = document.createElement('iframe');
        f.setAttribute('sandbox', 'allow-scripts');
        f.srcdoc = '<script>let err = null; try { new BroadcastChannel("x"); } catch (e) { err = e.name; } parent.postMessage({ now: Date.now(), err }, "*");</script>';
        const msgP = new Promise((res) => window.addEventListener('message', (e) => res(e.data), { once: true }));
        document.body.appendChild(f);
        const sb = await msgP;
        return { cloneErr, sb };
      })()`, EPOCH + 250n * MS),
    );
    await h.close();
    const res = r.result as { cloneErr: string; sb: { now: number; err: string } };
    expect(res.cloneErr).toBe("DataCloneError");
    expect(res.sb.now).toBe(Number((EPOCH + 250n * MS) / MS));
    expect(res.sb.err).toBe("SecurityError");
  });
});

describe("Gap 7: DetWorker uncaught errors invoke worker.onerror and attribute in the exact turn", () => {
  const host = evalHost({
    "index.html": "<!doctype html><body></body>",
    "bad.js": "throw new Error('worker boom');",
    "slow.js": "setTimeout(() => { throw new Error('slow boom'); }, 50);",
    "self-handled.js": "self.addEventListener('error', (e) => { e.preventDefault(); postMessage('self-err:' + e.message); }); self.addEventListener('unhandledrejection', (e) => { e.preventDefault(); postMessage('self-rej:' + e.reason); }); Promise.reject('oops'); setTimeout(() => { throw new Error('caught-inside'); }, 10);",
  });

  test("unhandled worker throw always fails on the spawn act itself across 3 trials", async () => {
    for (let i = 0; i < 3; i++) {
      const h = harness(host);
      await h.open({ seed: 7n });
      const r1 = await h.act("globalThis.bw = new Worker('/bad.js'); 'spawned'");
      expect(r1.ok).toBe(false);
      if (!r1.ok) {
        expect(r1.error.kind).toBe("defect");
        expect(r1.error.message).toContain("worker boom");
      }
      const r2 = await h.act("'after'");
      expect(r2.ok).toBe(true);
      await h.close();
    }
  });

  test("worker.onerror with preventDefault() handles both immediate and timer errors cleanly", async () => {
    const h = harness(host);
    await h.open({ seed: 7n });
    ok(
      await h.act(`(() => {
        window.__obs = [];
        const bw = new Worker('/bad.js');
        bw.onerror = (e) => { e.preventDefault(); window.__obs.push('bad:' + (e.error ? e.error.message : e.message)); };
        const sw = new Worker('/slow.js');
        sw.onerror = (e) => { e.preventDefault(); window.__obs.push('slow:' + (e.error ? e.error.message : e.message)); };
        return 'ok';
      })()`),
    );
    expect(await h.observe<string[]>()).toEqual(["bad:worker boom"]);
    await h.timers(EPOCH + 100n * MS);
    expect(await h.observe<string[]>()).toEqual(["bad:worker boom", "slow:slow boom"]);
    await h.close();
  });

  test("worker self error and unhandledrejection listeners run and honor preventDefault() before escalating", async () => {
    const h = harness(host);
    await h.open({ seed: 7n });
    ok(
      await h.act(`(() => {
        window.__obs = [];
        const w = new Worker('/self-handled.js');
        w.onmessage = (e) => window.__obs.push(e.data);
        w.onerror = () => window.__obs.push('escalated');
        return 'ok';
      })()`),
    );
    await h.timers(EPOCH + 50n * MS);
    const obs = await h.observe<string[]>();
    expect(obs.some((x) => x.startsWith("self-rej:oops"))).toBe(true);
    expect(obs.some((x) => x.includes("caught-inside"))).toBe(true);
    expect(obs).not.toContain("escalated");
    await h.close();
  });

  test("worker calling self.close() inside unhandledrejection does not strand topWin pendingWork on pages with child iframes", async () => {
    const closeHost = evalHost({
      "index.html": "<!doctype html><body><iframe src='/child.html'></iframe></body>",
      "child.html": "<!doctype html><body>child</body>",
      "close-on-rej.js":
        "self.addEventListener('unhandledrejection', (e) => { e.preventDefault(); self.close(); }); Promise.reject('oops');",
    });
    const h = harness(closeHost);
    await h.open({ seed: 7n });
    ok(
      await h.act(`(() => {
        window.__obs = ['spawned'];
        new Worker('/close-on-rej.js');
        return 'ok';
      })()`),
    );
    expect(await h.observe<string[]>()).toEqual(["spawned"]);
    await h.close();
  });
});

describe("Gap 8: ResizeObserver and IntersectionObserver fire without rAF", () => {
  const host = evalHost({ "index.html": "<!doctype html><body></body>" });

  test("RO and IO fire deterministically with no rAF loop", async () => {
    const run = async () => {
      const h = harness(host);
      await h.open({ seed: 7n });
      ok(
        await h.act(`(() => {
          window.__obs = [];
          const d = document.createElement('div');
          d.style.cssText = 'width:10px;height:10px;background:red';
          document.body.appendChild(d);
          const ro = new ResizeObserver((es) => window.__obs.push('ro:' + es[0].contentRect.width));
          ro.observe(d);
          const io = new IntersectionObserver((es) => window.__obs.push('io:' + es[0].isIntersecting));
          io.observe(d);
          setTimeout(() => { d.style.width = '50px'; }, 20);
          return 'go';
        })()`, EPOCH + 100n * MS),
      );
      await h.timers(EPOCH + 200n * MS);
      const log = await h.observe<string[]>();
      await h.close();
      return log;
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    expect(a).toContain("ro:10");
    expect(a).toContain("ro:50");
    expect(a).toContain("io:true");
  });

  test("ResizeObserver fires after network deliver() mutates layout before observe()", async () => {
    const h = harness(host);
    await h.open({ seed: 7n });
    const r = ok(
      await h.act(`(() => {
        window.__obs = [];
        const d = document.createElement('div');
        d.style.cssText = 'width:10px;height:10px';
        document.body.appendChild(d);
        new ResizeObserver((es) => window.__obs.push('ro:' + es[0].contentRect.width)).observe(d);
        fetch('http://server.tear.test/grow').then((res) => res.text()).then((w) => { d.style.width = w; });
        return 'sent';
      })()`),
    );
    expect(r.out.length).toBe(1);
    const conn = (r.out[0] as unknown as { conn: string }).conn;
    await h.deliver({ conn, kind: "response", status: 200, headers: { "content-type": "text/plain" }, body: { text: "88px" } });
    const obs = await h.observe<string[]>();
    expect(obs).toContain("ro:10");
    expect(obs).toContain("ro:88");
    await h.close();
  });

  test("child iframe ResizeObserver fires even when main frame has 0 observers", async () => {
    const subHost = evalHost({
      "index.html": "<!doctype html><body><iframe src='/child.html'></iframe></body>",
      "child.html":
        "<!doctype html><body><script>parent.__obs = []; const d = document.createElement('div'); d.style.cssText = 'width:12px;height:12px'; document.body.appendChild(d); new ResizeObserver((es) => parent.__obs.push('sub-ro:' + es[0].contentRect.width)).observe(d); setTimeout(() => { d.style.width = '64px'; }, 20);</script></body>",
    });
    const h = harness(subHost);
    await h.open({ seed: 7n });
    await h.timers(EPOCH + 100n * MS);
    const obs = await h.observe<string[]>();
    expect(obs).toContain("sub-ro:12");
    expect(obs).toContain("sub-ro:64");
    await h.close();
  });
});

describe("Gap 9: S2/S3 polish (mediaDevices refusal, navigator pinning, requestIdleCallback, act timer wedge)", () => {
  const host = evalHost({ "index.html": "<!doctype html><body></body>" });

  test("navigator.mediaDevices and legacy navigator.getUserMedia/webkitGetUserMedia fail loudly as unhooked-time", async () => {
    await expectUnhookedTime(
      host,
      "navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => 'caught')",
      "getUserMedia",
    );
    await expectUnhookedTime(
      host,
      "navigator.mediaDevices.getDisplayMedia({ video: true }).catch(() => 'caught')",
      "getDisplayMedia",
    );
    await expectUnhookedTime(
      host,
      "if (navigator.getUserMedia) navigator.getUserMedia({ audio: true }, () => {}, () => {}); else navigator.webkitGetUserMedia({ audio: true }, () => {}, () => {});",
      "getUserMedia",
    );
  });

  test("navigator.connection, deviceMemory, and storage.estimate are pinned deterministically", async () => {
    const h = harness(host);
    await h.open({ seed: 7n });
    const r = ok(
      await h.act(`(async () => {
        const est = await navigator.storage.estimate();
        const conn = navigator.connection;
        return {
          deviceMemory: navigator.deviceMemory,
          effectiveType: conn ? conn.effectiveType : null,
          downlink: conn ? conn.downlink : null,
          rtt: conn ? conn.rtt : null,
          saveData: conn ? conn.saveData : null,
          quota: est.quota,
        };
      })()`),
    );
    await h.close();
    expect(r.result).toEqual({
      deviceMemory: 8,
      effectiveType: "4g",
      downlink: 10,
      rtt: 50,
      saveData: false,
      quota: 1073741824,
    });
  });

  test("requestIdleCallback is tracked in nextTimerNs and cancelIdleCallback cancels it", async () => {
    const h = harness(host);
    await h.open({ seed: 7n });
    const r = ok(
      await h.act(`(() => {
        window.__obs = [];
        requestIdleCallback((dl) => window.__obs.push(['a', Date.now() - 1767225600000, dl.didTimeout, dl.timeRemaining()]));
        const id2 = requestIdleCallback(() => window.__obs.push(['cancelled']));
        cancelIdleCallback(id2);
        return 'ok';
      })()`, EPOCH + 100n * MS),
    );
    expect(r.nextTimerNs).toBe(EPOCH + 101n * MS);
    await h.timers(EPOCH + 101n * MS);
    expect(await h.observe<unknown[]>()).toEqual([["a", 101, false, 50]]);
    await h.close();
  });

  test("act awaiting setTimeout(0) or requestAnimationFrame fails cleanly instead of hanging 30s", async () => {
    const h = harness(host);
    await h.open({ seed: 7n });
    const t0 = Date.now();
    const r1 = await h.act("new Promise((r) => setTimeout(r, 0))");
    const dt1 = Date.now() - t0;
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.error.kind).toBe("defect");
      expect(r1.error.message).toContain("Don't await setTimeout or requestAnimationFrame");
    }
    expect(dt1).toBeLessThan(10_000);
    await h.close();

    const h2 = harness(host);
    await h2.open({ seed: 7n });
    const t1 = Date.now();
    const r2 = await h2.act("new Promise((r) => requestAnimationFrame(r))");
    const dt2 = Date.now() - t1;
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.error.kind).toBe("defect");
      expect(r2.error.message).toContain("Don't await setTimeout or requestAnimationFrame");
    }
    expect(dt2).toBeLessThan(10_000);
    await h2.close();

    const wedgedStartHost = browser<void, null, null>({
      html: "<!doctype html><body></body>",
      start: (page) => page.evaluate(() => new Promise<void>((r) => { setTimeout(r, 0); })),
    });
    const h3 = harness(wedgedStartHost);
    let startErr = "";
    try {
      await h3.open({ seed: 7n });
    } catch (e) {
      startErr = e instanceof Error ? e.message : String(e);
    }
    expect(startErr).toContain("start on web");
    expect(startErr).toContain("Don't await setTimeout or requestAnimationFrame");
  }, 25_000);
});

describe("R3 final: subframe/popup rAF, cross-realm getRandomValues, geolocation refusal", () => {
  const subRafHtml =
    "<!doctype html><body><script>const sink = window.opener || window.parent; sink.__obs = sink.__obs || []; requestAnimationFrame((t) => { sink.__obs.push(['r1', Math.round(t)]); requestAnimationFrame((t2) => sink.__obs.push(['r2', Math.round(t2)])); });</script></body>";

  test("<iframe src='/sub-raf.html'> calling requestAnimationFrame fires deterministically without hanging", async () => {
    const subHost = evalHost({
      "index.html": "<!doctype html><body><script>window.__obs = [];</script></body>",
      "sub-raf.html": subRafHtml,
    });
    const run = async () => {
      const h = harness(subHost);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act(
          "new Promise((res) => { const f = document.createElement('iframe'); f.onload = () => res('loaded'); f.src = '/sub-raf.html'; document.body.appendChild(f); })",
          EPOCH + 100n * MS,
        ),
      );
      expect(r.nextTimerNs).toBe(EPOCH + 116n * MS);
      await h.timers(EPOCH + 116n * MS);
      const after1 = await h.observe<unknown[]>();
      const t2 = await h.timers(EPOCH + 132n * MS);
      expect(t2.nextTimerNs).toBeNull();
      const after2 = await h.observe<unknown[]>();
      await h.close();
      return { after1, after2 };
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    expect(a.after1).toEqual([["r1", 116]]);
    expect(a.after2).toEqual([
      ["r1", 116],
      ["r2", 132],
    ]);
  });

  test("window.open('/sub-raf.html') popup calling requestAnimationFrame fires deterministically without hanging", async () => {
    const popHost = evalHost({
      "index.html": "<!doctype html><body><script>window.__obs = [];</script></body>",
      "sub-raf.html": subRafHtml,
    });
    const run = async () => {
      const h = harness(popHost);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act(
          "new Promise((res) => { window.__pop = window.open('/sub-raf.html'); window.__pop.addEventListener('load', () => res('loaded')); })",
          EPOCH + 100n * MS,
        ),
      );
      expect(r.nextTimerNs).toBe(EPOCH + 116n * MS);
      await h.timers(EPOCH + 116n * MS);
      const after1 = await h.observe<unknown[]>();
      const t2 = await h.timers(EPOCH + 132n * MS);
      expect(t2.nextTimerNs).toBeNull();
      const after2 = await h.observe<unknown[]>();
      await h.close();
      return { after1, after2 };
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    expect(a.after1).toEqual([["r1", 116]]);
    expect(a.after2).toEqual([
      ["r1", 116],
      ["r2", 132],
    ]);
  });

  test("interleaved setTimeout + rAF causal order (108 -> 116 -> 120 -> 124) in subframe, window.open popup, and target=_blank noopener popup", async () => {
    const interleavedHtml =
      "<!doctype html><body><script>const push = (x) => { const a = JSON.parse(localStorage.getItem('iv') || '[]'); a.push(x); localStorage.setItem('iv', JSON.stringify(a)); }; push(['boot', Math.round(Date.now() - 1767225600000)]); setTimeout(() => { push(['t1', Math.round(Date.now() - 1767225600000)]); requestAnimationFrame((t) => push(['r2', Math.round(t)])); }, 8); requestAnimationFrame((t) => push(['r1', Math.round(t)])); setTimeout(() => push(['t2', Math.round(Date.now() - 1767225600000)]), 20);</script></body>";
    const host = browser<void, "iframe" | "popup" | "blank", unknown[]>({
      files: {
        "index.html": "<!doctype html><body></body>",
        "interleaved.html": interleavedHtml,
      },
      act: async (page, mode) => {
        if (mode === "iframe") {
          await page.evaluate(
            "new Promise((res) => { const f = document.createElement('iframe'); f.onload = () => res(); f.src = '/interleaved.html'; document.body.appendChild(f); })",
          );
        } else if (mode === "popup") {
          await page.evaluate(
            "new Promise((res) => { const pop = window.open('/interleaved.html'); pop.addEventListener('load', () => res()); })",
          );
        } else {
          const [popup] = await Promise.all([
            page.context().waitForEvent("page"),
            page.evaluate(
              "(() => { const a = document.createElement('a'); a.href = '/interleaved.html'; a.target = '_blank'; document.body.appendChild(a); a.click(); })()",
            ),
          ]);
          await popup.waitForLoadState("load");
        }
      },
      observe: (page) => page.evaluate("JSON.parse(localStorage.getItem('iv') || '[]')") as Promise<unknown[]>,
    });
    const expected = [
      ["boot", 100],
      ["t1", 108],
      ["r1", 116],
      ["t2", 120],
      ["r2", 124],
    ];
    for (const mode of ["iframe", "popup", "blank"] as const) {
      const h = harness(host);
      await h.open({ seed: 7n });
      ok(await h.act(mode, EPOCH + 100n * MS));
      await h.timers(EPOCH + 150n * MS);
      expect(await h.observe<unknown[]>()).toEqual(expected);
      await h.close();
    }
  });

  test("observe() with recordDir set before timers() does not fire a popup due rAF", async () => {
    const popHost = evalHost({
      "index.html": "<!doctype html><body><script>window.__obs = [];</script></body>",
      "sub-raf.html": subRafHtml,
    });
    const recordDir = mkdtempSync(join(tmpdir(), "tear-r3-rec-"));
    const h = harness(popHost);
    try {
      await h.open({ seed: 7n, recordDir });
      ok(
        await h.act(
          "new Promise((res) => { window.__pop = window.open('/sub-raf.html'); window.__pop.addEventListener('load', () => res('loaded')); })",
          EPOCH + 100n * MS,
        ),
      );
      // Advance harness clock past the popup rAF due time (116ms) without delivering timers yet.
      h.now = EPOCH + 120n * MS;
      expect(await h.observe<unknown[]>()).toEqual([]);
      await h.timers(EPOCH + 120n * MS);
      expect(await h.observe<unknown[]>()).toEqual([["r1", 116]]);
    } finally {
      await h.close();
      rmSync(recordDir, { recursive: true, force: true });
    }
  });

  test("crypto.getRandomValues accepts cross-realm integer TypedArrays in both directions and rejects non-integer/oversized/forged views", async () => {
    const xHost = evalHost({
      "index.html": "<!doctype html><body><iframe src='/child.html'></iframe></body>",
      "child.html": "<!doctype html><body>child</body>",
    });
    const run = async () => {
      const h = harness(xHost);
      await h.open({ seed: 7n });
      const r = ok(
        await h.act(`(() => {
          const cw = document.querySelector('iframe').contentWindow;
          const childU8 = cw.Uint8Array.from([0, 0, 0, 0]);
          const ret1 = crypto.getRandomValues(childU8);
          const parentU16 = new Uint16Array(2);
          const ret2 = cw.crypto.getRandomValues(parentU16);
          const childBig = new cw.BigUint64Array(1);
          crypto.getRandomValues(childBig);
          const errs = [];
          const forgedObj = { [Symbol.toStringTag]: "Uint8Array", byteLength: 4 };
          const forgedDv = new cw.DataView(new cw.ArrayBuffer(4));
          Object.defineProperty(forgedDv, Symbol.toStringTag, { value: "Uint8Array" });
          for (const bad of [
            new cw.Float32Array(2),
            new cw.Float64Array(2),
            new cw.DataView(new cw.ArrayBuffer(4)),
            new cw.Uint8Array(65537),
            forgedObj,
            forgedDv,
          ]) {
            try { crypto.getRandomValues(bad); errs.push("ok"); } catch (e) { errs.push(e.name); }
          }
          return {
            same1: ret1 === childU8,
            childU8: Array.from(childU8),
            same2: ret2 === parentU16,
            parentU16: Array.from(parentU16),
            childBig: childBig[0].toString(),
            errs,
          };
        })()`),
      );
      await h.close();
      return r.result as Record<string, unknown>;
    };
    const a = await run();
    const b = await run();
    expect(a).toEqual(b);
    expect(a["same1"]).toBe(true);
    expect(a["same2"]).toBe(true);
    expect((a["childU8"] as number[]).some((x) => x !== 0)).toBe(true);
    expect((a["parentU16"] as number[]).some((x) => x !== 0)).toBe(true);
    expect(a["errs"]).toEqual([
      "TypeMismatchError",
      "TypeMismatchError",
      "TypeMismatchError",
      "QuotaExceededError",
      "TypeMismatchError",
      "TypeMismatchError",
    ]);
  });

  test("navigator.geolocation.getCurrentPosition and watchPosition fail loudly as unhooked-time", async () => {
    const geoHost = evalHost({ "index.html": "<!doctype html><body></body>" });
    await expectUnhookedTime(
      geoHost,
      "navigator.geolocation.getCurrentPosition(() => {}, () => {}); 'called'",
      "geolocation.getCurrentPosition",
    );
    await expectUnhookedTime(
      geoHost,
      "navigator.geolocation.watchPosition(() => {}, () => {}); 'called'",
      "geolocation.watchPosition",
    );
  });
});
