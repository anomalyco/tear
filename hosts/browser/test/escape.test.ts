/**
 * Gate-4 escape boundaries:
 * - Workers and SharedWorkers run inside deterministic hidden-iframe realms (DetWorker /
 *   DetSharedWorker), so their network calls still go through tear's switch and external fetches
 *   fail loudly as `unhooked-traffic`.
 * - Unvirtualizable hardware / UDP / side-channel APIs (RTCPeerConnection, WebTransport,
 *   navigator.sendBeacon) fail loudly as `unhooked-traffic`. WebGPU is the exception: probing
 *   `navigator.gpu` is read-only feature detection, so by default the page sees a GPU-less
 *   machine (`requestAdapter()` resolves null) and only `webgpu: "refuse"` fails loudly.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { type BrowserOptions, browser, closeSharedBrowser } from "../src/index.ts";
import { harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const host = browser<void, string, string[]>({
  files: {
    "index.html": "<!doctype html><script>window.log = [];</script>",
    "w.js": "postMessage(Date.now()); fetch('https://example.com/', { mode: 'no-cors' }).then(() => postMessage('escaped'));",
  },
  act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
});

/** `typeof navigator.serviceWorker` on the default host (absent off secure contexts). */
async function serviceWorkerKind(): Promise<string> {
  const h = harness(host);
  await h.open();
  await h.act("log.push(typeof navigator.serviceWorker);");
  const [kind] = await h.observe<string[]>();
  await h.close();
  return kind ?? "undefined";
}

async function refused(code: string, api: string): Promise<void> {
  const h = harness(host);
  await h.open();
  const r = await h.act(code);
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.error.kind).toBe("unhooked-traffic");
    expect(r.error.message).toContain(api);
  }
  await h.close();
}

describe("workers inside sandbox", () => {
  test("external fetch inside DetWorker fails as unhooked-traffic", () =>
    refused("new Worker('/w.js');", "https://example.com/"));
  test("external fetch inside DetSharedWorker fails as unhooked-traffic", () =>
    refused("new SharedWorker('/w.js');", "https://example.com/"));
  test("external fetch inside a blob: DetSharedWorker fails as unhooked-traffic too", () =>
    refused(`new SharedWorker(URL.createObjectURL(new Blob(['fetch("https://example.com/")'], { type: 'text/javascript' })));`, "https://example.com/"));
  test("navigator.serviceWorker.register fails loudly as unhooked-traffic (no unshimmed BoringSSL leak)", async () => {
    const h = harness(host);
    await h.open();
    await h.act("log.push(String(window.isSecureContext), typeof navigator.serviceWorker);");
    const [sec, kind] = await h.observe<string[]>();
    await h.close();
    expect(sec).toBe("true");
    if (kind !== "undefined") {
      await refused("navigator.serviceWorker.register('/w.js').catch((e) => log.push(e.name));", "serviceWorker");
      // The prototype is not a bypass around the instance refusal.
      await refused(
        "ServiceWorkerContainer.prototype.register.call(navigator.serviceWorker, '/w.js').catch((e) => log.push(e.name));",
        "serviceWorker",
      );
    }
  });
  test("serviceWorkers: \"stub\" rejects register plainly, with no escape, for best-effort PWA shells", async () => {
    if ((await serviceWorkerKind()) === "undefined") return;
    const stubHost = browser<void, string, string[]>({
      files: { "index.html": "<!doctype html><script>window.log = [];</script>" },
      serviceWorkers: "stub",
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
    });
    const h = harness(stubHost);
    await h.open();
    const r = await h.act(
      "navigator.serviceWorker.register('/sw.js').catch((e) => log.push(e.name));" +
        "ServiceWorkerContainer.prototype.register.call(navigator.serviceWorker, '/sw.js').catch((e) => log.push(e.name));",
    );
    expect(r.ok).toBe(true);
    expect(await h.observe<string[]>()).toEqual(["SecurityError", "SecurityError"]);
    await h.close();
  });
  test("registering at page load (#73): \"block\" fails open(), \"stub\" opens with a caught SecurityError", async () => {
    if ((await serviceWorkerKind()) === "undefined") return;
    // The #73 shape: an inline script registers before any step runs, catching the rejection.
    const page =
      "<!doctype html><script>window.log = [];" +
      "navigator.serviceWorker.register('/sw.js').catch((e) => log.push(e.name));</script>";
    const opts: BrowserOptions<void, string, string[]> = {
      files: { "index.html": page },
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
    };
    // Default "block": the escape is recorded during load, so open() itself fails — and the
    // message says registration is blocked, not that traffic escaped.
    let err: unknown;
    try {
      await harness(browser<void, string, string[]>(opts)).open();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain("unhooked-traffic");
    expect(message).toContain("service worker runs on an unvirtualized OS thread");
    expect(message).not.toContain("escapes tear's network");
    // "stub": the same page opens fine and sees the caught SecurityError.
    const h = harness(browser<void, string, string[]>({ ...opts, serviceWorkers: "stub" }));
    await h.open();
    expect(await h.observe<string[]>()).toEqual(["SecurityError"]);
    await h.close();
  });
});

/** Whether the page has `api` at all (some are only on secure contexts, some were removed). */
async function present(api: string): Promise<boolean> {
  const h = harness(host);
  await h.open();
  await h.act(`log.push(typeof window[${JSON.stringify(api)}]);`);
  const [kind] = await h.observe<string[]>();
  await h.close();
  return kind !== "undefined";
}

describe("UDP peers, sendBeacon, and WebGPU", () => {
  test("new RTCPeerConnection fails as unhooked-traffic", () =>
    refused("try { new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.example.com:3478' }] }); } catch (e) { log.push(e.name); }", "RTCPeerConnection"));
  test("a peer connection's refusal names its ICE servers, never 'undefined'", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act("try { new RTCPeerConnection({ iceServers: [{}, { url: 'stun:old.example.com' }, { urls: ['turn:t.example.com'], username: 'u', credential: 'secret' }] }); } catch (e) { log.push(e.name); }");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toContain("RTCPeerConnection to stun:old.example.com, turn:t.example.com escapes");
      expect(r.error.message).not.toContain("undefined");
      expect(r.error.message).not.toContain("secret");
    }
    await h.close();
    await refused("try { new RTCPeerConnection({ iceServers: [{}] }); } catch (e) { log.push(e.name); }", "RTCPeerConnection to peers over UDP");
  });
  test("webkitRTCPeerConnection and WebTransport fail as unhooked-traffic where present", async () => {
    for (const api of ["webkitRTCPeerConnection", "WebTransport"]) {
      if (await present(api)) await refused(`try { new ${api}('https://example.com/wt'); } catch (e) { log.push(e.name); }`, api);
    }
  });
  test("navigator.sendBeacon fails as unhooked-traffic", () =>
    refused("navigator.sendBeacon('https://example.com/beacon', 'x');", "navigator.sendBeacon"));
  test("navigator.gpu probing sees a GPU-less machine by default", async () => {
    const h = harness(host);
    await h.open();
    const r = await h.act(
      "log.push(String('gpu' in navigator), navigator.gpu.getPreferredCanvasFormat(), String(navigator.gpu.wgslLanguageFeatures.size)); navigator.gpu.requestAdapter().then((a) => log.push(String(a)));",
    );
    expect(r.ok).toBe(true);
    const log = await h.observe<string[]>();
    await h.close();
    expect(log).toEqual(["true", "rgba8unorm", "0", "null"]);
  });
  test('webgpu: "absent" removes navigator.gpu', async () => {
    const absent = browser<void, string, string[]>({
      files: { "index.html": "<!doctype html><script>window.log = [];</script>" },
      webgpu: "absent",
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
    });
    const h = harness(absent);
    await h.open();
    await h.act("log.push(String('gpu' in navigator), String(navigator.gpu));");
    const log = await h.observe<string[]>();
    await h.close();
    expect(log).toEqual(["false", "undefined"]);
  });
  test('webgpu: "refuse" fails navigator.gpu access as webgpu-refused', async () => {
    const refuse = browser<void, string, string[]>({
      files: { "index.html": "<!doctype html><script>window.log = [];</script>" },
      webgpu: "refuse",
      act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
    });
    const h = harness(refuse);
    await h.open();
    const r = await h.act("try { void navigator.gpu; } catch (e) { log.push(e.name); }");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("webgpu-refused");
      expect(r.error.message).toContain('the page used WebGPU (navigator.gpu), which webgpu: "refuse" refuses');
      expect(r.error.message).not.toContain("escapes tear's network");
    }
    await h.close();
  });
});
