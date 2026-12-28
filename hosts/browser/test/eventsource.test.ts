/**
 * How EventSource reads its stream: line ends cut between chunks, empty fields, `retry`, and which
 * responses it refuses. The expected values are what plain Chromium logs for the same stream.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { MS, harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const host = () =>
  browser<void, string, string[]>({
    html: "<!doctype html><script>window.log = []; window.S = 'http://server.tear.test';</script>",
    act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
  });

const OPEN = `window.es = new EventSource(S + '/e'); es.onopen = () => log.push('open'); es.onerror = () => log.push('error ' + es.readyState);
  es.onmessage = (e) => log.push('message ' + JSON.stringify(e.data) + ' ' + e.lastEventId); es.addEventListener('x', (e) => log.push('x ' + e.data));`;

/** What the page logs for a stream that came in `chunks`. */
async function stream(chunks: string[], contentType = "text/event-stream"): Promise<string[]> {
  const h = harness(host());
  await h.open();
  await h.act(OPEN);
  await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": contentType }, stream: true });
  for (const text of chunks) await h.deliver({ conn: "web/0", kind: "chunk", body: { text } });
  const log = await h.observe<string[]>();
  await h.close();
  return log;
}

describe("EventSource", () => {
  test("a CRLF cut between two chunks is one line end", async () => {
    expect(await stream(["data: a\r", "\ndata: b\r\n\r\n"])).toEqual(["open", 'message "a\\nb" ']);
    expect(await stream(["data: a\r", "\n", "\r", "\n", "data: b\r\r", "\n", "data: c\n\n"])).toEqual(["open", 'message "a" ', 'message "b" ', 'message "c" ']);
  });

  test("an empty event name means message", async () => {
    expect(await stream(["event:\ndata: a\n\n", "event: x\ndata: b\n\n", "data: c\n\n"])).toEqual(["open", 'message "a" ', "x b", 'message "c" ']);
  });

  test("retry counts as soon as its line has come", async () => {
    const h = harness(host());
    await h.open();
    await h.act(OPEN);
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true });
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "retry: 50\n" } });
    const r = await h.deliver({ conn: "web/0", kind: "end" });
    expect(r.nextTimerNs).toBe(h.now + 50n * MS);
    await h.close();
  });

  test("an event cut off by the end of the stream is dropped", async () => {
    const h = harness(host());
    await h.open();
    await h.act(OPEN);
    const head = { kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true } as const;
    await h.deliver({ conn: "web/0", ...head });
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "id: 1\ndata: a\n\nid: 2\nevent: x\ndata: b\r" } });
    await h.deliver({ conn: "web/0", kind: "end" });
    const again = await h.timers(h.now + 3000n * MS);
    expect(again.out).toEqual([expect.objectContaining({ headers: expect.objectContaining({ "last-event-id": "1" }) })]);
    await h.deliver({ conn: "web/1", ...head });
    await h.deliver({ conn: "web/1", kind: "chunk", body: { text: "\ndata: c\n\n" } });
    expect(await h.observe<string[]>()).toEqual(["open", 'message "a" 1', "error 0", "open", 'message "c" 1']);
    await h.close();
  });

  for (const [contentType, ok] of [
    ["Text/Event-Stream; charset=utf-8", true],
    ['text/event-stream;charset="UTF-8"', true],
    ["text/event-stream; charset=latin1", false],
    ["text/event-stream-x", false],
    ["application/json; profile=text/event-stream", false],
    ["text/event-stream; charset=", true],
    ["text/event-stream; charset=; charset=latin1", false],
    ['text/event-stream; charset=""; charset=latin1', true],
    ['text/event-stream; foo="a; charset=latin1"', true],
    [String.raw`text/event-stream; charset="utf\-8"`, true],
    ["text/event-stream; charset = latin1", true],
    ["text/event-stream; charset= latin1", false],
    ['text/event-stream; charset=utf-8"', false],
    ["text/event-stream; charset=utf-8 junk", false],
    ["text/plain, text/event-stream", true],
    ["text/event-stream, text/plain", false],
    ["text/event-stream; charset=latin1, text/event-stream", false],
  ] as const) {
    test(`a response of ${contentType} is ${ok ? "read" : "refused"}`, async () => {
      expect(await stream(ok ? ["data: a\n\n"] : [], contentType)).toEqual(ok ? ["open", 'message "a" '] : ["error 2"]);
    });
  }
});
