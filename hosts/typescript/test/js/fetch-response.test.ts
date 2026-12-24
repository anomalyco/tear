/** `fetch`'s redirects, decoding and `Response` fields, each compared with the engine's own `fetch` against a real server. */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Message } from "../../src/system/index.ts";
import { js } from "../../src/js/index.ts";
import { NODE, T, URLS, drive, json, msg, ok, spawnHost, spawnNodeHost } from "./helpers.ts";
import { answerTo, cases } from "./fixtures/fetch-host.ts";

const HOST = join(import.meta.dir, "fixtures", "fetch-host.ts");

const base64 = (b: Uint8Array) => ({ bytes: Buffer.from(b).toString("base64") });
const textOf = (m: Extract<Message, { kind: "request" }>) =>
  m.body === null ? "" : "text" in m.body ? m.body.text : Buffer.from(m.body.bytes, "base64").toString();

describe.each(["bun", "node"] as const)("fetch on %s", (engine) => {
  test("answers as the engine's own fetch does", async () => {
    const real = JSON.parse(execFileSync(engine === "bun" ? "bun" : NODE, [HOST, "real"], { encoding: "utf8" })) as Record<string, unknown>;
    const h = engine === "bun" ? spawnHost(HOST, [engine]) : spawnNodeHost(HOST, [engine]);
    let seq = 0n;
    ok(await h.send({ op: "open", seed: 7n, nowNs: T, nodes: ["client"], urls: URLS, dataDir: "/tmp/opencode/tear-fetch-response", bug: null, restart: false }));
    const got: Record<string, unknown> = {};
    for (const name of Object.keys(cases)) {
      let { out } = ok(await h.send({ op: "act", node: "client", nowNs: T, action: { name }, schedules: {} }));
      for (let req = out.find((m) => m.kind === "request"); req !== undefined; req = out.find((m) => m.kind === "request")) {
        const a = answerTo(req.method, req.url, req.headers, textOf(req));
        const deliver = { conn: req.conn, from: req.to, to: "client", kind: "response", status: a.status, headers: a.headers, body: base64(a.body), seq: ++seq } as const;
        ({ out } = ok(await h.send({ op: "turn", node: "client", nowNs: T, deliver, schedules: {} })));
      }
      [got[name]] = ok(await h.send({ op: "settle", node: "client", nowNs: T })).result as unknown[];
    }
    expect(got).toEqual(real);
    ok(await h.send({ op: "close" }));
    await h.exit();
  }, 30_000);
});

let current: ReturnType<typeof drive> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});

/** A client whose act fetches `path` and records what it reads, part by part. */
function client(path: string, init?: RequestInit) {
  const seen: unknown[] = [];
  const abort = new AbortController();
  return (current = drive(
    js<unknown, string>({
      start: () => ({}),
      act: (_app, a) => {
        if (a === "abort") return abort.abort();
        void (async () => {
          const res = await fetch(URLS.server + path, { ...init, signal: abort.signal });
          seen.push(res.status);
          for await (const part of res.body!) seen.push(new TextDecoder().decode(part));
          seen.push("end");
        })().catch((err: Error) => seen.push(err.name));
      },
      observe: () => seen.splice(0),
    }),
    "client",
  ));
}

const redirect = (conn: string, to: string) => msg.response(conn, "server", "client", "", 302, { location: to });

describe("js(): fetch's redirects and streams", () => {
  test("each hop is a request message of its own, on its own connection", async () => {
    const h = client("/a");
    ok(await h.open());
    ok(await h.act("go"));
    const hop = ok(await h.deliver(redirect("client/0", `${URLS.llm}/b`)));
    expect(json(hop.out)).toEqual([{ conn: "client/1", from: "client", to: "llm", kind: "request", method: "GET", url: `${URLS.llm}/b`, headers: {}, body: null }]);
    ok(await h.deliver(msg.response("client/1", "llm", "client", "b")));
    expect(ok(await h.settle()).result).toEqual([200, "b", "end"]);
  });

  test("a redirect out of the system is an escape", async () => {
    const h = client("/a");
    ok(await h.open());
    ok(await h.act("go"));
    const r = await h.deliver(redirect("client/0", "https://example.com/"));
    expect(r.ok ? r : [r.error.kind, r.error.message]).toEqual(["unhooked-traffic", expect.stringContaining("fetch to GET https://example.com/")]);
  });

  test("aborting after a redirect resets the hop in flight", async () => {
    const h = client("/a");
    ok(await h.open());
    ok(await h.act("go"));
    ok(await h.deliver(redirect("client/0", "/b")));
    expect(json(ok(await h.act("abort")).out)).toEqual([{ conn: "client/1", from: "client", to: "server", kind: "reset", reason: "aborted" }]);
    expect(ok(await h.settle()).result).toEqual(["AbortError"]);
  });

  test("a compressed stream is decoded part by part", async () => {
    const h = client("/a");
    ok(await h.open());
    ok(await h.act("go"));
    ok(await h.deliver(msg.streamHead("client/0", "server", "client", { "content-encoding": "gzip" })));
    const parts = [gzipSync("one"), gzipSync("two")];
    for (const [i, part] of parts.entries()) {
      ok(await h.deliver({ conn: "client/0", from: "server", to: "client", kind: "chunk", body: base64(part) }));
      expect(ok(await h.settle()).result).toEqual(i === 0 ? [200, "one"] : ["two"]);
    }
    ok(await h.deliver(msg.end("client/0", "server", "client")));
    expect(ok(await h.settle()).result).toEqual(["end"]);
  });

  test("empty chunks alone are an empty compressed body", async () => {
    const h = client("/a");
    ok(await h.open());
    ok(await h.act("go"));
    ok(await h.deliver(msg.streamHead("client/0", "server", "client", { "content-encoding": "gzip" })));
    ok(await h.deliver(msg.chunk("client/0", "server", "client", "")));
    ok(await h.deliver(msg.end("client/0", "server", "client")));
    expect(ok(await h.settle()).result).toEqual([200, "end"]);
  });

  test("node:http still gets a redirect and a compressed body as they were sent", async () => {
    const seen: unknown[] = [];
    const h = (current = drive(
      js({
        start: () => ({}),
        act: () =>
          void http.get(`${URLS.server}/a`, (res) => {
            const parts: Buffer[] = [];
            res.on("data", (part: Buffer) => parts.push(part));
            res.on("end", () => seen.push(res.statusCode, Buffer.concat(parts).toString("base64")));
          }),
        observe: () => seen,
      }),
      "client",
    ));
    ok(await h.open());
    ok(await h.act("go"));
    const body = base64(gzipSync("moved"));
    const headers = { location: "/b", "content-encoding": "gzip" };
    expect(ok(await h.deliver({ conn: "client/0", from: "server", to: "client", kind: "response", status: 302, headers, body })).out).toEqual([]);
    expect(ok(await h.settle()).result).toEqual([302, body.bytes]);
  });

  test("a HEAD response has no body, even one the server streams", async () => {
    const seen: unknown[] = [];
    const h = (current = drive(
      js({
        start: () => ({}),
        act: () => void fetch(`${URLS.server}/a`, { method: "HEAD" }).then((r) => seen.push(r.status, r.body)),
        observe: () => seen,
      }),
      "client",
    ));
    ok(await h.open());
    ok(await h.act("go"));
    ok(await h.deliver(msg.streamHead("client/0", "server", "client")));
    ok(await h.deliver(msg.chunk("client/0", "server", "client", "x")));
    ok(await h.deliver(msg.end("client/0", "server", "client")));
    expect(ok(await h.settle()).result).toEqual([200, null]);
  });
});
