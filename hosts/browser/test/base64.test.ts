/**
 * Bodies that aren't text cross the switch as base64. The page and its peer get each other's bytes
 * exactly, through every network API, and whatever the page did to the built-ins that convert them.
 * All of it holds with Chromium's own base64 functions and without them.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { type Harness, beforeShim, harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

/** `n` bytes, with every value in each 256 of them. */
const bytes = (n: number) => Buffer.from(Uint8Array.from({ length: n }, (_, i) => (i * 167 + (i >> 8)) & 255));

/** `check()` gives a body's length if its bytes are those of `bytes()`. It keeps working when the page breaks the built-ins. */
const PAGE = `
  window.log = []; window.S = 'http://server.tear.test'; window.WS = 'ws://server.tear.test/ws';
  { const U8 = Uint8Array;
    window.check = (body) => {
      const b = body instanceof ArrayBuffer ? new U8(body) : body;
      for (let i = 0; i < b.length; i++) if (b[i] !== ((i * 167 + (i >> 8)) & 255)) return 'wrong at ' + i;
      return b.length;
    }; }`;

const host = () =>
  browser<void, string, unknown[]>({
    html: `<!doctype html><script>${PAGE}</script>`,
    act: (page, code) => page.evaluate(async (c) => { await (0, eval)(c); }, code),
    observe: (page) => page.evaluate(() => (globalThis as unknown as { log: unknown[] }).log),
  });

/** Runs `code` in a fresh page, then `then`, and gives what the page logged. */
async function run(code: string, then: (h: Harness) => Promise<unknown>): Promise<unknown[]> {
  const h = harness(host());
  await h.open();
  const r = await h.act(code);
  if (!r.ok) throw new Error(r.error.message);
  await then(h);
  const log = await h.observe<unknown[]>();
  await h.close();
  return log;
}

const body = (b: Uint8Array) => ({ bytes: Buffer.from(b).toString("base64") });
const response = { kind: "response", status: 200, headers: { "content-type": "application/octet-stream" } } as const;

/** Every way a page reads a body: its code, and the messages that bring it. */
const READS: [name: string, code: string, messages: (b: Uint8Array) => { kind: string; [k: string]: unknown }[]][] = [
  ["fetch", "void fetch(S + '/r').then((r) => r.arrayBuffer()).then((b) => log.push(check(b)));", (b) => [{ ...response, body: body(b) }]],
  [
    "fetch stream",
    "void fetch(S + '/r').then((r) => r.body.getReader()).then(async (r) => { for (let x; !(x = await r.read()).done;) log.push(check(x.value)); });",
    (b) => [{ ...response, stream: true }, { kind: "chunk", body: body(b) }, { kind: "end" }],
  ],
  ["XMLHttpRequest", "{ const x = new XMLHttpRequest(); x.open('GET', S + '/r'); x.responseType = 'arraybuffer'; x.onload = () => log.push(check(x.response)); x.send(); }", (b) => [{ ...response, body: body(b) }]],
  ["WebSocket", "{ const ws = new WebSocket(WS); ws.binaryType = 'arraybuffer'; ws.onmessage = (e) => log.push(check(e.data)); }", (b) => [{ kind: "ws-accept", protocol: null }, { kind: "ws-message", body: body(b) }]],
  ["WebSocket blob", "{ const ws = new WebSocket(WS); ws.onmessage = (e) => log.push(e.data.size); }", (b) => [{ kind: "ws-accept", protocol: null }, { kind: "ws-message", body: body(b) }]],
];

/** Every way a page sends one: its code, where `body` is the `i`th, and the messages it needs. */
const SENDS: [name: string, code: string, messages: { kind: string; [k: string]: unknown }[]][] = [
  ["fetch", "void fetch(S + '/' + i, { method: 'POST', body });", []],
  ["fetch stream", "void fetch(S + '/' + i, { method: 'POST', duplex: 'half', body: new Response(body).body });", []],
  ["XMLHttpRequest", "const x = new XMLHttpRequest(); x.open('POST', S + '/' + i); x.upload.addEventListener('load', () => {}, { once: true }); x.send(body);", []],
  ["WebSocket", "const ws = new WebSocket(WS); ws.onopen = () => ws.send(body);", [{ kind: "ws-accept", protocol: null }]],
];

for (const native of [true, false]) {
  const init = native ? "" : "delete Uint8Array.fromBase64; delete Uint8Array.prototype.toBase64;";
  const page = (code: string, then: (h: Harness) => Promise<unknown>) => beforeShim(init, () => run(code, then));

  /** What the page finds in each of `bodies`, read in every way, after running `code`. */
  const read = async (bodies: Buffer[], code = "") => {
    const out: [string, unknown[]][] = [];
    for (const [api, start, messages] of READS) {
      out.push([api, await page(code + start.repeat(bodies.length), async (h) => {
        for (const [i, b] of bodies.entries()) for (const m of messages(b)) await h.deliver({ conn: `web/${i}`, ...m });
      })]);
    }
    return out;
  };

  /** The bodies the peer gets for each of `values`, sent in every way, after running `code`. */
  const send = async (values: string[], code = "") => {
    const out: [string, unknown[]][] = [];
    for (const [api, start, messages] of SENDS) {
      await page(code + values.map((v, i) => `{ const i = ${i}, body = ${v}; ${start} }`).join("\n"), async (h) => {
        for (const i of values.keys()) for (const m of messages) await h.deliver({ conn: `web/${i}`, ...m });
        // Some bodies take longer to read than others, so requests are told apart by their URL.
        const sent = h.sent.filter((m) => m.kind !== "ws-open") as unknown as { conn: string; url?: string; body: unknown }[], bodies: unknown[] = [];
        for (const m of sent) bodies[Number((m.url ?? m.conn).split("/").pop())] = m.body;
        out.push([api, bodies]);
      });
    }
    return out;
  };

  describe(native ? "with Chromium's base64" : "without Chromium's base64", () => {
    test(`a body ${native ? "doesn't go" : "goes"} through a string`, async () => {
      // Counts them from under the shim. For 5 MB, a string takes far longer than all the rest.
      const count = "window.strings = 0; for (const k of ['atob', 'btoa']) { const f = window[k]; window[k] = (s) => { strings++; return f(s); }; }";
      const code = "void fetch(S + '/a', { method: 'POST', body: new Uint8Array(3) }).then((r) => r.bytes()).then((b) => log.push(check(b), strings));";
      expect(await beforeShim(init + count, () => run(code, (h) => h.deliver({ conn: "web/0", ...response, body: body(bytes(5)) })))).toEqual([5, native ? 0 : 2]);
    });

    // Every remainder of 3 bytes, every value, the 32 KB parts the shim makes without the native functions, and a large body.
    const SIZES = [0, 1, 2, 3, 4, 255, 256, 257, 0x7fff, 0x8000, 0x8001, 0x18000, 5_000_000];

    test("a page reads the bytes its peer sent", async () => {
      // An empty chunk of a stream is one too.
      expect(await read(SIZES.map(bytes))).toEqual(READS.map(([api]) => [api, SIZES]));
    });

    test("an event stream's bytes are read as UTF-8, characters cut between chunks included", async () => {
      const data = "é".repeat(1_250_000) + "👋", stream = Buffer.from(`data: ${data}\n\n`);
      const log = await page("window.es = new EventSource(S + '/e'); es.onmessage = (e) => log.push(e.data);", async (h) => {
        await h.deliver({ conn: "web/0", ...response, headers: { "content-type": "text/event-stream" }, stream: true });
        for (const part of [stream.subarray(0, 7), stream.subarray(7, -4), stream.subarray(-4)]) await h.deliver({ conn: "web/0", kind: "chunk", body: body(part) });
      });
      expect(log.map((d) => d === data)).toEqual([true]);
    });

    test("a peer gets the bytes a page sent, and only those its view covers", async () => {
      const all = bytes(1000), src = "new Uint8Array(1000).map((_, i) => i * 167 + (i >> 8))";
      const values: [code: string, sent: Uint8Array][] = [
        ...SIZES.filter((n) => n <= 1000).flatMap((n): [string, Uint8Array][] => [[`${src}.slice(0, ${n})`, all.subarray(0, n)], [`${src}.subarray(1, ${1 + n})`, all.subarray(1, 1 + n)]]),
        [`${src}.buffer`, all], [`new DataView(${src}.buffer, 3, 10)`, all.subarray(3, 13)], [`new Uint16Array(${src}.buffer, 2, 5)`, all.subarray(2, 12)],
        [`new Uint8ClampedArray(${src}.buffer, 995)`, all.subarray(995)], [`new Float64Array(${src}.buffer, 8, 2)`, all.subarray(8, 24)], [`new Blob([${src}.subarray(7, 300)])`, all.subarray(7, 300)],
        ["new Uint8Array(5_000_001).map((_, i) => i * 167 + (i >> 8)).subarray(1)", bytes(5_000_001).subarray(1)],
      ];
      const got = await send(values.map(([v]) => v));
      for (const [api, bodies] of got) for (const [i, [value, sent]] of values.entries()) {
        // Compared as one boolean: a diff of 5 MB says nothing.
        expect([api, value, Bun.deepEquals(bodies[i], body(sent))]).toEqual([api, value, true]);
      }
    });

    test("a page's changes to built-ins don't reach its bodies", async () => {
      const broken = `{
        const bad = () => { throw new Error('changed by the page'); }, TypedArray = Object.getPrototypeOf(Uint8Array), { defineProperty } = Object;
        const set = (o, ...keys) => { for (const k of keys) defineProperty(o, k, { configurable: true, writable: true, value: bad }); };
        window.view = new Uint8Array(12).map((_, i) => (i - 1) * 167).subarray(1); window.blob = new Blob([view]);
        // Options for the native functions, if they looked for them here.
        Object.prototype.alphabet = 'base64url'; Object.prototype.lastChunkHandling = 'strict'; Object.prototype.omitPadding = true;
        set(Uint8Array, 'fromBase64', 'from', 'of'); set(Uint8Array.prototype, 'toBase64', 'constructor'); set(TypedArray, 'from'); set(TypedArray.prototype, 'subarray', 'set', Symbol.iterator);
        set(String, 'fromCharCode'); set(String.prototype, 'charCodeAt', Symbol.iterator); set(ArrayBuffer, 'isView'); set(Object.prototype, 'toString'); set(Reflect, 'apply'); set(Math, 'min');
        set(window, 'atob', 'btoa', 'Uint8Array'); set(Function.prototype, 'call', 'apply', 'bind');
      }\n`;
      expect(await read([bytes(10), bytes(11)], broken)).toEqual(READS.map(([api]) => [api, [10, 11]]));
      expect(await send(["view", "blob"], broken)).toEqual(SENDS.map(([api]) => [api, [body(bytes(11)), body(bytes(11))]]));
      // Poisoning Uint8Array.prototype.length must not break ArrayBuffer sends on either native or fallback paths.
      const poisonLen = "window.ab = new Uint8Array(13).map((_, i) => i * 167).buffer; Object.defineProperty(Uint8Array.prototype, 'length', { configurable: true, get() { throw new Error('poison length'); } });\n";
      expect(await send(["ab"], poisonLen)).toEqual(SENDS.map(([api]) => [api, [body(bytes(13))]]));
      // The rest: an event stream, what a closed socket keeps, and a page's own files and `blob:` URLs.
      const rest = `window.url = URL.createObjectURL(new Blob([new Uint8Array([0, 167, 78])])); ${broken}
        { const es = new EventSource(S + '/e'); es.onmessage = (e) => { log[0] = e.data; }; }
        { const ws = new WebSocket(WS); ws.onopen = () => { ws.close(); ws.send(view); log[1] = ws.bufferedAmount; }; }
        window.own = fetch('/').then((r) => { log[2] = r.url === location.href; return new Promise((done) => {
          const x = new XMLHttpRequest(); x.open('GET', url); x.responseType = 'arraybuffer'; x.onload = () => { log[3] = check(x.response); }; x.onloadend = done; x.send(); }); }); 0;`;
      expect(await page(rest, async (h) => {
        await h.deliver({ conn: "web/0", ...response, headers: { "content-type": "text/event-stream" }, stream: true });
        await h.deliver({ conn: "web/0", kind: "chunk", body: body(Buffer.from("data: \xff!\n\n", "latin1")) });
        await h.deliver({ conn: "web/1", kind: "ws-accept", protocol: null });
        await h.act("own");
      })).toEqual(["\uFFFD!", 11, true, 3]);
    });

    test("an accessor at a prototype's `0` doesn't reach the bytes a page sends", async () => {
      // 0x8001 bytes are two strings without the native functions, so two first bytes. Playwright's own code in
      // the page writes to index 0 too, so the setter only meddles with numbers.
      const n = 0x8001, view = `window.view = new Uint8Array(${n}).map((_, i) => i * 167 + (i >> 8));`;
      for (const proto of ["Array", "Object"]) for (const meddle of ["value ^= 1;", "throw new Error('changed by the page');"]) {
        const accessor = `{ const { defineProperty } = Object, own = { configurable: true, enumerable: true, writable: true };
          defineProperty(${proto}.prototype, 0, { configurable: true, get() {}, set(value) { if (typeof value === 'number') { ${meddle} } defineProperty(this, 0, { ...own, value }); } }); }\n`;
        const got = await send(["view"], view + accessor);
        // Compared as one boolean: a diff of 32 KB says nothing.
        expect([proto, meddle, got.map(([api, [sent]]) => [api, Bun.deepEquals(sent, body(bytes(n)))])]).toEqual([proto, meddle, SENDS.map(([api]) => [api, true])]);
      }
    });
  });
}
