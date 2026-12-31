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
    ["text/event-stream, */*; charset=utf-8", false],
    // A quote left open, ending in a lone backslash.
    ['text/event-stream; charset="utf-8\\', false],
    ['text/event-stream; charset="\\', false],
    ['text/event-stream; a="x, text/plain\\', true],
    ['text/event-stream; a="x; charset=latin1, text/plain\\', true],
  ] as const) {
    test(`a response of ${contentType} is ${ok ? "read" : "refused"}`, async () => {
      expect(await stream(ok ? ["data: a\n\n"] : [], contentType)).toEqual(ok ? ["open", 'message "a" '] : ["error 2"]);
    });
  }

  /** Whether the page reads a response of each type. */
  const read = async (types: string[]) => {
    const out: [string, boolean][] = [];
    for (const type of types) out.push([type, (await stream([], type))[0] === "open"]);
    return out;
  };

  test("only spaces and tabs are trimmed from a type and its charset", async () => {
    const E = "text/event-stream";
    for (const c of ["\v", "\f"]) {
      const types = [`${E}; charset=${c}utf-8`, `${E}; charset=utf-8${c}`, `${E}; charset="${c}utf-8${c}"`, `${E}; charset=${c}`, `${c}${E}`, `${E}${c}`, `text/plain,${c}${E}`];
      expect(await read(types)).toEqual(types.map((type) => [type, false]));
    }
    const types = [`\t${E} ;\tcharset= \tutf-8\t `, `${E}; charset="\t utf-8 \t"`];
    expect(await read(types)).toEqual(types.map((type) => [type, true]));
  });

  test("a charset whose bytes aren't UTF-8 counts as none", async () => {
    const charsets: [charset: string, ok: boolean][] = [
      ["\xa0utf-8", true], ["latin1\xa0", true], ['"lat\xe9in1"', true], ["\xa0; charset=latin1", true], ["latin1\xe2\x80", true],
      // The same characters as UTF-8 are part of the charset.
      ["\xc2\xa0utf-8", false], ["utf-8\xc3\xa9", false],
    ];
    const types = charsets.map(([charset, ok]) => ["text/event-stream; charset=" + charset, ok] as [string, boolean]);
    expect(await read(types.map(([type]) => type))).toEqual(types);
  });

  test("Content-Type parsing ignores page mutations to String and RegExp prototypes", async () => {
    const h = harness(host());
    await h.open();
    await h.act(`
      String.prototype.matchAll = () => { throw new Error('mutated matchAll'); };
      String.prototype.replace = () => { throw new Error('mutated replace'); };
      RegExp.prototype.exec = () => { throw new Error('mutated exec'); };
      ${OPEN}
    `);
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": 'text/event-stream; charset="utf-8"' }, stream: true });
    await h.deliver({ conn: "web/0", kind: "chunk", body: { text: "data: ok\n\n" } });
    expect(await h.observe<string[]>()).toEqual(["open", 'message "ok" ']);
    await h.close();
  });
});
