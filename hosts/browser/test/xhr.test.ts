/**
 * XMLHttpRequest through tear's switch behaves as in Chromium: response types, events and states,
 * abort, request bodies, and local URLs. The expected values are what plain Chromium logs for the
 * same script against a real server.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { type Harness, MS, beforeShim, harness } from "./helpers.ts";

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

  test("an empty body is an empty HTML document, but no XML one", async () => {
    const DOC = "document <html><head></head><body></body></html>", XML = ["text/xml", "application/xml", "application/xhtml+xml", "image/svg+xml"];
    const cases: [type: string, status: number, contentType: string | null, override: string | null, body: number[], expected: string | null][] = [];
    const MARKS = [[0xef, 0xbb, 0xbf], [0xff, 0xfe], [0xfe, 0xff]];
    for (const body of [[], [0x20], [0x20, 0x09, 0x0d, 0x0a], ...MARKS, [...MARKS[0]!, 0x20], [...MARKS[1]!, 0x20, 0], [...MARKS[2]!, 0, 0x20]]) {
      cases.push(["document", 200, "text/html", null, body, DOC], ["document", 200, "Text/HTML; charset=utf-8", null, body, DOC], ["", 200, "text/html", null, body, null]);
      for (const type of ["document", ""]) for (const xml of XML) cases.push([type, 200, xml, null, body, null]);
      // The type that counts is the page's own, if it set one.
      cases.push(["document", 200, "text/xml", "text/html", body, DOC], ["document", 200, null, "text/html", body, DOC], ["", 200, "text/xml", "text/html", body, null]);
      cases.push(["document", 200, "text/html", "text/xml", body, null], ["document", 200, "text/plain", null, body, null], ["document", 200, null, null, body, null]);
    }
    for (const status of [204, 205, 304, 404, 500]) cases.push(["document", status, "text/html", null, [], DOC], ["document", status, "text/xml", null, [], null], ["", status, "text/html", null, [], null]);

    // Each is read twice, as the same document. Half of them come as a single streamed chunk.
    const code = cases.map(([type, , , override], i) => `{ const x = new XMLHttpRequest(); x.open('GET', S + '/${i}'); x.responseType = '${type}'; ${override === null ? "" : `x.overrideMimeType('${override}');`}
      x.onload = () => { log[${i}] = [x.status, show(x.responseXML), x.responseXML === x.responseXML, x.responseType === '' || x.response === x.responseXML]; }; x.send(); }`).join("\n");
    const log = await run(code, async (h) => {
      for (const { conn, url } of h.sent.slice() as unknown as { conn: string; url: string }[]) {
        const i = Number(new URL(url).pathname.slice(1)), [, status, contentType, , bytes] = cases[i]!;
        const head = { conn, kind: "response", status, headers: contentType === null ? {} : { "content-type": contentType } }, body = { bytes: Buffer.from(bytes).toString("base64") };
        if (i % 2 === 0) { await h.deliver({ ...head, body }); continue; }
        await h.deliver({ ...head, stream: true });
        await h.deliver({ conn, kind: "chunk", body });
        await h.deliver({ conn, kind: "end" });
      }
    });
    expect(cases.map((c, i) => [...c, log[i]])).toEqual(cases.map((c) => [...c, [c[1], c[5], true, true]]));
  }, 30_000);

  test("a request that failed has no document, whatever its type", async () => {
    const code = `for (const end of ['reset', 'timeout', 'abort']) { const x = new XMLHttpRequest(); x.open('GET', S + '/' + end); x.overrideMimeType('text/html'); x.responseType = 'document';
      x.onloadend = () => log.push([end, x.readyState, x.response, x.responseXML]); if (end === 'timeout') x.timeout = 50; x.send(); if (end === 'abort') x.abort(); }`;
    const log = await run(code, async (h) => {
      await h.deliver({ conn: "web/0", kind: "reset", reason: "gone" });
      await h.timers(h.now + 50n * MS);
    });
    expect(log).toEqual([["abort", 4, null, null], ["reset", 4, null, null], ["timeout", 4, null, null]]);
  });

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

  /** The blob type and the text that `mime` makes of "é" from a windows-1251 server. */
  const override = (mime: string) => {
    const get = (type: string, show: string) => `{ const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.overrideMimeType(${JSON.stringify(mime)}); x.responseType = '${type}'; x.onload = () => log.push(${show}); x.send(); }`;
    return run(get("blob", "x.response.type") + get("text", "x.response"), async (h) => {
      for (const conn of ["web/0", "web/1"]) await answer("text/plain; charset=windows-1251", "é", conn)(h);
    });
  };

  test("overrideMimeType() drops the charset of an invalid type", async () => {
    for (const mime of [
      "notamime; charset=iso-8859-1", "a b/c; charset=iso-8859-1", "text/; charset=iso-8859-1", "; charset=iso-8859-1",
      // A parameter that can't be read makes the whole type invalid.
      "text/plain; charset=iso-8859-1;", "text/plain; foo; charset=iso-8859-1", "text/plain; charset=iso-8859-1 junk", 'text/plain; charset="iso-8859-1', "text/plain;\u00a0charset=iso-8859-1",
    ]) expect([mime, ...(await override(mime))]).toEqual([mime, "application/octet-stream", "Г©"]);
  });

  test("overrideMimeType() reads the charset of a valid type as Chromium does", async () => {
    const LATIN1 = "Ã©", KEPT = "Г©";
    for (const [mime, text] of [
      ["text/plain; charset='iso-8859-1'", LATIN1],
      ['text/plain; charset=" iso-8859-1 "', LATIN1],
      ["text/plain; a={}; charset = iso-8859-1 ", LATIN1],
      ['text/plain; charset=""; charset=iso-8859-1', KEPT],
    ] as const) expect([mime, ...(await override(mime))]).toEqual([mime, "text/plain", text]);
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

describe("encodings", () => {
  const latin1 = (s: string) => [...Buffer.from(s, "latin1")];
  const le = (s: string) => [...Buffer.from(s, "utf16le")];
  const be = (s: string) => [...Buffer.from(s, "utf16le").swap16()];
  const LE = [0xff, 0xfe], BE = [0xfe, 0xff], UTF8 = [0xef, 0xbb, 0xbf];
  // "é" in UTF-8. Read as iso-8859-1 it's "Ã©", as windows-1251 "Г©", and as koi8-r "ц╘".
  const E = "\xc3\xa9", XML = '<?xml version="1.0" encoding="iso-8859-1"?>', META = '<meta charset="iso-8859-1">';

  interface Read { ct?: string; as?: "" | "text" | "document" | "json"; override?: string; body: number[] | number[][] }
  /** The text a page reads from each response, or the text of its document. A body in chunks is streamed. */
  async function read(cases: Read[], before = ""): Promise<unknown[]> {
    const code = cases.map((c, i) => `{ const x = new XMLHttpRequest(); x.open('GET', S + '/${i}'); x.responseType = '${c.as ?? ""}';
      ${c.override === undefined ? "" : `x.overrideMimeType(${JSON.stringify(c.override)});`}
      x.onload = () => { log[${i}] = x.response instanceof Document ? x.response.documentElement.textContent : x.response; }; x.send(); }`).join("\n");
    return run(code + before, async (h) => {
      const sent = h.sent.slice() as unknown as { conn: string; url: string }[];
      for (const { conn, url } of sent) {
        const { ct, body } = cases[Number(new URL(url).pathname.slice(1))]!;
        const headers: Record<string, string> = ct === undefined ? {} : { "content-type": ct };
        const bytes = (b: number[]) => ({ bytes: Buffer.from(b).toString("base64") });
        if (!Array.isArray(body[0])) { await h.deliver({ conn, kind: "response", status: 200, headers, body: bytes(body as number[]) }); continue; }
        await h.deliver({ conn, kind: "response", status: 200, headers, stream: true });
        for (const b of body as number[][]) await h.deliver({ conn, kind: "chunk", body: bytes(b) });
        await h.deliver({ conn, kind: "end" });
      }
    });
  }
  /** Checks `[case, expected]` pairs in one page. */
  async function reads(cases: (readonly [Read, unknown])[]) {
    const got = await read(cases.map(([c]) => c));
    expect(cases.map(([c], i) => [c, got[i]])).toEqual(cases.map(([c, e]) => [c, e]));
  }

  test("half a UTF-16 character at the end is dropped", async () => {
    const LE16 = "text/plain; charset=utf-16le", BE16 = "text/plain; charset=utf-16be";
    await reads([
      [{ ct: LE16, body: [...le("hé"), 0x21] }, "hé"],
      [{ ct: BE16, body: [...be("hé"), 0x21] }, "hé"],
      [{ ct: "text/plain; charset=utf-16", as: "text", body: [...le("hé"), 0x21] }, "hé"],
      [{ ct: "text/plain", body: [...LE, ...le("hé"), 0x21] }, "hé"],
      [{ ct: "text/plain", body: [...BE, ...be("hé"), 0x21] }, "hé"],
      [{ ct: "text/plain", override: LE16, body: [...le("hé"), 0x21] }, "hé"],
      [{ ct: LE16, body: [0x68] }, ""],
      [{ ct: LE16, body: [...LE, 0x68] }, ""],
      [{ ct: LE16, body: [[...le("h"), 0xe9], [0x00, 0x21]] }, "hé"],
      [{ ct: "text/html; charset=utf-16le", as: "document", body: [...le("<p>hé"), 0x21] }, "hé"],
      [{ ct: "text/xml; charset=utf-16be", as: "document", body: [...be("<a>hé</a>"), 0x21] }, "hé"],
      // So is half a surrogate pair, but not one inside the text.
      [{ ct: LE16, body: le("h👋").slice(0, -2) }, "h"],
      [{ ct: BE16, body: be("h👋").slice(0, -1) }, "h"],
      [{ ct: LE16, body: [...le("h👋").slice(0, -2), ...le("i")] }, "h�i"],
      // Other encodings keep a U+FFFD for theirs.
      [{ ct: "text/plain", body: [0x68, 0xc3] }, "h�"],
      [{ ct: "text/plain; charset=shift_jis", body: [0x68, 0x82] }, "h�"],
    ]);
  });

  test("XML without a mark or a charset is read as its declaration says", async () => {
    const a = (decl: string) => latin1(`${decl}<a>${E}</a>`), text = (decl: string, e: string) => `${decl}<a>${e}</a>`;
    await reads([
      ...["text/xml", "application/xml", "Image/SVG+XML", "application/rss+xml", "text/xml; charset=nope", "notamime", undefined].flatMap((ct) => [
        [{ ct, body: a(XML) }, text(XML, "Ã©")], [{ ct, as: "document", body: a(XML) }, "Ã©"],
      ] as const),
      [{ ct: "text/plain", override: "text/xml", body: a(XML) }, text(XML, "Ã©")],
      [{ ct: "text/xml; charset=koi8-r", override: "text/xml; charset=nope", body: a(XML) }, text(XML, "Ã©")],
      // Not XML, or not asked for as XML.
      [{ ct: "text/plain", body: a(XML) }, text(XML, "é")],
      [{ ct: "a/+xml", body: a(XML) }, text(XML, "é")],
      [{ ct: "text/html", body: a(XML) }, text(XML, "é")],
      [{ ct: "text/xml", override: "text/plain", body: a(XML) }, text(XML, "é")],
      [{ ct: "text/xml", as: "text", body: a(XML) }, text(XML, "é")],
      [{ ct: "text/xml", as: "json", body: latin1(`"${E}"`) }, "é"],
      // How it can be written.
      ...([
        ["<?xml version='1.0' encoding='windows-1251'?>", "Г©"], ['<?xml encoding\n=\t"windows-1251" ?>', "Г©"], ['<?xml version="1.0" encoding="LATIN1">', "Ã©"],
        ['<?xml encoding="utf-16"?>', "é"], ['<?xml encoding="nope"?>', "é"], ['<?xml encoding=" iso-8859-1 "?>', "é"], ["<?xml encoding=iso-8859-1?>", "é"], ['<?xml ENCODING="iso-8859-1"?>', "é"],
        ['<?xml a="encoding" encoding="iso-8859-1"?>', "é"], [' <?xml encoding="iso-8859-1"?>', "é"], ['<?XML encoding="iso-8859-1"?>', "é"], ['<?xml a=">" encoding="iso-8859-1"?>', "é"],
      ] as const).map(([decl, e]) => [{ ct: "text/xml", body: a(decl) }, text(decl, e)] as const),
      // UTF-16 shows in the declaration's bytes.
      [{ ct: "text/xml", body: le("<?xml?><a>é</a>") }, "<?xml?><a>é</a>"],
      [{ ct: "text/xml", as: "document", body: be("<?xml version='1.0'?><a>é</a>") }, "é"],
      [{ ct: "text/xml", body: le("<?xml version='1.0' é") }, "<?xml version='1.0' é"],
      [{ body: be("<?xml version='1.0' é") }, "<?xml version='1.0' é"],
      // Chromium looks for it only once there are 8 bytes.
      [{ ct: "text/xml", body: le("<?xy") }, "<?xy"],
      [{ ct: "text/xml", body: le("<?xy").slice(0, -1) }, "<\0?\0x\0y"],
    ]);
  });

  test("text of XML waits for the whole declaration", async () => {
    const code = "const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.onreadystatechange = () => log.push(x.readyState + ' ' + x.responseText); x.send();";
    const stream = (...chunks: string[]) => run(code, async (h) => {
      await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/xml" }, stream: true });
      for (const c of chunks) await h.deliver({ conn: "web/0", kind: "chunk", body: { bytes: Buffer.from(c, "latin1").toString("base64") } });
      await h.deliver({ conn: "web/0", kind: "end" });
    });
    const DECL = '<?xml encoding="iso-8859-1"?>';
    expect(await stream("<?xml enc", 'oding="iso-8859-1"', "?><a>", E)).toEqual(["2 ", "3 ", "3 ", `3 ${DECL}<a>`, `3 ${DECL}<a>Ã©`, `4 ${DECL}<a>Ã©`]);
    // Without one, it waits for 8 bytes.
    expect(await stream("<a>", "b</a", ">")).toEqual(["2 ", "3 ", "3 ", "3 <a>b</a>", "4 <a>b</a>"]);
    expect(await stream("<a/>", "")).toEqual(["2 ", "3 ", "4 <a/>"]);
    // A mark settles it.
    expect(await stream("\xef\xbb\xbf<?", "xml")).toEqual(["2 ", "3 <?", "3 <?xml", "4 <?xml"]);
  });

  test("an HTML document without a mark or a charset is read as its <meta> says", async () => {
    const page = (html: string) => ({ ct: "text/html", as: "document", body: latin1(`${html}<p>${E}`) }) as const;
    const found = [
      META, "<META CHARSET=' latin1 '>", "<meta/charset=latin1 />", `<meta a=">" charset\n=\tlatin1>`, "<meta charset=nope><meta charset=latin1>", "<meta charset=x-user-defined>", "<meta charset=windows-1251 charset=latin1>", '<meta a="b"charset="iso&#45;8859-1">',
      '<meta http-equiv="content-type" content="text/html; charset=iso-8859-1">', "<meta content='CHARSET = \"latin1\"' http-equiv=Content-Type>", "<meta http-equiv=content-type content='charset; charset=latin1;x'>", "<meta charset=latin1 http-equiv=content-type content='charset=windows-1251'>",
      // Where it can stand.
      `<!doctype html><html><head><title>x</title><script>"</scriptx>"</script >${META}`, `<body><div>${META}`, `<noscript>${META}</noscript>`, `<!-- > --!>${META}`, `<!-->${META}`, `<?x>${META}`, `</1>${META}`, `a < b <${META}`,
      // After the head, it has 1024 characters.
      `<body>${"x".repeat(1017)}${META}`, `<head><script>${"x".repeat(5000)}</script>${META}`,
      // The page is read in parts, the first of 1024 characters and the next of 4096. A tag can be cut between two.
      `<title>${"x".repeat(1000)}</title>${META}`, `<title>${"x".repeat(5095)}</title>${META}`, `<script>${"x".repeat(5110)}</script>${META}`, `<title>${"x".repeat(30000)}</title>${META}`, `${META}<title>${"x".repeat(2000)}</title><meta charset=windows-1251>`,
      // HTML can have an XML declaration, but its <meta> goes first.
      '<?xml encoding="iso-8859-1"?>', `<?xml encoding="windows-1251"?>${META}`,
    ];
    const missed = [
      "<meta charset=utf-8>" + META, "<meta charset=utf-16le>", "<meta charset=latin1/>", "<meta charset=latin1 charset=nope>", "<metax charset=latin1>", "</meta charset=latin1>", "<x a='" + META + "'>", '<meta content="charset=latin1">', '<meta http-equiv=refresh content="charset=latin1">',
      "<meta http-equiv=content-type content=\"charset='latin1\">", "<meta http-equiv=content-type content='charset=;charset=latin1'>", "<meta charset='' http-equiv=content-type content='charset=latin1'>",
      `<!--${META}-->`, `<!-- -- >${META}-->`, `<![CDATA[${META}]]>`, `<title>${META}</title>`, `<style>${META}</style>`, `<textarea>${META}</textarea>`, `<iframe>${META}</iframe>`, `<script><!--<script></script>${META}--></script>`,
      `<body>${"x".repeat(1018)}${META}`, `<title>${"x".repeat(1010)}${META}</title>`, `<!--${"x".repeat(1010)}${META}-->`, `<x a='${"x".repeat(1010)}${META}'>`,
    ];
    const got = await read([...found, ...missed].map(page));
    // Some of these pages have other text before the "é".
    expect([...found, ...missed].map((html, i) => [html, /Ã©$|é$/.exec(String(got[i]))?.[0]])).toEqual([...found.map((html) => [html, "Ã©"]), ...missed.map((html) => [html, "é"])]);
  });

  test("a <meta> counts only in an HTML document", async () => {
    const body = latin1(`<html>${META.replace(">", "/>")}<p>${E}</p></html>`);
    await reads([
      [{ ct: "text/plain", as: "document", override: "text/html", body }, "Ã©"],
      [{ ct: "text/html; charset=nope", as: "document", body }, "Ã©"],
      [{ ct: "application/xhtml+xml", as: "document", body }, "é"],
      ...(["", "text"] as const).map((as) => [{ ct: "text/html", as, body }, Buffer.from(body).toString()] as const),
    ]);
  });

  test("a <meta> doesn't count in an HTML document that starts in UTF-16", async () => {
    // In UTF-16, every two bytes of this `<meta>` are one character.
    const LATIN1 = "<meta charset=latin1> ", ct = "text/html", as = "document";
    const page = (f: typeof le) => [...f("<?x?><p>é"), ...latin1(LATIN1), ...f("é")];
    await reads([
      [{ ct, as, body: page(le) }, `é${Buffer.from(LATIN1).toString("utf16le")}é`],
      [{ ct, as, body: page(be) }, `é${Buffer.from(LATIN1).swap16().toString("utf16le")}é`],
      [{ ct, as, body: [le("<?x?><p>é"), [...latin1(LATIN1), ...le("é")]] }, `é${Buffer.from(LATIN1).toString("utf16le")}é`],
    ]);
  });

  test("a mark goes before overrideMimeType(), the header's charset, and what the text says", async () => {
    const xml = (e: string) => `${XML}<a>${e}</a>`, html = (e: string) => `${META}<p>${e}</p>`;
    const KOI = "ц╘", utf8 = (s: string) => [...Buffer.from(s)];
    for (const [ct, make] of [["text/xml", xml], ["text/html", html]] as const) {
      const as = "document", header = `${ct}; charset=windows-1251`, override = `${ct}; charset=koi8-r`;
      await reads([
        [{ ct: header, as, override, body: [...UTF8, ...utf8(make("é"))] }, "é"],
        [{ ct: header, as, override, body: [...LE, ...le(make("é"))] }, "é"],
        [{ ct, as, body: [...BE, ...be(make("é"))] }, "é"],
        [{ ct: header, as, override, body: utf8(make("é")) }, KOI],
        [{ ct: header, as, body: utf8(make("é")) }, "Г©"],
        [{ ct: `${ct}; charset=utf-8`, as, body: utf8(make("é")) }, "é"],
        // A charset that isn't one doesn't fall back to the header's.
        [{ ct: header, as, override: `${ct}; charset=nope`, body: utf8(make("é")) }, "Ã©"],
        [{ ct, as, body: utf8(make("é")) }, "Ã©"],
      ]);
    }
  });

  test("a <meta> in a later chunk changes the text from that chunk on", async () => {
    const doc = (...chunks: string[]) => ({ ct: "text/html", as: "document", body: chunks.map(latin1) }) as const;
    await reads([
      [doc(`<title>${E}</title>`, `${META}<p>${E}`), "éÃ©"],
      [doc(`<title>${E}</title><meta char`, `set=latin1><p>${E}`), "éÃ©"],
      [doc(`<title>${E}</title><meta charset=latin1`, `><p>${E}`, E), "éÃ©Ã©"],
      [doc(`<title>${E}</title><!-- <meta charset=latin1>`, `--><p>${E}`), "éé"],
      [doc(`<title>${E}${"x".repeat(2000)}`, `</title><script>${"x".repeat(9000)}</script>${META}<p>${E}`), `é${"x".repeat(2000)}${"x".repeat(9000)}Ã©`],
      [doc(`<body>${"x".repeat(1000)}`, `${"x".repeat(18)}${META}<p>${E}`), `${"x".repeat(1018)}é`],
      [doc("<!do", `ctype html><title>${E}</title>${META}`), "Ã©"],
      [doc('<?xml encoding="iso', `-8859-1"?><p>${E}`), "Ã©"],
    ]);
  });

  test("a long chunk after many short ones is still read in parts", async () => {
    const short = [...`<title>${"x".repeat(5)}</title>`], late = (at: number) => "<title>" + "x".repeat(at - 15) + "</title>";
    const doc = (...chunks: string[]) => ({ ct: "text/html", as: "document", body: chunks.map(latin1) }) as const;
    await reads([
      // The `<meta>` comes before, across and after the places where the first parts of the long chunk end: 1024, 5120 and 21504.
      ...[0, 1000, 1010, 1023, 1024, 5100, 5119, 5120, 21490, 21504, 60000].map((at) => [doc(...short, `${at === 0 ? "" : late(at)}${META}<p>${E}`), `${"x".repeat(5 + (at === 0 ? 0 : at - 15))}Ã©`] as const),
      [doc(...short, "<meta cha", ..."rset=lat", `in1><p>${E}${"x".repeat(9000)}`), `${"x".repeat(5)}Ã©${"x".repeat(9000)}`],
      [doc(...short, `<!--${"x".repeat(5000)}`, ...`${META}-->`, `<p>${E}${"x".repeat(9000)}`), `${"x".repeat(5)}é${"x".repeat(9000)}`],
    ]);
    // How many bytes the shim looks through, seen from under it: `<meta>` is looked for in latin1, and this page isn't in that.
    const count = `{ const { decode } = TextDecoder.prototype; window.looked = 0;
      TextDecoder.prototype.decode = function (bytes, options) { if (this.encoding === 'windows-1252') looked += bytes.length; return Reflect.apply(decode, this, [bytes, options]); }; }`;
    const chunks = [...short, `<meta charset=koi8-r>${"x".repeat(1_000_000)}`];
    const [looked] = await beforeShim(count, () => run("const x = new XMLHttpRequest(); x.open('GET', S + '/p'); x.responseType = 'document'; x.onload = () => log.push(looked); x.send();", async (h) => {
      await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/html" }, stream: true });
      for (const c of chunks) await h.deliver({ conn: "web/0", kind: "chunk", body: { text: c } });
      await h.deliver({ conn: "web/0", kind: "end" });
    }));
    expect(looked).toBeLessThan(2000);
  });

  test("an encoding browsers don't decode gives one U+FFFD", async () => {
    await reads([
      [{ ct: "text/plain; charset=iso-2022-kr", body: latin1("hello") }, "�"],
      [{ ct: "text/plain; charset=iso-2022-kr", body: [latin1("hel"), latin1("lo")] }, "�"],
      [{ ct: "text/plain; charset=iso-2022-kr", body: [] }, ""],
      [{ ct: "text/xml", body: latin1('<?xml encoding="hz-gb-2312"?><a/>') }, "�"],
      [{ ct: "text/html", as: "document", body: latin1("<meta charset=replacement>hello") }, "�"],
    ]);
  });

  test("a page's changes to built-in prototypes don't reach the decoding", async () => {
    const broken = `
      const bad = () => { throw new Error('changed by the page'); };
      for (const k of ['slice', 'indexOf', 'includes', 'match', 'matchAll', 'replace', 'split', 'trim', 'toLowerCase']) String.prototype[k] = bad;
      for (const k of ['exec', 'test']) RegExp.prototype[k] = bad;
      for (const k of ['includes', 'indexOf', 'find', 'some']) Array.prototype[k] = bad;
      for (const k of ['set', 'subarray', 'indexOf', 'slice']) Uint8Array.prototype[k] = bad;
      for (const k of ['buffer', 'byteOffset']) Object.defineProperty(Object.getPrototypeOf(Uint8Array.prototype), k, { get: bad });
      TextDecoder.prototype.decode = DOMParser.prototype.parseFromString = Document.prototype.querySelector = Element.prototype.getAttribute = bad;
      Object.defineProperty(TextDecoder.prototype, 'encoding', { get: bad }); window.TextDecoder = window.DOMParser = bad;`;
    const cases: [Read, string][] = [
      [{ ct: "text/plain; charset=utf-16le", body: [...le("hé"), 0x21] }, "hé"],
      [{ ct: "text/xml", body: latin1(`${XML}<a>${E}</a>`) }, `${XML}<a>Ã©</a>`],
      [{ ct: "text/xml", as: "document", body: latin1(`${XML}<a>${E}</a>`) }, "Ã©"],
      [{ ct: "text/html", as: "document", body: latin1(`<title>x</title><meta charset="iso&#45;8859-1"><p>${E}`) }, "xÃ©"],
      [{ ct: "text/html", as: "document", body: [latin1("<script></script>"), latin1(`<meta http-equiv=content-type content="charset=latin1"><p>${E}`)] }, "Ã©"],
    ];
    expect(await read(cases.map(([c]) => c), broken)).toEqual(cases.map(([, e]) => e));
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
      await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: { "content-type": "text/plain" }, stream: true });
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
    ["POST", "new Document()", undefined, { text: "" }],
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

  test("a charset in the page's own Content-Type becomes UTF-8 when the body is text", async () => {
    const XML = "new DOMParser().parseFromString('<a/>', 'text/xml')", HTML = "new DOMParser().parseFromString('<p>', 'text/html')";
    const cases: [body: string, own: string, sent: string][] = [
      [XML, "text/xml; charset=iso-8859-1", "text/xml; charset=UTF-8"],
      [XML, "application/xml;a=b;charset=iso-8859-1;c=d", "application/xml;a=b;charset=UTF-8;c=d"],
      [XML, "  TEXT/XML ;\tCHARSET = 'ISO-8859-1'  ", "TEXT/XML ;\tCHARSET = 'UTF-8'"],
      [HTML, 'text/html; charset="utf-8"', 'text/html; charset="UTF-8"'],
      ["'a'", "text/plain; charset=iso-8859-1; charset=utf-16", "text/plain; charset=UTF-8; charset=UTF-8"],
      ["new URLSearchParams({ a: 'b' })", "text/plain; charset=iso-8859-1", "text/plain; charset=UTF-8"],
      // Nothing to rewrite.
      [XML, "text/xml", "text/xml"],
      [XML, "text/xml; charset=; charset=iso-8859-1", "text/xml; charset=; charset=iso-8859-1"],
      [XML, "text/xml; x-charset=iso-8859-1", "text/xml; x-charset=iso-8859-1"],
      // Not text the browser encodes.
      ["new Blob(['a'], { type: 'text/plain;charset=UTF-8' })", "text/plain; charset=iso-8859-1", "text/plain; charset=iso-8859-1"],
      ["new Uint8Array([97])", "text/plain; charset=iso-8859-1", "text/plain; charset=iso-8859-1"],
      ["new FormData()", "text/plain; charset=iso-8859-1", "text/plain; charset=iso-8859-1"],
    ];
    const code = cases.map(([body, own], i) => `{ const x = new XMLHttpRequest(); x.open('POST', S + '/${i}'); x.setRequestHeader('Content-Type', ${JSON.stringify(own)}); x.send(${body}); }`).join("\n");
    await run(code, async (h) => {
      const types = new Map((h.sent as unknown as { url: string; headers: Record<string, string> }[]).map((m) => [m.url, m.headers["content-type"]]));
      expect(cases.map(([body, own], i) => [body, own, types.get(`http://server.tear.test/${i}`)])).toEqual(cases);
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

  test("abort() inside the request's own loadstart ends the upload too, even without a body", async () => {
    const watch = "for (const n of ['loadstart', 'progress', 'abort', 'load', 'loadend']) { x.addEventListener(n, (e) => log.push(n + ' ' + e.loaded + '/' + e.total)); x.upload.addEventListener(n, (e) => log.push('up:' + n + ' ' + e.loaded + '/' + e.total)); }";
    const abort = "x.addEventListener('loadstart', () => x.abort());";
    const start = "const x = new XMLHttpRequest(); x.open(";
    const ended = ["loadstart 0/0", "up:abort 0/0", "up:loadend 0/0", "abort 0/0", "loadend 0/0"];
    for (const [args, body] of [["'POST', S + '/p'", "'hello'"], ["'POST', S + '/p'", "''"], ["'POST', S + '/p'", ""], ["'GET', S + '/p'", ""], ["'POST', 'data:,a'", "'hello'"]]) {
      const log = await run(`${start}${args}); ${watch} ${abort} x.send(${body}); log.push(x.readyState);`, async (h) => expect(h.sent).toEqual([]));
      expect([args, body, ...log]).toEqual([args, body, ...ended, 0]);
    }
    // Listeners added while loadstart runs hear it as well.
    const late = `${start}'POST', S + '/p'); x.addEventListener('loadstart', () => { ${watch} }); ${abort} x.send('hello');`;
    expect(await run(late)).toEqual(ended.slice(1));
    // Once loadstart is over, a request to another origin without a body has no upload to end.
    expect(await run(`${start}'POST', S + '/p'); ${watch} x.send(); x.abort();`)).toEqual(["loadstart 0/0", "abort 0/0", "loadend 0/0"]);
  });

  test("reusing an XHR carries Chromium's upload state across requests", async () => {
    const watch = "for (const n of ['loadstart', 'progress', 'abort', 'load', 'loadend']) { x.addEventListener(n, (e) => log.push(n + ' ' + e.loaded + '/' + e.total)); x.upload.addEventListener(n, (e) => log.push('up:' + n + ' ' + e.loaded + '/' + e.total)); }";
    const reuse = async (first: string, second: string) => {
      const h = harness(host());
      await h.open();
      await h.act(`window.x = new XMLHttpRequest(); ${first}`);
      const req = h.sent[0] as unknown as { conn: string };
      await h.deliver({ conn: req.conn, kind: "response", status: 200, headers: { "content-type": "text/plain" }, body: { text: "ok" } });
      await h.act(`log.length = 0; ${second}`);
      const out = await h.observe<string[]>();
      await h.close();
      return out;
    };
    const noUpload = ["loadstart 0/0", "abort 0/0", "loadend 0/0"];
    // After a completed GET (watched or unwatched) or unwatched POST, aborting the next request in loadstart skips upload events.
    expect(await reuse(`${watch} x.open('GET', S + '/1'); x.send();`, "x.open('POST', S + '/2'); x.addEventListener('loadstart', () => x.abort()); x.send('hi');")).toEqual(noUpload);
    expect(await reuse("x.open('POST', S + '/1'); x.send('hello');", `${watch} x.open('POST', S + '/2'); x.addEventListener('loadstart', () => x.abort()); x.send('hi');`)).toEqual(noUpload);
    // After a watched POST of 5 bytes, aborting the next request in loadstart or right after send carries 5/5.
    expect(await reuse(`${watch} x.open('POST', S + '/1'); x.send('hello');`, "x.open('POST', S + '/2'); x.addEventListener('loadstart', () => x.abort()); x.send('hi');")).toEqual(["loadstart 0/0", "up:abort 5/5", "up:loadend 5/5", "abort 0/0", "loadend 0/0"]);
    expect(await reuse(`${watch} x.open('POST', S + '/1'); x.send('hello');`, "x.open('POST', S + '/2'); x.send('hi'); x.abort();")).toEqual(["loadstart 0/0", "up:loadstart 0/2", "up:abort 5/5", "up:loadend 5/5", "abort 0/0", "loadend 0/0"]);
    // Expired { once: true } and aborted { signal } listeners no longer count as watching on the next POST.
    expect(await reuse("x.upload.addEventListener('load', () => {}, { once: true }); x.open('POST', S + '/1'); x.send('hello');", "x.open('POST', S + '/2'); x.send('hi');",)).toBeDefined();
    const onceAndSignal = async (setup: string) => {
      const h = harness(host());
      await h.open();
      await h.act(`window.x = new XMLHttpRequest(); ${setup} x.open('POST', S + '/1'); x.send('hello');`);
      const r1 = h.sent[0] as unknown as { conn: string };
      await h.deliver({ conn: r1.conn, kind: "response", status: 200, headers: { "content-type": "text/plain" }, body: { text: "ok" } });
      await h.act("x.open('POST', S + '/2'); x.send('hi');");
      const r2 = h.sent[1] as unknown as { conn: string };
      await h.deliver({ conn: r2.conn, kind: "response", status: 200, headers: { "content-type": "text/plain" }, body: { text: "ok" } });
      await h.act(`log.length = 0; ${watch} x.open('POST', S + '/3'); x.addEventListener('loadstart', () => x.abort()); x.send('yo');`);
      const out = await h.observe<string[]>();
      await h.close();
      return out;
    };
    expect(await onceAndSignal("x.upload.addEventListener('load', () => {}, { once: true });")).toEqual(noUpload);
    expect(await onceAndSignal("const ac = new AbortController(); x.upload.addEventListener('load', () => {}, { signal: ac.signal }); ac.abort();")).toEqual(noUpload);
    // Aborting inside upload progress still records 5/5 for the next request.
    const progressReuse = async () => {
      const h = harness(host());
      await h.open();
      await h.act(`window.x = new XMLHttpRequest(); ${watch} x.upload.addEventListener('progress', () => x.abort(), { once: true }); x.open('POST', S + '/1'); x.send('hello');`);
      await h.act("log.length = 0; x.open('POST', S + '/2'); x.addEventListener('loadstart', () => x.abort()); x.send('hi');");
      const out = await h.observe<string[]>();
      await h.close();
      return out;
    };
    expect(await progressReuse()).toEqual(["loadstart 0/0", "up:abort 5/5", "up:loadend 5/5", "abort 0/0", "loadend 0/0"]);
  });

  test("overrideMimeType('charset/...') keeps the response charset and ignores page prototype mutations", async () => {
    const raw = Buffer.from([0xc3, 0xa9]).toString("base64");
    const reply = async (h: ReturnType<typeof harness>) => {
      for (const m of h.sent as unknown as { conn: string }[]) {
        await h.deliver({ conn: m.conn, kind: "response", status: 200, headers: { "content-type": "text/plain; charset=windows-1251" }, body: { bytes: raw } });
      }
    };
    const code = `
      const a = new XMLHttpRequest(); a.open('GET', S + '/1'); a.overrideMimeType('charset/plain; charset=iso-8859-1'); a.onload = () => log.push(a.responseText); a.send();
      const b = new XMLHttpRequest(); b.open('GET', S + '/2'); b.overrideMimeType('charset/plain; charset=iso-8859-1'); b.responseType = 'blob'; b.onload = () => log.push(b.response.type); b.send();
      const s = new XMLHttpRequest(); s.open('GET', S + '/2b'); s.overrideMimeType(' charset/plain; charset=iso-8859-1'); s.onload = () => log.push(s.responseText); s.send();
      const p = new XMLHttpRequest(); p.open('POST', S + '/2c'); p.setRequestHeader('Content-Type', 'charsetfoo/plain; charset=iso-8859-1'); p.send('x');
      String.prototype.replace = () => { throw new Error('mutated replace'); };
      RegExp.prototype.exec = () => { throw new Error('mutated exec'); };
      const c = new XMLHttpRequest(); c.open('POST', S + '/3'); c.setRequestHeader('Content-Type', 'text/xml; charset=iso-8859-1'); c.onload = () => log.push(c.responseText); c.send('x');
    `;
    expect(await run(code, async (h) => {
      const sent = h.sent as unknown as { url: string; headers: Record<string, string> }[];
      expect(sent.find((m) => m.url.endsWith("/2c"))?.headers["content-type"]).toBe("charsetfoo/plain; charset=iso-8859-1");
      expect(sent.find((m) => m.url.endsWith("/3"))?.headers["content-type"]).toBe("text/xml; charset=UTF-8");
      await reply(h);
    })).toEqual(["Г©", "charset/plain", "Ã©", "Г©"]);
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

  test("an empty file is an empty HTML document", async () => {
    const h = harness(host());
    await h.open();
    await h.act(`(async () => { for (const url of [URL.createObjectURL(new Blob([], { type: 'text/html' })), 'data:text/html,', 'data:text/xml,']) await new Promise((r) => {
      const x = new XMLHttpRequest(); x.open('GET', url); x.responseType = 'document'; x.onload = () => log.push(show(x.response)); x.onloadend = r; x.send(); }); })()`);
    const DOC = "document <html><head></head><body></body></html>";
    expect(await h.observe<unknown[]>()).toEqual([DOC, DOC, null]);
    await h.close();
  });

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
