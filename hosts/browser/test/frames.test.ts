/**
 * Subframes and popups run tear's shim too: their switch traffic gets its replies and their timers
 * fire on tear's clock, as the top-level document's do.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const EMBED = `<!doctype html><script>
const sink = window.opener || window.parent;
window.go = () => {
  fetch("http://server.tear.test/from-frame").then((r) => r.text()).then(
    (t) => sink.log.push("frame fetch " + t + " at " + (Date.now() - 1767225600000)),
    (e) => sink.log.push("frame fetch failed " + e.message),
  );
  setTimeout(() => sink.log.push("frame timer " + (Date.now() - 1767225600000)), 100);
};
</script>`;

// Logs, as it loads, its T and a UUID from its randomness, and arms a timer.
const PROBE = `<!doctype html><script>
const sink = window.opener || window.parent;
const name = new URLSearchParams(location.search).get("n");
sink.log.push(name + " boot " + (Date.now() - 1767225600000) + " " + crypto.randomUUID());
setTimeout(() => sink.log.push(name + " timer " + (Date.now() - 1767225600000)), 100);
</script>`;

// Asks the server for a token, hands it to its opener and closes, as an OAuth popup does.
const OAUTH = `<!doctype html><script>
fetch("http://server.tear.test/token").then((r) => r.text()).then((t) => { window.opener.postMessage("token " + t, "*"); window.close(); });
</script>`;

const files = { "embed.html": EMBED, "probe.html": PROBE, "oauth.html": OAUTH };

const host = browser<void, string, string[]>({
  files: { ...files, "index.html": "<!doctype html><script>window.log = [];</script><iframe src='/embed.html'></iframe>" },
  act: (page, code) => page.evaluate((c) => (0, eval)(c) as unknown, code).then(() => undefined),
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
});

/** A page with no frames of its own. */
const bare = browser<void, string, string[]>({
  files: { ...files, "index.html": "<!doctype html><script>window.log = ['main boot ' + (Date.now() - 1767225600000) + ' ' + crypto.randomUUID()];</script>" },
  act: (page, code) => page.evaluate((c) => (0, eval)(c) as unknown, code).then(() => undefined),
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
});

const OPEN_POPUP = (url: string) => `new Promise((resolve) => { window.pop = window.open('${url}'); pop.addEventListener('load', () => resolve()); })`;
const ADD_IFRAME = (url: string) => `new Promise((resolve) => { const f = document.createElement('iframe'); f.onload = () => resolve(); f.src = '${url}'; document.body.append(f); })`;
const reset = (conn: string) => expect.objectContaining({ conn, kind: "reset", reason: "navigated" });

describe("subframes and popups", () => {
  test("an <iframe>'s fetch through the switch gets its reply, and its setTimeout fires on T", async () => {
    const h = harness(host);
    await h.open();
    const r = ok(await h.act("void frames[0].go()"));
    expect(r.out).toEqual([expect.objectContaining({ conn: "web/0", to: "server", kind: "request", url: "http://server.tear.test/from-frame" })]);
    expect(r.nextTimerNs).toBe(EPOCH + 100n * MS);
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/plain" }, body: { text: "hi" } });
    expect(await h.observe<string[]>()).toEqual(["frame fetch hi at 0"]);
    const t = await h.timers(EPOCH + 100n * MS);
    expect(t.nextTimerNs).toBeNull();
    expect(await h.observe<string[]>()).toEqual(["frame fetch hi at 0", "frame timer 100"]);
    await h.close();
  });

  test("a window.open popup's fetch gets its reply, and its setTimeout fires on T", async () => {
    const h = harness(host);
    await h.open();
    ok(await h.act("new Promise((resolve) => { window.pop = window.open('/embed.html'); pop.addEventListener('load', () => resolve()); })"));
    const r = ok(await h.act("void pop.go()"));
    expect(r.out).toEqual([expect.objectContaining({ conn: "web/0", to: "server", kind: "request", url: "http://server.tear.test/from-frame" })]);
    expect(r.nextTimerNs).toBe(EPOCH + 100n * MS);
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/plain" }, body: { text: "hi" } });
    expect(await h.observe<string[]>()).toEqual(["frame fetch hi at 0"]);
    await h.timers(EPOCH + 100n * MS);
    expect(await h.observe<string[]>()).toEqual(["frame fetch hi at 0", "frame timer 100"]);
    await h.close();
  });

  test("an iframe and a popup opened at T start at T, and every document draws its own randomness, the same every run", async () => {
    const run = async () => {
      const h = harness(bare);
      await h.open();
      ok(await h.act(ADD_IFRAME("/probe.html?n=frame"), EPOCH + 5000n * MS));
      const r = ok(await h.act(OPEN_POPUP("/probe.html?n=pop")));
      expect(r.nextTimerNs).toBe(EPOCH + 5100n * MS);
      await h.timers(EPOCH + 5100n * MS);
      const first = await h.observe<string[]>();
      ok(await h.act("void location.reload()", EPOCH + 6000n * MS));
      const reloaded = await h.observe<string[]>();
      await h.close();
      return [...first, ...reloaded];
    };
    const log = await run();
    const uuid = (line: string) => line.split(" ")[3];
    expect(log.map((l) => l.replace(/ [0-9a-f-]{36}$/, ""))).toEqual(["main boot 0", "frame boot 5000", "pop boot 5000", "frame timer 5100", "pop timer 5100", "main boot 6000"]);
    const uuids = log.filter((l) => l.includes(" boot ")).map(uuid);
    expect(new Set(uuids).size).toBe(4);
    expect(await run()).toEqual(log);
  });

  test("closing a popup resets the connections it left open", async () => {
    const h = harness(host);
    await h.open();
    ok(await h.act(OPEN_POPUP("/embed.html")));
    expect(ok(await h.act("void pop.go()")).out).toEqual([expect.objectContaining({ conn: "web/0", kind: "request" })]);
    const r = ok(await h.act("pop.close()"));
    expect(r.out).toEqual([reset("web/0")]);
    expect(r.nextTimerNs).toBeNull();
    await h.close();
  });

  test("removing an iframe resets the connections it left open", async () => {
    const h = harness(host);
    await h.open();
    expect(ok(await h.act("void frames[0].go()")).out).toEqual([expect.objectContaining({ conn: "web/0", kind: "request" })]);
    const r = ok(await h.act("document.querySelector('iframe').remove()"));
    expect(r.out).toEqual([reset("web/0")]);
    expect(r.nextTimerNs).toBeNull();
    await h.close();
  });

  test("a subframe that navigates resets the connections its old document left open", async () => {
    const h = harness(host);
    await h.open();
    expect(ok(await h.act("void frames[0].go()")).out).toEqual([expect.objectContaining({ conn: "web/0", kind: "request" })]);
    const r = ok(await h.act("new Promise((resolve) => { const f = document.querySelector('iframe'); f.onload = () => resolve(); f.src = '/embed.html?again'; })"));
    expect(r.out).toEqual([reset("web/0")]);
    expect(r.nextTimerNs).toBeNull();
    await h.close();
  });

  test("a popup that posts to its opener and closes as its reply arrives: the opener still gets the message", async () => {
    const h = harness(bare);
    await h.open();
    const r = ok(await h.act(`addEventListener("message", (e) => log.push("got " + e.data)); ${OPEN_POPUP("/oauth.html")}`));
    expect(r.out).toEqual([expect.objectContaining({ conn: "web/0", kind: "request", url: "http://server.tear.test/token" })]);
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/plain" }, body: { text: "abc" } });
    expect((await h.observe<string[]>()).slice(1)).toEqual(["got token abc"]);
    await h.close();
  });
});
