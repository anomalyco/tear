/**
 * XMLHttpRequest through tear's switch behaves as in Chromium: response types, events and states,
 * abort, request bodies, and local URLs. The expected values are what plain Chromium logs for the
 * same script against a real server.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { type Harness, harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const HELPERS = `
  window.log = []; window.S = 'http://server.tear.test';
  window.t = (f) => { try { return f(); } catch (e) { return e.name; } };
  window.show = (v) => v instanceof ArrayBuffer ? 'buffer ' + v.byteLength : v instanceof Blob ? 'blob ' + v.type + ' ' + v.size
    : v instanceof Document ? 'document ' + v.documentElement.outerHTML : v;
  window.trace = (x) => {
    for (const n of ['readystatechange', 'loadstart', 'progress', 'abort', 'error', 'load', 'timeout', 'loadend'])
      x.addEventListener(n, (e) => log.push(n + ' ' + x.readyState + ' ' + x.status + (n === 'readystatechange' ? '' : ' ' + e.loaded + '/' + e.total)));
  };`;

const host = () =>
  browser<void, string, unknown[]>({
    html: `<!doctype html><script>${HELPERS}</script>`,
    act: (page, code) => page.evaluate(async (c) => { await (0, eval)(c); }, code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { log: unknown[] }).log),
  });

/** Runs `code` in a fresh page; `then` can answer its request. */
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

const answer = (type: string, body: string, conn = "web/0") => (h: Harness) =>
  h.deliver({ conn, kind: "response", status: 200, headers: { "content-type": type, "content-length": String(Buffer.byteLength(body)) }, body: { text: body } });
const raw = (type: string, bytes: number[], conn = "web/0") => (h: Harness) =>
  h.deliver({ conn, kind: "response", status: 200, headers: { "content-type": type, "content-length": String(bytes.length) }, body: { bytes: Buffer.from(bytes).toString("base64") } });

describe("response types", () => {
  const get = (type: string) => `const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.responseType = '${type}';
    x.onload = () => log.push(show(x.response), t(() => x.responseText), show(t(() => x.responseXML))); x.send();`;
  const BAD = "InvalidStateError";
  const cases: [type: string, contentType: string, body: string, expected: unknown[]][] = [
    ["", "application/json", '{"a":1}', ['{"a":1}', '{"a":1}', null]],
    ["text", "text/plain", "\uFEFFhi", ["hi", "hi", BAD]],
    ["json", "application/json", '{"a":1}', [{ a: 1 }, BAD, BAD]],
    ["json", "text/html", "<p>", [null, BAD, BAD]],
    ["blob", "Text/Plain; charset=utf-8", "hello", ["blob text/plain 5", BAD, BAD]],
    ["arraybuffer", "text/plain", "hello", ["buffer 5", BAD, BAD]],
    ["document", "text/html", "<p>hi</p>", ["document <html><head></head><body><p>hi</p></body></html>", BAD, "document <html><head></head><body><p>hi</p></body></html>"]],
    ["document", "application/json", "{}", [null, BAD, null]],
    ["document", "application/xml", "<a>", [null, BAD, null]],
    ["", "text/xml", "<a><b/></a>", ["<a><b/></a>", "<a><b/></a>", "document <a><b/></a>"]],
    ["", "text/plain; charset=iso-8859-1", "é", ["Ã©", "Ã©", null]],
  ];
  for (const [type, contentType, body, expected] of cases) {
    test(`"${type}" of ${contentType} ${body}`, async () => {
      expect(await run(get(type), answer(contentType, body))).toEqual(expected);
    });
  }

  for (const [mime, expected] of [["notamime", "application/octet-stream"], ["a b/c", "application/octet-stream"], ["Image/PNG", "image/png"]] as const) {
    test(`overrideMimeType("${mime}") makes a blob of ${expected}`, async () => {
      const code = `const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.overrideMimeType('${mime}'); x.responseType = 'blob'; x.onload = () => log.push(x.response.type); x.send();`;
      expect(await run(code, answer("text/plain", "hello"))).toEqual([expected]);
    });
  }

  test("overrideMimeType() replaces the type and charset of the response", async () => {
    const code = "const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.overrideMimeType('text/plain; charset=x-user-defined'); x.onload = () => log.push([...x.responseText].map((c) => c.charCodeAt(0))); x.send();";
    expect(await run(code, answer("text/html", "é"))).toEqual([[63427, 63401]]);
  });
});

describe("byte order marks", () => {
  const TEXT = "const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.onload = () => log.push(x.responseText); x.send();";
  const DOC = "const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.responseType = 'document'; x.onload = () => log.push(show(x.response)); x.send();";
  const cases: [name: string, type: string, code: string, bytes: number[], expected: unknown[]][] = [
    ["a UTF-8 mark overrides an iso-8859-1 text charset", "text/plain; charset=iso-8859-1", TEXT, [0xef, 0xbb, 0xbf, 0x68, 0x69], ["hi"]],
    ["a UTF-8 mark overrides an iso-8859-1 document charset", "text/html; charset=iso-8859-1", DOC, [0xef, 0xbb, 0xbf, ...Buffer.from("<p>hi</p>")], ["document <html><head></head><body><p>hi</p></body></html>"]],
    ["a UTF-16LE mark overrides the UTF-8 default", "text/plain", TEXT, [0xff, 0xfe, 0x68, 0x00, 0x69, 0x00], ["hi"]],
    ["a UTF-16BE mark overrides the UTF-8 default", "text/plain", TEXT, [0xfe, 0xff, 0x00, 0x68, 0x00, 0x69], ["hi"]],
  ];
  for (const [name, type, code, bytes, expected] of cases) {
    test(name, async () => {
      expect(await run(code, raw(type, bytes))).toEqual(expected);
    });
  }

  test("a mark split over chunks is read, and a shorter prefix is not a mark", async () => {
    const code = "const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.onreadystatechange = () => log.push(x.readyState + ' ' + x.responseText); x.send();";
    const stream = (chunks: number[][]) => async (h: Harness) => {
      await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/plain; charset=iso-8859-1" }, stream: true });
      for (const b of chunks) await h.deliver({ conn: "web/0", kind: "chunk", body: { bytes: Buffer.from(b).toString("base64") } });
      await h.deliver({ conn: "web/0", kind: "end" });
    };
    expect(await run(code, stream([[0xef], [0xbb], [0xbf], [0x68]]))).toEqual(["2 ", "3 ", "3 ", "3 ", "3 h", "4 h"]);
    expect(await run(code, stream([[0xef], [0xbb], [0x68]]))).toEqual(["2 ", "3 ", "3 ", "3 ï»h", "4 ï»h"]);
  });

  test("a body shorter than 3 bytes is decoded when it ends", async () => {
    const code = "const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.onreadystatechange = () => log.push(x.readyState + ' ' + x.responseText); x.send();";
    const cases: [type: string, bytes: number[], text: string][] = [
      ["text/plain", [0x68], "h"],
      ["text/plain; charset=iso-8859-1", [0xff], "ÿ"],
    ];
    for (const [type, bytes, text] of cases) {
      expect(await run(code, raw(type, bytes))).toEqual(["2 ", "3 ", "4 " + text]);
    }
  });
});

describe("events and states", () => {
  test("a response fires every state and progress event, with its length", async () => {
    const code = "const x = new XMLHttpRequest(); trace(x); x.open('GET', S + '/p'); x.send(); log.push('sent');";
    expect(await run(code, answer("text/plain", "hello"))).toEqual([
      "readystatechange 1 0", "loadstart 1 0 0/0", "sent", "readystatechange 2 200", "readystatechange 3 200", "progress 3 200 5/5",
      "readystatechange 4 200", "load 4 200 5/5", "loadend 4 200 5/5",
    ]);
  });

  test("a streamed response can be read while it loads, characters cut between chunks included", async () => {
    const code = "const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.onreadystatechange = () => log.push(x.readyState + ' ' + x.responseText); x.onprogress = (e) => log.push(e.loaded); x.send();";
    const log = await run(code, async (h) => {
      await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, stream: true });
      await h.deliver({ conn: "web/0", kind: "chunk", body: { bytes: Buffer.from([0x61, 0x62, 0xc3]).toString("base64") } });
      await h.deliver({ conn: "web/0", kind: "chunk", body: { bytes: Buffer.from([0xa9]).toString("base64") } });
      await h.deliver({ conn: "web/0", kind: "end" });
    });
    expect(log).toEqual(["2 ", "3 ab", 3, "3 abé", 4, "4 abé"]);
  });

  test("abort() in flight fires abort and loadend, and resets the request", async () => {
    const code = "window.x = new XMLHttpRequest(); trace(x); x.open('GET', S + '/p'); x.send();";
    const log = await run(code, async (h) => {
      const r = await h.act("x.abort(); log.push('after ' + x.readyState);");
      expect(r.out).toEqual([expect.objectContaining({ conn: "web/0", kind: "reset", reason: "aborted" })]);
    });
    expect(log).toEqual(["readystatechange 1 0", "loadstart 1 0 0/0", "readystatechange 4 0", "abort 4 0 0/0", "loadend 4 0 0/0", "after 0"]);
  });

  test("abort() right after send() sends nothing", async () => {
    const log = await run("const x = new XMLHttpRequest(); x.onabort = () => log.push('abort'); x.open('GET', S + '/p'); x.send(); x.abort();", async (h) => {
      expect(h.sent).toEqual([]);
    });
    expect(log).toEqual(["abort"]);
  });

  test("abort() before send() changes nothing, and after a response it clears it", async () => {
    const code = "const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.abort(); log.push(x.readyState); x.onloadend = () => { x.abort(); log.push(x.readyState, x.status, x.responseText, x.responseURL, x.getAllResponseHeaders()); }; x.send();";
    expect(await run(code, answer("text/plain", "hello"))).toEqual([1, 0, 0, "", "", ""]);
  });

  test("a request opened again when done doesn't get the old one's load", async () => {
    const code = `const x = new XMLHttpRequest(); let n = 0; x.open('GET', S + '/p'); x.onload = () => log.push('load ' + x.responseText);
      x.onreadystatechange = () => { if (x.readyState === 4 && n++ === 0) { x.open('GET', S + '/q'); x.send(); } }; x.send();`;
    const log = await run(code, async (h) => {
      await answer("text/plain", "first")(h);
      await answer("text/plain", "second", "web/1")(h);
    });
    expect(log).toEqual(["load second"]);
  });

  test("a reset clears the response before error", async () => {
    const log = await run("const x = new XMLHttpRequest(); trace(x); x.open('GET', S + '/p'); x.send();", async (h) => {
      await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, stream: true, body: { text: "part" } });
      await h.deliver({ conn: "web/0", kind: "reset", reason: "gone" });
    });
    expect(log.slice(-3)).toEqual(["readystatechange 4 0", "error 4 0 0/0", "loadend 4 0 0/0"]);
  });

  test("calls in the wrong state throw, and unknown response types are ignored", async () => {
    const code = `const x = new XMLHttpRequest(); log.push(t(() => x.send()), t(() => x.setRequestHeader('a', 'b'))); x.open('GET', S + '/p'); x.send();
      log.push(t(() => x.send()), t(() => x.setRequestHeader('a', 'b'))); x.responseType = 'nope'; log.push(x.responseType);
      x.onload = () => log.push(t(() => { x.responseType = 'json'; }), t(() => x.overrideMimeType('a/b')));`;
    const BAD = "InvalidStateError";
    expect(await run(code, answer("text/plain", ""))).toEqual([BAD, BAD, BAD, BAD, "", BAD, BAD]);
  });

  test("getResponseHeader() gives null for what can't be a header name", async () => {
    const code = `const x = new XMLHttpRequest(); x.open('GET', S + '/p');
      x.onload = () => log.push(...['CONTENT-TYPE', 'nope', '', 'a b', 'a:b', '\\u00ff', '\\u0100'].map((k) => t(() => x.getResponseHeader(k)))); x.send();`;
    expect(await run(code, answer("text/plain", "hello"))).toEqual(["text/plain", null, null, null, null, null, "TypeError"]);
  });

  test("withCredentials is a boolean, and can't be set once the request is sent", async () => {
    const code = `const x = new XMLHttpRequest(); x.withCredentials = 1; log.push(x.withCredentials); x.open('GET', S + '/p'); x.withCredentials = ''; log.push(x.withCredentials); x.send();
      log.push(t(() => { x.withCredentials = true; })); x.onload = () => log.push(t(() => { x.withCredentials = true; }), x.withCredentials);`;
    expect(await run(code, answer("text/plain", ""))).toEqual([true, false, "InvalidStateError", "InvalidStateError", false]);
  });

  test("the constants are there", async () => {
    expect(await run("log.push([XMLHttpRequest.UNSENT, XMLHttpRequest.OPENED, XMLHttpRequest.HEADERS_RECEIVED, XMLHttpRequest.LOADING, XMLHttpRequest.DONE, new XMLHttpRequest().DONE]);")).toEqual([[0, 1, 2, 3, 4, 4]]);
  });
});

describe("requests", () => {
  const cases: [method: string, body: string, contentType: string | undefined, sent: unknown][] = [
    ["POST", "'a'", "text/plain;charset=UTF-8", { text: "a" }],
    ["POST", "'hi 👋'.slice(0, 4)", "text/plain;charset=UTF-8", { text: "hi \uFFFD" }],
    ["POST", "new URLSearchParams({ a: 'b c' })", "application/x-www-form-urlencoded;charset=UTF-8", { text: "a=b+c" }],
    ["POST", "new Blob(['a'], { type: 'image/png' })", "image/png", { bytes: "YQ==" }],
    ["POST", "new Uint8Array([97])", undefined, { bytes: "YQ==" }],
    ["POST", "new DOMParser().parseFromString('<a>é</a>', 'text/xml')", "application/xml;charset=UTF-8", { text: "<a>é</a>" }],
    ["POST", "new DOMParser().parseFromString('<!doctype html><p>hi<br>', 'text/html')", "text/html;charset=UTF-8", { text: "<!DOCTYPE html><html><head></head><body><p>hi<br></p></body></html>" }],
    ["GET", "'a'", undefined, null],
  ];
  for (const [method, body, contentType, sent] of cases) {
    test(`${method} ${body}`, async () => {
      await run(`const x = new XMLHttpRequest(); x.open('${method}', S + '/p#top'); x.send(${body});`, async (h) => {
        const request = h.sent[0] as unknown as { url: string; headers: Record<string, string>; body: unknown };
        expect(request.url).toBe("http://server.tear.test/p");
        expect(request.headers["content-type"]).toBe(contentType as string);
        expect(request.body).toEqual(sent);
      });
    });
  }

  test("the page's own Content-Type is kept", async () => {
    await run("const x = new XMLHttpRequest(); x.open('POST', S + '/p'); x.setRequestHeader('Content-Type', 'application/json'); x.send('{}');", async (h) => {
      expect((h.sent[0] as unknown as { headers: Record<string, string> }).headers["content-type"]).toBe("application/json");
    });
  });

  test("upload reports the body's progress, or its abort", async () => {
    const watch = "for (const n of ['loadstart', 'progress', 'abort', 'load', 'loadend']) x.upload.addEventListener(n, (e) => log.push(n + ' ' + e.loaded + '/' + e.total));";
    const post = `const x = new XMLHttpRequest(); x.open('POST', S + '/p'); ${watch} x.send('hello');`;
    expect(await run(post)).toEqual(["loadstart 0/5", "progress 5/5", "load 5/5", "loadend 5/5"]);
    expect(await run(`${post} x.abort();`)).toEqual(["loadstart 0/5", "abort 0/0", "loadend 0/0"]);
    const patchedUsp = `const u = new URLSearchParams({ a: 'b' }); u.toString = () => '1234567890'; const x = new XMLHttpRequest(); x.open('POST', S + '/p'); ${watch} x.send(u);`;
    expect(await run(patchedUsp, async (h) => expect((h.sent[0] as unknown as { body: unknown }).body).toEqual({ text: "a=b" }))).toEqual(["loadstart 0/3", "progress 3/3", "load 3/3", "loadend 3/3"]);
    const crossFrameUsp = `const f = document.createElement('iframe'); document.body.appendChild(f); const u = new f.contentWindow.URLSearchParams({ a: 'b' }); u.toString = () => '1234567890'; const x = new XMLHttpRequest(); x.open('POST', S + '/p'); ${watch} x.send(u);`;
    expect(await run(crossFrameUsp, async (h) => expect((h.sent[0] as unknown as { body: unknown }).body).toEqual({ text: "a=b" }))).toEqual(["loadstart 0/3", "progress 3/3", "load 3/3", "loadend 3/3"]);
  });

  test("abort() inside an upload's progress ends the upload before the request", async () => {
    const code = `const x = new XMLHttpRequest(); x.open('POST', S + '/p'); x.onabort = () => log.push('x abort'); x.onloadend = () => log.push('x loadend');
      for (const n of ['loadstart', 'progress', 'abort', 'load', 'loadend']) x.upload.addEventListener(n, (e) => { log.push(n + ' ' + e.loaded + '/' + e.total); if (n === 'progress') x.abort(); });
      x.send('hello');`;
    expect(await run(code)).toEqual(["loadstart 0/5", "progress 5/5", "abort 5/5", "loadend 5/5", "x abort", "x loadend"]);
  });

  test("open() rejects non-ByteString and invalid HTTP token methods", async () => {
    const code = "const x = new XMLHttpRequest(); for (const m of ['\\ud800', 'BAD METHOD']) { try { x.open(m, S + '/p'); log.push('ok'); } catch (e) { log.push(e.name); } }";
    expect(await run(code)).toEqual(["TypeError", "SyntaxError"]);
  });

  test("an empty body's upload only starts", async () => {
    const code = "const x = new XMLHttpRequest(); x.open('POST', S + '/p'); for (const n of ['loadstart', 'progress', 'load', 'loadend']) x.upload.addEventListener(n, (e) => log.push(n + ' ' + e.lengthComputable)); x.onload = () => log.push('x load'); x.send('');";
    expect(await run(code, answer("text/plain", ""))).toEqual(["loadstart true", "x load"]);
  });
});

describe("local URLs", () => {
  const BLOB = "const u = URL.createObjectURL(new Blob(['{\"a\":1}'], { type: 'application/json' })); window.x = new XMLHttpRequest();";

  test("have their type, headers and events", async () => {
    const h = harness(host());
    await h.open();
    await h.act(`${BLOB} trace(x); x.open('GET', u); x.responseType = 'json'; x.addEventListener('load', () => log.push(x.response, x.getResponseHeader('content-type'), x.responseURL === u)); x.send();`);
    await h.act("new Promise((r) => { if (x.readyState === 4) r(); else x.addEventListener('loadend', r); })");
    expect(await h.observe<unknown[]>()).toEqual([
      "readystatechange 1 0", "loadstart 1 0 0/0", "readystatechange 2 200", "readystatechange 3 200", "progress 3 200 7/7",
      "readystatechange 4 200", "load 4 200 7/7", { a: 1 }, "application/json", true, "loadend 4 200 7/7",
    ]);
    await h.close();
  });

  test("a data: URL has its length", async () => {
    const h = harness(host());
    await h.open();
    await h.act("new Promise((r) => { const x = new XMLHttpRequest(); x.open('GET', 'data:text/plain,hello'); x.onload = (e) => log.push(e.loaded, e.total, x.responseText); x.onloadend = r; x.send(); })");
    expect(await h.observe<unknown[]>()).toEqual([5, 5, "hello"]);
    await h.close();
  });

  test("can be aborted, and fail with error", async () => {
    expect(await run(`${BLOB} x.open('GET', u); trace(x); x.send(); x.abort();`)).toEqual(["loadstart 1 0 0/0", "readystatechange 4 0", "abort 4 0 0/0", "loadend 4 0 0/0"]);
    const gone = "window.x = new XMLHttpRequest(); trace(x); x.open('GET', 'blob:' + location.origin + '/none'); x.send();";
    const log = await run(gone, (h) => h.act("new Promise((r) => { if (x.readyState === 4) r(); else x.addEventListener('loadend', r); })"));
    expect(log).toEqual(["readystatechange 1 0", "loadstart 1 0 0/0", "readystatechange 4 0", "error 4 0 0/0", "loadend 4 0 0/0"]);
  });
});
