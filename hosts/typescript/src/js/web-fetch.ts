/**
 * What `fetch` does on top of one request and its answer: redirects (every hop a request of its
 * own), `content-encoding`, and the response's `url` and `redirected`. `node:http` and
 * subprocesses do none of this, so they use the exchange itself.
 */
import type { Transform } from "node:stream";
import zlib from "node:zlib";
import { hasStreamBody, trackLocalIo } from "../system/hooks.ts";

/** Sends one request; `onBody` gets the body it went out with. */
export type Exchange = (req: Request, onBody: (body: Uint8Array | null) => void) => Promise<Response>;

const onBun = process.versions["bun"] !== undefined;
/** Before 1.5, Bun kept the fragment in a response's `url`, and refused a compressed body cut short. */
const onOldBun = onBun && Bun.semver.satisfies(Bun.version, "<1.5.0");
/** How many redirects each engine's `fetch` follows. */
const MAX_REDIRECTS = onBun ? 126 : 20;
const REDIRECT = new Set([301, 302, 303, 307, 308]);

/** `decompress` is Bun's own option. */
export async function webFetch(first: Request, decompress: boolean, exchange: Exchange): Promise<Response> {
  let req = first;
  let body: Uint8Array | null = null;
  for (let redirects = 0; ; redirects++) {
    const res = await exchange(req, (sent) => (body = sent));
    if (!REDIRECT.has(res.status)) return answer(res, req, redirects > 0, decompress);
    if (first.redirect === "error") {
      void res.body?.cancel();
      throw new TypeError(`fetch failed: unexpected redirect (${res.status})`);
    }
    const location = res.headers.get("location");
    // Bun answers with a redirect to nowhere; Node follows it, to the same URL.
    if (location === null || (onBun && location === "") || first.redirect === "manual") return answer(res, req, redirects > 0, decompress);
    void res.body?.cancel();
    if (redirects === MAX_REDIRECTS) throw new TypeError("fetch failed: redirect count exceeded");
    const url = URL.parse(location, req.url);
    if (url === null) throw new TypeError(`fetch failed: invalid redirect to ${location}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new TypeError(`fetch failed: redirect to ${url.href}, not HTTP(S)`);
    const headers = new Headers(req.headers);
    let method = req.method;
    if (res.status === 303 ? method !== "GET" && method !== "HEAD" : res.status < 303 && method === "POST") {
      method = "GET";
      body = null;
      for (const name of ["content-encoding", "content-language", "content-length", "content-location", "content-type"]) headers.delete(name);
    } else if (body !== null && hasStreamBody(first)) {
      throw new TypeError("fetch failed: a streamed body can't be sent again to a redirect");
    }
    if (url.origin !== new URL(req.url).origin) {
      for (const name of ["authorization", "cookie", "host", "proxy-authorization"]) headers.delete(name);
    }
    req = new Request(url.href, { method, headers, body: body as Uint8Array<ArrayBuffer> | null });
  }
}

/** The app's response: decoded, and with the `url` and `redirected` its constructor can't set. */
function answer(res: Response, req: Request, redirected: boolean, decompress: boolean): Response {
  const url = onOldBun ? req.url : req.url.replace(/#.*/s, "");
  const decoders = res.body === null || !decompress ? [] : decodersOf(res.headers.get("content-encoding"));
  if (decoders.length === 0) return located(res, url, redirected);
  const body = decoders.reduce(decoded, res.body!);
  return located(new Response(body, { status: res.status, headers: res.headers }), url, redirected);
}

function located(res: Response, url: string, redirected: boolean): Response {
  const clone = res.clone.bind(res);
  return Object.defineProperties(res, {
    url: { value: url, configurable: true },
    redirected: { value: redirected, configurable: true },
    clone: { value: () => located(clone(), url, redirected), configurable: true, writable: true },
  });
}

/** Makes the stream that undoes one encoding, given the body's first bytes. */
type Decoder = (first: Uint8Array) => Transform;

/** What undoes `content-encoding`, last applied first; nothing if any of it is unknown, as on the engines. */
function decodersOf(encoding: string | null): Decoder[] {
  const listed = (encoding ?? "").toLowerCase().split(",").map((name) => name.trim()).reverse();
  // Bun undoes a single encoding only, besides empty names and `identity`, which Node doesn't know.
  const names = onBun ? listed.filter((name) => name !== "" && name !== "identity") : listed;
  if (onBun && names.length > 1) return [];
  const decoders = names.map(decoderOf);
  return decoders.includes(undefined) ? [] : (decoders as Decoder[]);
}

function decoderOf(name: string): Decoder | undefined {
  // A body cut short is taken as it is.
  const flush = onOldBun ? {} : { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
  switch (name) {
    case "gzip":
    case "x-gzip":
      return () => zlib.createGunzip(flush);
    case "deflate":
      // Raw or with zlib's header, which has 8 in its first byte's low half.
      return (first) => ((first[0]! & 0x0f) === 8 ? zlib.createInflate(flush) : zlib.createInflateRaw(flush));
    case "br":
      return () => zlib.createBrotliDecompress(onOldBun ? {} : { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
    case "zstd":
      return typeof zlib.createZstdDecompress === "function" ? () => zlib.createZstdDecompress() : undefined;
    default:
      return undefined;
  }
}

/** `body` through one decoder, each part as it arrives. */
function decoded(body: ReadableStream<Uint8Array>, create: Decoder): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let decoder: Transform | null = null;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // Ends the write in progress: a decoder that fails doesn't call its callback.
      let settle = (): void => {};
      const open = (first: Uint8Array): Transform => {
        const d = create(first);
        d.on("data", (part: Uint8Array) => controller.enqueue(new Uint8Array(part)));
        d.on("error", (cause) => {
          controller.error(new TypeError(`fetch failed: ${cause.message}`, { cause }));
          reader.cancel(cause).catch(() => {});
        });
        d.on("end", () => settle());
        d.on("close", () => settle());
        return d;
      };
      const step = (run: (d: Transform) => void, d: Transform): Promise<void> =>
        trackLocalIo(new Promise<void>((resolve) => {
          settle = resolve;
          run(d);
        }));
      const pump = async (): Promise<void> => {
        for (;;) {
          const { done, value } = await reader.read();
          if (decoder?.destroyed) return;
          if (done) break;
          if (value.length === 0) continue;
          decoder ??= open(value);
          await step((d) => d.write(value, () => settle()), decoder);
        }
        // An empty body has nothing to decode.
        if (decoder !== null) await step((d) => d.end(), decoder);
        if (!decoder?.errored) controller.close();
      };
      pump().catch((err: unknown) => controller.error(err));
    },
    async cancel(reason) {
      decoder?.destroy();
      await reader.cancel(reason);
    },
  });
}
