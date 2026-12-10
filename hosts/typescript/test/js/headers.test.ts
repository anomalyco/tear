/** S3-08: repeated headers (`Set-Cookie`) cross the switch losslessly, in every js() HTTP API. */
import { afterEach, describe, expect, test } from "bun:test";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { drive, json, ok } from "./helpers.ts";

const COOKIES = ["session=abc; Path=/; HttpOnly", "theme=dark; Path=/"];

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

const request = (conn: string, path: string, headers: Record<string, string | string[]> = {}) => ({
  conn, from: "client", to: "server", kind: "request" as const, method: "GET", url: `http://server.tear.test${path}`, headers, body: null,
});

describe("js(): servers send every Set-Cookie", () => {
  function server() {
    return track(
      drive(
        js<{ seen: unknown[] }, { kind: string }>({
          runtime: builtins(),
          start: async () => {
            const seen: unknown[] = [];
            Bun.serve({
              port: 4096,
              fetch(req) {
                seen.push([req.headers.get("x-many"), req.headers.get("cookie")]);
                const headers = new Headers({ "content-type": "text/plain" });
                for (const c of COOKIES) headers.append("set-cookie", c);
                if (new URL(req.url).pathname === "/stream") {
                  return new Response(new ReadableStream({ start: (c) => c.enqueue("x") }), { headers });
                }
                return new Response("ok", { headers });
              },
            });
            return { seen };
          },
          act: (app) => app.seen.splice(0),
        }),
        "server",
      ),
    );
  }

  test("Bun.serve: a whole response and a stream head keep both cookies, in order", async () => {
    const h = server();
    ok(await h.open());
    const whole = ok(await h.deliver(request("client/0", "/")));
    expect(json(whole.out)).toEqual([
      { conn: "client/0", from: "server", to: "client", kind: "response", status: 200, headers: { "content-type": "text/plain", "set-cookie": COOKIES }, body: { text: "ok" } },
    ]);
    const streamed = ok(await h.deliver(request("client/1", "/stream")));
    expect(json(streamed.out)[0]).toEqual({ conn: "client/1", from: "server", to: "client", kind: "response", status: 200, headers: { "content-type": "text/plain", "set-cookie": COOKIES }, stream: true });
  });

  test("a delivered request's repeated header reaches the handler as Headers combine it", async () => {
    const h = server();
    ok(await h.open());
    ok(await h.deliver(request("client/0", "/", { "x-many": ["a", "b"], cookie: "c=1" })));
    expect(ok(await h.act({ kind: "seen" })).result).toEqual([["a, b", "c=1"]]);
  });

  test("node:http: setHeader(name, array), appendHeader and array writeHead keep every value; appendHeader after the head throws", async () => {
    const sent: unknown[] = [];
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: async () => {
            const http = await import("node:http");
            http
              .createServer((req, res) => {
                if (req.url === "/flat") {
                  res.writeHead(200, ["Set-Cookie", COOKIES[0]!, "Set-Cookie", COOKIES[1]!, "X-Flat", "1"]);
                  res.end("flat");
                  return;
                }
                if (req.url === "/pairs") {
                  res.writeHead(200, [["Set-Cookie", COOKIES[0]!], ["Set-Cookie", COOKIES[1]!]] as never);
                  res.end("pairs");
                  return;
                }
                res.setHeader("set-cookie", [COOKIES[0]!]);
                res.appendHeader("set-cookie", COOKIES[1]!);
                res.setHeader("x-list", ["a", "b"]);
                res.end("ok");
                try {
                  res.appendHeader("x-late", "1");
                  sent.push("appended");
                } catch (err) {
                  sent.push((err as { code?: string }).code);
                }
              })
              .listen(4096);
            return null;
          },
          act: () => sent.splice(0),
        }),
        "server",
      ),
    );
    ok(await h.open());
    const r = ok(await h.deliver(request("client/0", "/")));
    expect(json(r.out)).toMatchObject([{ kind: "response", status: 200, headers: { "set-cookie": COOKIES, "x-list": "a, b" }, body: { text: "ok" } }]);
    expect(ok(await h.act({ kind: "sent" })).result).toEqual(["ERR_HTTP_HEADERS_SENT"]);
    const flat = ok(await h.deliver(request("client/1", "/flat")));
    expect(json(flat.out)).toMatchObject([{ kind: "response", headers: { "set-cookie": COOKIES, "x-flat": "1" }, body: { text: "flat" } }]);
    const pairs = ok(await h.deliver(request("client/2", "/pairs")));
    expect(json(pairs.out)).toMatchObject([{ kind: "response", headers: { "set-cookie": COOKIES }, body: { text: "pairs" } }]);
  });
});

describe("js(): clients see every Set-Cookie", () => {
  function client() {
    const log: unknown[] = [];
    return track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: async (_app, a) => {
            if (a.kind === "fetch") {
              void fetch("http://server.tear.test/").then((r) => log.push(["fetch", r.headers.getSetCookie(), r.headers.get("x-many")]));
            }
            if (a.kind === "node") {
              const http = await import("node:http");
              http.get("http://server.tear.test/", (res) => {
                log.push(["node", res.headers["set-cookie"], res.headers["x-many"], res.rawHeaders]);
                log.push(["distinct", res.headersDistinct, res.trailersDistinct]);
                res.resume();
              });
            }
            if (a.kind === "node-out") {
              const http = await import("node:http");
              const req = http.request("http://server.tear.test/a", { headers: [["X-Pair", "1"], ["X-Pair", "2"]] as never });
              req.appendHeader("x-many", "a");
              req.appendHeader("x-many", ["b", "c"]);
              req.end();
              const flat = http.request("http://server.tear.test/b", { headers: ["X-Flat", "1", "x-flat", "2"] as never });
              flat.end();
            }
            if (a.kind === "xhr") {
              const X = (globalThis as unknown as {
                XMLHttpRequest: new () => { open(m: string, u: string): void; send(): void; onload: () => void; getResponseHeader(k: string): string | null; getAllResponseHeaders(): string };
              }).XMLHttpRequest;
              const xhr = new X();
              xhr.open("GET", "http://server.tear.test/");
              xhr.onload = () =>
                log.push(["xhr", xhr.getResponseHeader("x-many"), xhr.getResponseHeader("Set-Cookie"), xhr.getResponseHeader("set-cookie2"), xhr.getAllResponseHeaders()]);
              xhr.send();
            }
            return log.splice(0);
          },
        }),
        "client",
      ),
    );
  }
  const response = { conn: "client/0", from: "server", to: "client", kind: "response" as const, status: 200, headers: { "set-cookie": COOKIES, "x-many": ["a", "b"] }, body: { text: "ok" } };

  test("fetch: Headers.getSetCookie() has both cookies", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "fetch" }));
    ok(await h.deliver(response));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["fetch", COOKIES, "a, b"]]);
  });

  test("node:http: IncomingMessage has set-cookie as an array, and every raw header", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "node" }));
    ok(await h.deliver(response));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["node", COOKIES, "a, b", ["x-many", "a, b", "set-cookie", COOKIES[0], "set-cookie", COOKIES[1]]],
      ["distinct", { "set-cookie": COOKIES, "x-many": ["a, b"] }, {}],
    ]);
  });

  test("node:http: a request's appendHeader and array headers keep every value", async () => {
    const h = client();
    ok(await h.open());
    const r = ok(await h.act({ kind: "node-out" }));
    expect(json(r.out)).toMatchObject([
      { conn: "client/0", kind: "request", headers: { "x-pair": "1, 2", "x-many": "a, b, c" } },
      { conn: "client/1", kind: "request", headers: { "x-flat": "1, 2" } },
    ]);
  });

  test("XMLHttpRequest: a repeated header reads combined; Set-Cookie stays hidden, as in a browser", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "xhr" }));
    ok(await h.deliver({ ...response, headers: { ...response.headers, "set-cookie2": "old=1" } }));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["xhr", "a, b", null, null, "x-many: a, b\r\n"]]);
  });
});
