/**
 * Gate-4 escape boundaries:
 * - Workers and SharedWorkers run inside deterministic hidden-iframe realms (DetWorker /
 *   DetSharedWorker), so their network calls still go through tear's switch and external fetches
 *   fail loudly as `unhooked-traffic`.
 * - Unvirtualizable hardware / UDP / side-channel APIs (RTCPeerConnection, WebTransport,
 *   navigator.sendBeacon, WebGPU) fail loudly as `unhooked-traffic`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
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
  test("navigator.gpu (WebGPU) fails as unhooked-traffic where present", async () => {
    const h = harness(host);
    await h.open();
    await h.act("log.push(String('gpu' in navigator));");
    const [hasGpu] = await h.observe<string[]>();
    await h.close();
    if (hasGpu === "true") {
      await refused("try { void navigator.gpu; } catch (e) { log.push(e.name); }", "WebGPU");
    }
  });
});
