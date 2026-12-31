/**
 * The parts of WebSocket a page can see without a frame: what the constructor, send() and close()
 * refuse, binaryType, bufferedAmount, and the states of a close; and the text it sends when a string
 * is cut inside an emoji. The expected values are what plain Chromium logs for the same script, and
 * what a real server gets from it.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { type Harness, harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const host = () =>
  browser<void, string, unknown[]>({
    html: `<!doctype html><script>
      window.log = []; window.URL_ = 'ws://server.tear.test/ws';
      window.t = (f) => { try { f(); return 'ok'; } catch (e) { return e.name; } };
    </script>`,
    act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { log: unknown[] }).log),
  });

async function run(code: string, then: (h: Harness) => Promise<unknown> = async () => {}): Promise<unknown[]> {
  const h = harness(host());
  await h.open();
  const r = await h.act(code);
  if (!r.ok) throw new Error(r.error.message);
  await then(h);
  const log = await h.observe<unknown[]>();
  await h.close();
  return log;
}

const OPEN = "window.ws = new WebSocket(URL_); ws.onerror = () => log.push('error ' + ws.readyState); ws.onclose = (e) => log.push('close ' + e.code + ' ' + ws.readyState);";
const accepted = (code: string) => async (h: Harness) => {
  await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: null });
  const r = await h.act(code);
  if (!r.ok) throw new Error(r.error.message);
};

describe("new WebSocket()", () => {
  test("needs a URL", async () => {
    expect(await run("log.push(t(() => new WebSocket()));", async (h) => expect(h.sent).toEqual([]))).toEqual(["TypeError"]);
  });

  test("invalid subprotocol with a lone surrogate throws cleanly without breaking protocol encoding", async () => {
    const log = await run("try { new WebSocket(URL_, ['\\ud800']); } catch (e) { log.push(e.name, e.message.isWellFormed()); }", async (h) => expect(h.sent).toEqual([]));
    expect(log).toEqual(["SyntaxError", true]);
    const h = harness(host());
    await h.open();
    const opened = await h.act("window.ws = new WebSocket(URL_); ws.onopen = () => { new WebSocket(URL_, ['\\ud800']); };");
    expect(opened.ok).toBe(true);
    const r = await h.deliverRaw({ conn: "web/0", kind: "ws-accept", protocol: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("\uFFFD");
    await h.close();
  });

  test("refuses invalid URLs, fragments and protocols", async () => {
    const log = await run(`for (const f of [
      () => new WebSocket('http://['), () => new WebSocket('ftp://server.tear.test/'), () => new WebSocket(URL_ + '#a'), () => new WebSocket(URL_ + '#'), () => new WebSocket('#'),
      () => new WebSocket(URL_, ''), () => new WebSocket(URL_, 'a b'), () => new WebSocket(URL_, ['a,b']), () => new WebSocket(URL_, ['a', 'a']),
    ]) log.push(t(f));`, async (h) => expect(h.sent).toEqual([]));
    expect(log).toEqual(Array(9).fill("SyntaxError"));
  });

  test("offers the protocols it is given", async () => {
    await run("new WebSocket(URL_, ['graphql-ws', 'A', 'a']); new WebSocket(URL_, 'chat.v1'); new WebSocket(URL_, new Set(['x', 'y'])); new WebSocket(URL_, { toString: () => 'z' });", async (h) => {
      expect(h.sent.map((m) => (m as unknown as { protocols: string[] }).protocols)).toEqual([["graphql-ws", "A", "a"], ["chat.v1"], ["x", "y"], ["z"]]);
    });
  });
});

test("a response instead of the handshake's accept fails the connection, and a streamed one is cut", async () => {
  const refuse = (more: object) => async (h: Harness) => {
    const r = await h.deliver({ conn: "web/0", kind: "response", status: 401, headers: {}, ...more } as never);
    expect(r.out).toEqual("stream" in more ? [expect.objectContaining({ conn: "web/0", kind: "reset" })] : []);
  };
  expect(await run(OPEN, refuse({ body: { text: "no" } }))).toEqual(["error 3", "close 1006 3"]);
  expect(await run(OPEN, refuse({ stream: true }))).toEqual(["error 3", "close 1006 3"]);
});

test("binaryType ignores values it doesn't know", async () => {
  expect(await run(`${OPEN} log.push(ws.binaryType); ws.binaryType = { toString: () => 'arraybuffer' }; ws.binaryType = 'nodebuffer'; log.push(ws.binaryType);
    ws.onmessage = (e) => log.push(e.data instanceof ArrayBuffer);`, async (h) => {
    await h.deliver({ conn: "web/0", kind: "ws-accept", protocol: null });
    await h.deliver({ conn: "web/0", kind: "ws-message", body: { bytes: "AQI=" } });
  })).toEqual(["blob", "arraybuffer", true]);
});

describe("send()", () => {
  test("needs an argument, whatever the socket's state", async () => {
    const send = "log.push(ws.readyState, t(() => ws.send()));";
    const log = await run(`window.ws = new WebSocket(URL_); ${send}`, async (h) => {
      await accepted(`${send} ws.close(); ${send}`)(h);
      await h.deliver({ conn: "web/0", kind: "ws-close", code: 1005, reason: "" });
      await h.act(`${send} log.push(ws.bufferedAmount);`);
      expect(h.sent.map((m) => m.kind)).toEqual(["ws-open", "ws-close"]);
    });
    expect(log).toEqual([0, "TypeError", 1, "TypeError", 2, "TypeError", 3, "TypeError", 0]);
  });

  test("sends U+FFFD for half of a surrogate pair", async () => {
    await run(OPEN, async (h) => {
      await accepted("const orig = String.prototype.toWellFormed; String.prototype.toWellFormed = () => '\\ud800'; try { for (const d of ['hi 👋'.slice(0, 4), '👋'.slice(1) + '!', '👋', { toString: () => '\\ud83d' }]) ws.send(d); } finally { String.prototype.toWellFormed = orig; }")(h);
      expect(h.sent.slice(1).map((m) => (m as unknown as { body: unknown }).body)).toEqual([{ text: "hi \uFFFD" }, { text: "\uFFFD!" }, { text: "👋" }, { text: "\uFFFD" }]);
    });
  });
});

describe("close()", () => {
  test("needs a code with a reason, and cuts the code to an integer", async () => {
    const log = await run(OPEN, async (h) => {
      await accepted("log.push(t(() => ws.close(undefined, 'x')), t(() => ws.close(undefined, '')), t(() => ws.close(null)), t(() => ws.close('nope')), ws.readyState, t(() => ws.close(3000.7, 'x')), ws.readyState);")(h);
      expect(h.sent.at(-1)).toMatchObject({ kind: "ws-close", code: 3000, reason: "x" });
    });
    expect(log).toEqual(["InvalidAccessError", "InvalidAccessError", "InvalidAccessError", "InvalidAccessError", 1, "ok", 2]);
  });

  test("sends U+FFFD for half of a surrogate pair in the reason, which counts as 3 of its 123 bytes", async () => {
    const log = await run(OPEN, async (h) => {
      await accepted("log.push(t(() => ws.close(1000, '\\ud83d'.repeat(42))), t(() => ws.close(1000, '\\ud83d'.repeat(41))));")(h);
      expect(h.sent.at(-1)).toMatchObject({ kind: "ws-close", code: 1000, reason: "\uFFFD".repeat(41) });
    });
    expect(log).toEqual(["SyntaxError", "ok"]);
  });

  test("while connecting, the socket is closing until its error and close events", async () => {
    expect(await run(`${OPEN} ws.close(); log.push(ws.readyState);`)).toEqual([2, "error 3", "close 1006 3"]);
  });

  test("what is sent afterwards stays in bufferedAmount", async () => {
    const log = await run(OPEN, async (h) => {
      await accepted("ws.close(); for (const d of ['é', new Uint8Array(4), new Blob(['ab'])]) { ws.send(d); log.push(ws.bufferedAmount); }")(h);
      expect(h.sent.map((m) => m.kind)).toEqual(["ws-open", "ws-close"]);
    });
    expect(log).toEqual([2, 6, 8]);
  });
});
