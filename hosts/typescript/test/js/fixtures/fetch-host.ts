/**
 * `fetch` cases for `fetch-response.test.ts`. With `real`, they run on the engine's own `fetch`
 * against a real server and are printed; otherwise this is a `js()` host that runs one per act,
 * and the test answers with the same `answerTo`.
 */
import { createServer } from "node:http";
import zlib from "node:zlib";
import { js } from "../../../src/js/index.ts";

export interface Answer {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array<ArrayBuffer>;
}

const text = (s: string) => new TextEncoder().encode(s);
const encode: Record<string, (b: Uint8Array<ArrayBuffer>) => Uint8Array> = {
  "": (b) => b, gzip: zlib.gzipSync, deflate: zlib.deflateSync, identity: (b) => b, br: zlib.brotliCompressSync, zstd: zlib.zstdCompressSync, unknown: (b) => b,
};

/** The first 20 bytes of "hello", 100 times, gzipped: fixed, as Bun and Node compress it differently. */
const cutGzip = new Uint8Array(Buffer.from("H4sIAAAAAAAAA8tIzcnJzxglRhI=", "base64"));

/** The server: `/<status>?to=<location>`, `/n/<redirects left>`, `/enc/<encodings>`, or an echo of the request. */
export function answerTo(method: string, href: string, headers: Record<string, unknown>, body: string): Answer {
  const { pathname, searchParams } = new URL(href);
  const [, kind, arg] = pathname.split("/");
  if (/^3\d\d$/.test(kind!)) {
    const to = searchParams.get("to");
    return { status: Number(kind), headers: to === null ? {} : { location: to }, body: text("moved") };
  }
  if (kind === "n" && arg !== "0") return { status: 302, headers: { location: `/n/${Number(arg) - 1}` }, body: text("") };
  if (kind === "enc") {
    const names = arg!.split(",");
    let body = text("hello");
    for (const name of names) body = new Uint8Array(encode[name]!(body));
    return { status: 200, headers: { "content-encoding": names.join(", ").trim() }, body };
  }
  if (kind === "raw") return { status: 200, headers: { "content-encoding": "deflate" }, body: new Uint8Array(zlib.deflateRawSync("hello")) };
  if (kind === "bad") return { status: 200, headers: { "content-encoding": "gzip" }, body: text("not gzip") };
  if (kind === "empty") return { status: 200, headers: { "content-encoding": "gzip" }, body: text("") };
  if (kind === "cut") return { status: 200, headers: { "content-encoding": "gzip" }, body: cutGzip };
  const seen = ["authorization", "content-language", "content-type", "cookie", "x-app"].filter((k) => k in headers);
  return { status: 200, headers: { "x-seen": [method, pathname, ...seen].join(" ") }, body: text(body) };
}

const login = { method: "POST", body: "hi", headers: { authorization: "Bearer t", cookie: "c=1", "content-type": "text/x", "content-language": "en", "x-app": "1" } };
/** Not `Blob.stream()`: Bun can send that one again. */
const stream = () => new ReadableStream({ start: (c) => (c.enqueue(text("hi")), c.close()) });

const streamed = () => ({ method: "POST", body: stream(), duplex: "half" }) as RequestInit;

/** `via` makes the `Request` to fetch; without it, `fetch` gets the URL and the options. */
type Case = [path: string, init?: () => RequestInit, via?: (req: Request) => Request];
export const cases: Record<string, Case> = {
  ...Object.fromEntries([301, 302, 303, 307, 308].map((s): [string, Case] => [`POST ${s}`, [`/${s}?to=/final`, () => login]])),
  "PUT 302": ["/302?to=/final", () => ({ ...login, method: "PUT" })],
  "PUT 303": ["/303?to=/final", () => ({ ...login, method: "PUT" })],
  "HEAD 303": ["/303?to=/final", () => ({ method: "HEAD" })],
  "to another origin": ["/307?to=OTHER/final", () => login],
  "a relative location": ["/302?to=final%3Fq%3D1"],
  "a streamed body, resent": ["/307?to=/final", streamed],
  "a streamed body, dropped": ["/303?to=/final", streamed],
  "a Request": ["/307?to=/final", () => login, (r) => r],
  "a Request's clone": ["/307?to=/final", () => login, (r) => r.clone()],
  "a streamed Request": ["/307?to=/final", streamed, (r) => r],
  "a streamed Request, dropped": ["/303?to=/final", streamed, (r) => r],
  "a streamed Request's clone": ["/307?to=/final", streamed, (r) => r.clone()],
  "a streamed Request's copy": ["/307?to=/final", streamed, (r) => new Request(r)],
  "a streamed Request, another body": ["/307?to=/final", streamed, (r) => new Request(r, { body: "hi" })],
  "300 isn't followed": ["/300?to=/final"],
  "no location": ["/302"],
  "redirect: manual": ["/302?to=/final", () => ({ redirect: "manual" })],
  "redirect: manual on a Request": ["/302?to=/final", () => ({ redirect: "manual" }), (r) => r],
  "redirect: error": ["/302?to=/final", () => ({ redirect: "error" })],
  "redirect: error, no location": ["/302", () => ({ redirect: "error" })],
  "an empty location": ["/302?to="],
  "GET 303": ["/303?to=/final", () => ({ headers: login.headers })],
  "not HTTP": ["/302?to=ftp://server/"],
  "an invalid location": ["/302?to=http://%5B"],
  "20 redirects": ["/n/20"],
  "21 redirects": ["/n/21"],
  "126 redirects": ["/n/126"],
  "127 redirects": ["/n/127"],
  ...Object.fromEntries(["gzip", "deflate", "br", "zstd", "gzip,br", "identity", "gzip,identity", "identity,gzip", "gzip,identity,br", "unknown", "unknown,gzip", "gzip,unknown", "gzip,", ",gzip", ","].map((e): [string, Case] => [e, [`/enc/${e}`]])),
  "raw deflate": ["/raw"],
  "decompress: false": ["/enc/gzip", () => ({ decompress: false }) as RequestInit],
  "HEAD gzip": ["/enc/gzip", () => ({ method: "HEAD" })],
  "a broken gzip body": ["/bad"],
  "an empty gzip body": ["/empty"],
  "a cut gzip body": ["/cut"],
  "a plain answer": ["/final"],
  "a fragment": ["/final#part"],
};

async function run(name: string, base: string, other: string): Promise<unknown> {
  const [path, init, via] = cases[name]!;
  const url = base + path.replace("OTHER", encodeURIComponent(other));
  const plain = (s: string | null) => s?.replace(base, "").replace(other, "OTHER");
  try {
    const res = await (via === undefined ? fetch(url, init?.()) : fetch(via(new Request(url, init?.()))));
    const copy = res.clone();
    const read = (r: Response) => r.text().catch((err: Error) => ({ failed: err.name }));
    return {
      status: res.status, redirected: res.redirected, url: plain(res.url), copy: [copy.redirected, plain(copy.url)], noBody: res.body === null,
      headers: ["content-encoding", "location", "x-seen"].map((k) => plain(res.headers.get(k)) ?? null),
      text: await read(res), copyText: await read(copy),
    };
  } catch (err) {
    return { failed: (err as Error).name };
  }
}

if (process.argv[2] === "real") {
  const listen = () =>
    new Promise<string>((resolve) => {
      const server = createServer(async (req, res) => {
        const parts: Buffer[] = [];
        for await (const part of req) parts.push(part as Buffer);
        const a = answerTo(req.method!, `http://server${req.url}`, req.headers, Buffer.concat(parts).toString());
        res.writeHead(a.status, a.headers).end(a.body);
      }).listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`));
    });
  const [base, other] = [await listen(), await listen()];
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(cases)) out[name] = await run(name, base, other);
  console.log(JSON.stringify(out));
  process.exit(0);
} else if (process.argv[2] !== undefined) {
  const seen: unknown[] = [];
  await js<unknown, { name: string }>({
    engine: process.argv[2] as "bun" | "node",
    start: () => ({}),
    act: (_app, a) => {
      void run(a.name, "http://server.tear.test", "http://llm.tear.test").then((r) => seen.push(r));
    },
    observe: () => seen.splice(0),
  }).serve();
}
