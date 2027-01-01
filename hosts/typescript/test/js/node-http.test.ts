/** node:http(s) and XMLHttpRequest in-band, and the HTTP adapter checks (plan §8, §13.3). */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { js, rawNet } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { raw, type SystemRequest } from "../../src/system/index.ts";
import { BODYLESS, STATES, type Outcomes } from "./fixtures/http-chunks.ts";
import { SCENARIOS, UNCAUGHT } from "./fixtures/http-client-scenarios.ts";
import { MS, NODE, T, drive, failed, json, msg, ok, spawnHost, spawnNodeHost } from "./helpers.ts";

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

/** Buffers of "ab", made here because tear refuses `node:vm` inside a trial. */
const foreign: Uint8Array = runInNewContext("Uint8Array.of(97, 98)");
const shared = new SharedArrayBuffer(2);
new Uint8Array(shared).set([97, 98]);
const DETACHED = Uint8Array.of(97, 98);
structuredClone(DETACHED.buffer, { transfer: [DETACHED.buffer] });
const BUFFERS = [foreign, foreign.buffer, shared, new DataView(foreign.buffer), Object.setPrototypeOf(Uint8Array.of(97, 98).buffer, null)];

describe("node:http clients through the switch", () => {
  function client() {
    const log: unknown[] = [];
    return track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: async (_app, a) => {
            const http = await import("node:http");
            if (a.kind === "post") {
              const req = http.request("http://server.tear.test/items?x=1", { method: "POST", headers: { "Content-Type": "application/json" } }, (res) => {
                const parts: Buffer[] = [];
                res.on("data", (c: Buffer) => parts.push(c));
                res.on("end", () => log.push(["response", res.statusCode, res.headers["content-type"], Buffer.concat(parts).toString()]));
              });
              req.on("error", (e) => log.push(["error", e.message]));
              req.write('{"a":');
              req.end("1}");
            }
            if (a.kind === "buffers") {
              const req = http.request("http://server.tear.test/items", { method: "POST" });
              for (const chunk of BUFFERS) {
                try {
                  req.write(chunk as never);
                } catch (e) {
                  log.push((e as { code?: unknown }).code);
                }
              }
              req.end(Uint8Array.of(97, 98));
            }
            if (a.kind === "get") {
              http.get({ hostname: "server.tear.test", path: "/events" }, (res) => {
                res.setEncoding("utf8");
                res.on("data", (c: string) => log.push(["chunk", c]));
                res.on("end", () => log.push(["end"]));
              });
            }
            if (a.kind === "options") {
              http.get({ host: "::1", path: "/a", method: "DELETE" });
              http.get({ host: "server.tear.test", defaultPort: 8081 });
              http.get("http://server.tear.test:8081/b", Object.assign(() => {}, { method: "PUT", hostname: "other.test" }));
            }
            if (a.kind === "abort") {
              const req = http.request("http://server.tear.test/slow", { method: "GET" });
              req.on("error", (e) => log.push(["error", e.name]));
              req.end();
              queueMicrotask(() => req.destroy());
            }
            if (a.kind === "https") {
              const https = await import("node:https");
              https.get("https://llm.tear.test/v1/models", (res) => log.push(["https", res.statusCode]));
            }
            return log.splice(0);
          },
        }),
        "client",
      ),
    );
  }

  test("http.request goes out as one request message with its body; the response streams into an IncomingMessage", async () => {
    const h = client();
    ok(await h.open());
    const r = ok(await h.act({ kind: "post" }));
    expect(json(r.out)).toEqual([
      {
        conn: "client/0",
        from: "client",
        to: "server",
        kind: "request",
        method: "POST",
        url: "http://server.tear.test/items?x=1",
        headers: { "content-type": "application/json" },
        body: { text: '{"a":1}' },
      },
    ]);
    ok(await h.deliver(msg.response("client/0", "server", "client", '{"ok":true}', 201)));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["response", 201, "application/json", '{"ok":true}']]);
  });

  test("a buffer or view that's no Uint8Array is refused, and another realm's Uint8Array before Bun 1.5.0, as on real Bun", async () => {
    const h = client();
    ok(await h.open());
    const r = ok(await h.act({ kind: "buffers" }));
    const old = Bun.semver.satisfies(Bun.version, "<1.5.0");
    expect(r.result).toEqual((old ? BUFFERS : BUFFERS.slice(1)).map(() => "ERR_INVALID_ARG_TYPE"));
    expect(json(r.out)).toMatchObject([{ kind: "request", body: { text: old ? "ab" : "abab" } }]);
  });

  test("http.get streams a chunked (SSE) response chunk by chunk", async () => {
    const h = client();
    ok(await h.open());
    expect(json(ok(await h.act({ kind: "get" })).out)[0]).toMatchObject({ kind: "request", method: "GET", url: "http://server.tear.test/events" });
    ok(await h.deliver(msg.streamHead("client/0", "server", "client")));
    ok(await h.deliver(msg.chunk("client/0", "server", "client", "data: 1\n\n")));
    ok(await h.deliver(msg.chunk("client/0", "server", "client", "data: 2\n\n")));
    ok(await h.deliver(msg.end("client/0", "server", "client")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["chunk", "data: 1\n\n"], ["chunk", "data: 2\n\n"], ["end"]]);
  });

  test("http.get takes an IPv6 host, a method and a default port, but no options from its callback", async () => {
    const h = client();
    ok(await h.open({ urls: { server: "http://server.tear.test:8081", v6: "http://[::1]" } }));
    expect(json(ok(await h.act({ kind: "options" })).out)).toMatchObject([
      { to: "v6", method: "DELETE", url: "http://[::1]/a", headers: {} },
      { to: "server", method: "GET", url: "http://server.tear.test:8081/", headers: {} },
      { to: "server", method: "GET", url: "http://server.tear.test:8081/b", headers: {} },
    ]);
  });

  test("destroying a request resets its connection", async () => {
    const h = client();
    ok(await h.open());
    const r = ok(await h.act({ kind: "abort" }));
    expect(json(r.out).map((m: { kind: string }) => m.kind)).toEqual(["request", "reset"]);
  });

  test("https.get to a fake service goes through the switch too", async () => {
    const h = client();
    ok(await h.open({ urls: { server: "http://server.tear.test", llm: "https://llm.tear.test" } }));
    const r = ok(await h.act({ kind: "https" }));
    expect(json(r.out)[0]).toMatchObject({ kind: "request", to: "llm", url: "https://llm.tear.test/v1/models" });
    ok(await h.deliver(msg.response("client/0", "llm", "client", "{}")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["https", 200]]);
  });
});

describe("XMLHttpRequest through the switch", () => {
  test("open/send go out as a request; onload sees status, headers and the body", async () => {
    const log: unknown[] = [];
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "send") {
              const X = (globalThis as unknown as { XMLHttpRequest: new () => Record<string, unknown> & { open(m: string, u: string): void; send(b?: string): void; setRequestHeader(k: string, v: string): void; getResponseHeader(k: string): string | null } }).XMLHttpRequest;
              const x = new X();
              x.responseType = "json";
              x.onreadystatechange = () => log.push(["state", x.readyState]);
              x.onload = () => log.push(["load", x.status, x.getResponseHeader("content-type"), x.response]);
              x.open("PUT", "http://server.tear.test/doc");
              x.setRequestHeader("X-Rev", "3");
              x.send("body!");
            }
            return log.splice(0);
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    const r = ok(await h.act({ kind: "send" }));
    expect(json(r.out)).toEqual([
      { conn: "client/0", from: "client", to: "server", kind: "request", method: "PUT", url: "http://server.tear.test/doc", headers: { "x-rev": "3" }, body: { text: "body!" } },
    ]);
    expect(r.result).toEqual([["state", 1]]);
    ok(await h.deliver(msg.response("client/0", "server", "client", '{"rev":4}')));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["state", 2],
      ["state", 3],
      ["state", 4],
      ["load", 200, "application/json", { rev: 4 }],
    ]);
  });

  test("handles mid-stream reset and abort during LOADING without unhandled rejections", async () => {
    type TestXHR = Record<string, unknown> & {
      open(m: string, u: string): void;
      send(b?: string): void;
      abort(): void;
    };
    const makeClient = () => {
      const log: unknown[] = [];
      let current: TestXHR | null = null;
      return track(
        drive(
          js<null, { kind: string }>({
            runtime: builtins(),
            start: () => null,
            act: (_app, a) => {
              if (a.kind === "send") {
                const X = (globalThis as unknown as { XMLHttpRequest: new () => TestXHR }).XMLHttpRequest;
                const x = new X();
                current = x;
                x.onreadystatechange = () => log.push(["state", x.readyState]);
                x.onerror = () => log.push(["error", x.status]);
                x.onabort = () => log.push(["abort", x.status]);
                x.onloadend = () => log.push(["loadend"]);
                x.open("GET", "http://server.tear.test/stream");
                x.send();
              }
              if (a.kind === "abort") current?.abort();
              return log.splice(0);
            },
          }),
          "client",
        ),
      );
    };

    // Mid-stream server reset while reading the response body.
    const h1 = makeClient();
    ok(await h1.open());
    ok(await h1.act({ kind: "send" }));
    ok(await h1.deliver(msg.streamHead("client/0", "server", "client")));
    ok(await h1.deliver(msg.reset("client/0", "server", "client", "cut")));
    expect(ok(await h1.act({ kind: "log" })).result).toEqual([
      ["state", 2],
      ["state", 3],
      ["state", 4],
      ["error", 0],
      ["loadend"],
    ]);

    // Caller abort() while the response body is LOADING.
    const h2 = makeClient();
    ok(await h2.open());
    ok(await h2.act({ kind: "send" }));
    ok(await h2.deliver(msg.streamHead("client/0", "server", "client")));
    expect(ok(await h2.act({ kind: "abort" })).result).toEqual([
      ["state", 2],
      ["state", 3],
      ["state", 4],
      ["abort", 0],
      ["loadend"],
    ]);
    expect(ok(await h2.act({ kind: "log" })).result).toEqual([]);

    // Caller abort() synchronously from the HEADERS_RECEIVED (state 2) readystatechange handler.
    const log3: unknown[] = [];
    let state3 = 0;
    const h3 = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "send") {
              const X = (globalThis as unknown as { XMLHttpRequest: new () => TestXHR }).XMLHttpRequest;
              const x = new X();
              x.onreadystatechange = () => {
                state3 = x.readyState as number;
                log3.push(["state", x.readyState]);
                if (x.readyState === 2) x.abort();
              };
              x.onerror = () => log3.push(["error", x.status]);
              x.onabort = () => log3.push(["abort", x.status]);
              x.onloadend = () => log3.push(["loadend"]);
              x.open("GET", "http://server.tear.test/stream");
              x.send();
            }
            return { log: log3.splice(0), readyState: state3 };
          },
        }),
        "client",
      ),
    );
    ok(await h3.open());
    ok(await h3.act({ kind: "send" }));
    ok(await h3.deliver(msg.streamHead("client/0", "server", "client")));
    expect(ok(await h3.act({ kind: "log" })).result).toEqual({
      log: [
        ["state", 2],
        ["state", 4],
        ["abort", 0],
        ["loadend"],
      ],
      readyState: 4,
    });
  });
});

type Mode = "buffered" | "buffers" | "sse" | "twice" | "destroy" | "throw" | "end-throw" | "hang";

/** A plain node:http server: buffered JSON, an SSE stream, and the planted adapter-check bugs. */
function nodeServer(opts: { checks?: false } = {}) {
  const state = { listening: "", sse: null as ServerResponse | null };
  const host = js<typeof state, { kind: string }>({
    runtime: builtins(),
    ...(opts.checks === false ? { checks: false as const } : {}),
    start: async () => {
      const http = await import("node:http");
      const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
        const mode = (req.url ?? "").slice(1) as Mode;
        if (mode === "buffered") {
          const parts: Buffer[] = [];
          req.on("data", (c: Buffer) => parts.push(c));
          req.on("end", () => {
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ method: req.method, got: Buffer.concat(parts).toString(), host: req.headers.host ?? null }));
          });
          return;
        }
        if (mode === "buffers") {
          for (const chunk of BUFFERS) res.write(chunk as never);
          res.end();
          return;
        }
        if (mode === "sse") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("data: hello\n\n");
          state.sse = res;
          return;
        }
        if (mode === "twice") {
          res.end("one");
          res.end("two");
          return;
        }
        if (mode === "destroy") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("data: x\n\n");
          setTimeout(() => res.destroy(), 0);
          return;
        }
        if (mode === "throw") throw new TypeError("handler bug");
        if (mode === "end-throw") {
          res.end("answered");
          throw new TypeError("late handler bug");
        }
        // "hang": never answers, waiting on nothing.
      });
      server.listen(8080, () => {
        state.listening = String((server.address() as { port: number } | null)?.port);
      });
      return state;
    },
    act: (app, a) => {
      if (a.kind === "push") app.sse?.write("data: more\n\n");
      if (a.kind === "push nothing") for (const chunk of ["", null, undefined, new Uint8Array(0), DETACHED]) app.sse?.write(chunk as never);
      if (a.kind === "end") app.sse?.end();
      return app.listening;
    },
    observe: () => "observed",
  });
  return track(drive(host, "server"));
}

describe("node:http servers, captured", () => {
  test("a response takes every kind of buffer, as on real Bun", async () => {
    const h = nodeServer();
    ok(await h.open());
    const r = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/buffers")));
    expect(json(r.out)).toMatchObject([{ kind: "response", body: { text: "ab".repeat(BUFFERS.length) } }]);
  });

  test("listen binds no port; a delivered request reaches the handler and its buffered response goes back whole", async () => {
    const h = nodeServer();
    ok(await h.open());
    expect(ok(await h.act({ kind: "port" })).result).toBe("8080");
    expect(await rawNet.fetch("http://127.0.0.1:8080/").then(() => "bound", () => "refused")).toBe("refused");
    const r = ok(await h.deliver(msg.request("client/0", "client", "server", "POST", "http://server.tear.test/buffered", "payload", { host: "server.tear.test" })));
    expect(json(r.out)).toEqual([
      {
        conn: "client/0",
        from: "server",
        to: "client",
        kind: "response",
        status: 200,
        headers: { "content-type": "application/json" },
        body: { text: JSON.stringify({ method: "POST", got: "payload", host: "server.tear.test" }) },
      },
    ]);
  });

  test("a delivered request without a host header sees the URL's host in the handler", async () => {
    const h = nodeServer();
    ok(await h.open());
    const r = ok(await h.deliver(msg.request("client/0", "client", "server", "POST", "http://server.tear.test/buffered", "payload")));
    expect(json(r.out)).toEqual([
      {
        conn: "client/0",
        from: "server",
        to: "client",
        kind: "response",
        status: 200,
        headers: { "content-type": "application/json" },
        body: { text: JSON.stringify({ method: "POST", got: "payload", host: "server.tear.test" }) },
      },
    ]);
  });

  test("writeHead + write before end streams (SSE): a stream head, then one chunk per turn, then end", async () => {
    const h = nodeServer();
    ok(await h.open());
    const r = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/sse")));
    expect(json(r.out)).toEqual([
      { conn: "client/0", from: "server", to: "client", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true },
      { conn: "client/0", from: "server", to: "client", kind: "chunk", body: { text: "data: hello\n\n" } },
    ]);
    expect(json(ok(await h.act({ kind: "push" })).out)).toEqual([{ conn: "client/0", from: "server", to: "client", kind: "chunk", body: { text: "data: more\n\n" } }]);
    expect(json(ok(await h.act({ kind: "end" })).out)).toEqual([{ conn: "client/0", from: "server", to: "client", kind: "end" }]);
  });

  test("a chunk of no bytes sends no message on a stream, null and a detached buffer included, as on real Bun", async () => {
    const h = nodeServer();
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/sse")));
    expect(ok(await h.act({ kind: "push nothing" })).out).toEqual([]);
    expect(json(ok(await h.act({ kind: "end" })).out)).toEqual([{ conn: "client/0", from: "server", to: "client", kind: "end" }]);
  });

  test("a handler that throws fails the node, as its uncaught exception would: no 500 goes out, unlike Bun.serve", async () => {
    const h = nodeServer();
    ok(await h.open());
    const r = failed(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/throw")));
    expect(r.error).toEqual({ kind: "defect", message: "TypeError: handler bug", stack: expect.stringContaining("node-http.test.ts:") });
    expect(json(r.out)).toEqual([]);
  });

  test("a handler that throws after it answered fails the node too", async () => {
    const h = nodeServer();
    ok(await h.open());
    const r = failed(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/end-throw")));
    expect(r.error.message).toBe("TypeError: late handler bug");
    expect(json(r.out)).toMatchObject([{ kind: "response", status: 200, body: { text: "answered" } }]);
  });
});

describe("the HTTP adapter checks (plan §13.3)", () => {
  test("a response sent twice on one connection fails the request", async () => {
    const h = nodeServer();
    ok(await h.open());
    const r = failed(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/twice")));
    expect(r.error.kind).toBe("defect");
    expect(r.error.message).toBe("http check response-twice on server: client/0: end() called on a response that already ended");
  });

  test("an SSE stream the server closes without ending it fails the request (the client still gets a reset)", async () => {
    const h = nodeServer();
    ok(await h.open());
    const r = failed(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/destroy")));
    expect(r.error.message).toStartWith("http check stream-without-end on server: client/0: the server closed its streamed response without ending it");
    expect(json(r.out).map((m: { kind: string }) => m.kind)).toEqual(["response", "chunk", "reset"]);
  });

  test("a request still unanswered at quiet, waiting on nothing, fails the observe", async () => {
    const h = nodeServer();
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/hang")));
    const r = failed(await h.settle());
    expect(r.error.message).toBe("http check unanswered-at-quiet on server: client/0 still unanswered at quiet, and the server waits on nothing tear could deliver");
  });

  test("a request waiting on a timer, or on its own request in flight, isn't flagged", async () => {
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => {
            Bun.serve({
              async fetch(req) {
                if (new URL(req.url).pathname === "/timer") await new Promise((r) => setTimeout(r, 5_000));
                else await fetch("http://llm.tear.test/v1");
                return new Response("done");
              },
            });
            return null;
          },
          observe: () => "ok",
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/timer")));
    expect(ok(await h.settle()).result).toBe("ok");
    ok(await h.deliver(msg.request("client/1", "client", "server", "GET", "http://server.tear.test/llm")));
    expect(ok(await h.settle()).result).toBe("ok");
  });

  test("checks: false turns them off", async () => {
    const h = nodeServer({ checks: false });
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/twice")));
    ok(await h.deliver(msg.request("client/1", "client", "server", "GET", "http://server.tear.test/hang")));
    expect(ok(await h.settle()).result).toBe("observed");
  });

  test("Bun.serve: an SSE ReadableStream that errors fails stream-without-end", async () => {
    let ctrl: ReadableStreamDefaultController<string> | null = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => {
            Bun.serve({
              fetch: () =>
                new Response(
                  new ReadableStream<string>({
                    start: (c) => {
                      ctrl = c;
                      c.enqueue("data: a\n\n");
                    },
                  }),
                  { headers: { "content-type": "text/event-stream" } },
                ),
            });
            return null;
          },
          act: () => ctrl?.error(new Error("crashed")),
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/event")));
    const r = failed(await h.act({ kind: "crash" }));
    expect(r.error.message).toBe("http check stream-without-end on server: client/0: the server closed its streamed response without ending it (crashed)");
  });
});

describe("S1 SF-R1: an abort before the body is read sends nothing", () => {
  test("fetch(POST, { body, signal }) aborted at once emits no request and no orphan reset", async () => {
    const seen: string[] = [];
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => null,
          act: () => {
            const ac = new AbortController();
            fetch("http://server.tear.test/upload", { method: "POST", body: "data", signal: ac.signal }).catch((e: Error) => seen.push(e.name));
            ac.abort();
            return seen;
          },
          observe: (_a, ctx) => ({ inFlight: ctx.inFlight, seen }),
        }),
        "client",
      ),
    );
    ok(await h.open());
    const r = ok(await h.act({}));
    expect(r.out).toEqual([]);
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0, seen: ["AbortError"] });
  });
});

describe("ServerResponse.end(chunk, cb)", () => {
  test("invokes the completion callback once after finish", async () => {
    const events: string[] = [];
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: async () => {
            const http = await import("node:http");
            const server = http.createServer((_req, res) => {
              res.on("finish", () => events.push("finish"));
              res.end("hello", () => events.push("cb"));
            });
            server.listen(80);
            return null;
          },
          observe: () => events.slice(),
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/")));
    expect(ok(await h.settle()).result).toEqual(["finish", "cb"]);
  });
});

interface ScenarioResult {
  events: string[];
  final: {
    reqDestroyed: boolean;
    reqAborted: boolean;
    res: { complete: boolean; aborted: boolean; errored: string | null; destroyed: boolean } | null;
    server: string[];
  };
}

const HTTP_CLIENT_FIXTURE = join(import.meta.dir, "fixtures", "http-client-scenarios.ts");

const stripTimes = (events: string[]) => events.map((e) => e.replace(/@\d+$/, ""));

/** The real engines: this Bun, whatever `bun` is on PATH, and the Node host processes run on. */
const ENGINES = { bun: process.execPath, node: NODE };

/** Runs the scenario fixture, or its `alone` scenario, against a real local server on the real engine (the reference). */
function realResults(engine: "bun" | "node", ...alone: string[]): Record<string, ScenarioResult> {
  return JSON.parse(execFileSync(ENGINES[engine], [HTTP_CLIENT_FIXTURE, "real", ...alone], { encoding: "utf8", stdio: "pipe" })) as Record<string, ScenarioResult>;
}

/** Runs every scenario through a js() client and server host on one engine, stepping the virtual clock. */
async function runScenarios(engine: "bun" | "node", names: readonly string[]) {
  const spawn = (mode: string) =>
    engine === "bun" ? spawnHost(HTTP_CLIENT_FIXTURE, [mode]) : spawnNodeHost(HTTP_CLIENT_FIXTURE, [mode]);
  const client = spawn("client");
  const server = spawn("server");
  const dataDir = mkdtempSync(join(tmpdir(), "tear-http-client-"));
  const urls = { client: "http://client.tear.test", server: "http://server.tear.test" };
  let now = T;
  let clientSeq = 0n;
  let serverSeq = 0n;
  try {
    const open = (proc: typeof client, node: string) =>
      proc.send({ op: "open", seed: 7n, nowNs: T, nodes: [node], urls, dataDir: join(dataDir, node), bug: null, restart: false });
    ok(await open(client, "client"));
    ok(await open(server, "server"));
    const act = (proc: typeof client, node: string, action: unknown) => proc.send({ op: "act", node, nowNs: now, action, schedules: {} });
    const deliver = (proc: typeof client, node: string, m: Record<string, unknown>) =>
      proc.send({ op: "turn", node, nowNs: now, deliver: { ...m, seq: node === "client" ? ++clientSeq : ++serverSeq }, schedules: {} } as SystemRequest);
    const timers = (proc: typeof client, node: string, at: bigint) => proc.send({ op: "turn", node, nowNs: at, timers: true, schedules: {} });

    const results: Record<string, ScenarioResult> = {};
    const pending: Record<string, boolean> = {};
    for (const name of names) {
      const queue: { to: "client" | "server"; m: Record<string, unknown> }[] = [];
      const enqueueOut = (out: readonly Record<string, unknown>[] | undefined) => {
        for (const m of out ?? []) queue.push({ to: m["to"] as "client" | "server", m });
      };
      const pump = async () => {
        while (queue.length > 0) {
          const { to, m } = queue.shift()!;
          const reply = ok(await deliver(to === "client" ? client : server, to, m));
          enqueueOut(reply.out);
          if (to === "server" && m["kind"] === "request" && new URL(String(m["url"])).pathname === "/cut") {
            // The peer resets the connection before answering.
            queue.push({ to: "client", m: { conn: m["conn"], from: "server", to: "client", kind: "reset", reason: "cut" } });
            queue.push({ to: "server", m: { conn: m["conn"], from: "client", to: "server", kind: "reset", reason: "cut" } });
          }
        }
      };
      const start = ok(await act(client, "client", { kind: "start", name }));
      enqueueOut(start.out);
      await pump();
      for (let turns = 0; ; turns++) {
        const clog = ok(await act(client, "client", { kind: "log" }));
        enqueueOut(clog.out);
        await pump();
        if ((clog.result as { done?: boolean } | undefined)?.done === true) break;
        const slog = ok(await act(server, "server", { kind: "log", name }));
        enqueueOut(slog.out);
        await pump();
        const candidates = [clog.nextTimerNs, slog.nextTimerNs].filter((x): x is bigint => x !== null);
        if (candidates.length === 0 || turns > 5000) break;
        const next = candidates.reduce((a, b) => (a < b ? a : b));
        if (next > now + 6000n * MS) break;
        now = next;
        const ct = ok(await timers(client, "client", now));
        enqueueOut(ct.out);
        await pump();
        const st = ok(await timers(server, "server", now));
        enqueueOut(st.out);
        await pump();
      }
      const log = ok(await act(client, "client", { kind: "log" }));
      const slog = ok(await act(server, "server", { kind: "log", name }));
      const result = log.result as { events: string[]; done: boolean; final: Omit<ScenarioResult["final"], "server"> };
      results[name] = { events: result.events, final: { ...result.final, server: (slog.result as { events: string[] }).events } };
      pending[name] = log.nextTimerNs !== null;
    }
    return { results, pending };
  } finally {
    await client.send({ op: "close" }).catch(() => {});
    await server.send({ op: "close" }).catch(() => {});
    await client.exit();
    await server.exit();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

describe.each(["bun", "node"] as const)("node:http client options, timeouts, aborts and errors on %s", (engine) => {
  let expected: Record<string, ScenarioResult>;
  let run: Awaited<ReturnType<typeof runScenarios>>;
  // The expected order comes from running the same scenarios on the real engine, now.
  beforeAll(async () => {
    expected = realResults(engine);
    run = await runScenarios(engine, Object.keys(SCENARIOS));
  }, 60_000);

  for (const name of Object.keys(SCENARIOS)) {
    test(name, () => {
      const want = expected[name]!;
      const got = run.results[name]!;
      expect(stripTimes(got.events)).toEqual(stripTimes(want.events));
      expect(got.final.reqDestroyed).toBe(want.final.reqDestroyed);
      expect(got.final.reqAborted).toBe(want.final.reqAborted);
      expect(got.final.res).toEqual(want.final.res);
      // A finished request leaves no timeout timer pending to keep a later timer on the node alive.
      expect(run.pending[name]).toBe(false);
      if (name === "res-destroy-streamed" || name === "res-destroy-with-error-streamed") {
        // Destroying the response resets the streamed response on the server.
        expect(got.final.server).toContain("res.close ended=false");
      }
    });
  }
});

describe.each(["bun", "node"] as const)("node:http client errors nobody may hear on %s", (engine) => {
  const realOutcome = (name: string) => {
    try {
      return stripTimes(realResults(engine, name)[name]!.events);
    } catch (e) {
      const uncaught = /boom|The operation was aborted|TypeError/.exec(String(e));
      if (uncaught === null) throw e;
      return `uncaught: ${uncaught[0]}`;
    }
  };
  const tearOutcome = async (name: string) => {
    try {
      return stripTimes((await runScenarios(engine, [name])).results[name]!.events);
    } catch (e) {
      // Only a structured defect reply counts; an unexpected host process exit must fail the test.
      const defect = /^Error: expected ok, got defect: .*(boom|The operation was aborted|TypeError)/.exec(String(e));
      if (defect === null) throw e;
      return `uncaught: ${defect[1]}`;
    }
  };
  for (const name of Object.keys(UNCAUGHT)) {
    test(name, async () => {
      const want = realOutcome(name);
      expect(await tearOutcome(name)).toEqual(want);
    }, 20_000);
  }

  test("the client loads where process.versions names no Node", () => {
    const url = pathToFileURL(join(import.meta.dir, "..", "..", "src", "js", "node-http.ts")).href;
    const code = `delete process.versions.node; import(${JSON.stringify(url)}).then(() => console.log("loaded", process.versions.node))`;
    expect(execFileSync(ENGINES[engine], ["-e", code], { encoding: "utf8", stdio: "pipe" })).toBe("loaded undefined\n");
  });
});

const HTTP_CHUNKS_FIXTURE = join(import.meta.dir, "fixtures", "http-chunks.ts");

/**
 * Calls where Bun <1.5.0's server commits headers before throwing (tear checks first, matching
 * Bun 1.5.0 and Node). We still compare `result`, `ended`, and callbacks on these calls.
 */
const BUN_14_SERVER_OPEN_LATE = new Set([
  "write(0)",
  "write(123)",
  "write(NaN)",
  "write(true)",
  "write(false)",
  "write(0n)",
  "write(1n)",
  "write(Symbol(x))",
  "write({})",
  "write(a null-prototype object)",
  "write([])",
  "write([97])",
  "write(Date)",
  "write(Map)",
  "write(a class's object)",
  "write(a toString that throws)",
  "write(a constructor getter that throws)",
  "write(constructor: null)",
  "write(123, encoding, cb)",
  "write(a String object whose toString throws)",
  "end(a constructor getter that throws)",
  "end(a String object whose toString throws)",
]);

/**
 * Refused chunks where Bun <1.5.0's server returns `false` on an ended or destroyed response
 * instead of throwing (tear throws first, matching Bun 1.5.0 and Node). Valid chunks such as
 * `write(Uint8Array)` and `write("")` are never skipped.
 */
const BUN_14_SERVER_CLOSED_UNCHECKED = new Set([
  "write(123)",
  "write(0)",
  "write({})",
  "write(a constructor getter that throws)",
]);

/** What every `write` and `end` of the chunks fixture does in a js() host process. */
async function chunkOutcomes(engine: "bun" | "node"): Promise<Outcomes> {
  const h = (engine === "bun" ? spawnHost : spawnNodeHost)(HTTP_CHUNKS_FIXTURE, ["host"]);
  const dataDir = mkdtempSync(join(tmpdir(), "tear-http-chunks-"));
  const urls = { client: "http://client.tear.test", server: "http://server.tear.test" };
  const act = (kind: string) => h.send({ op: "act", node: "client", nowNs: T, action: { kind }, schedules: {} });
  try {
    ok(await h.send({ op: "open", seed: 7n, nowNs: T, nodes: ["client"], urls, dataDir, bug: null, restart: false }));
    const bodies: [string, string][] = [];
    for (const m of json(ok(await act("run")).out)) if (m.kind === "request") bodies.push([new URL(m.url).pathname, m.body?.text ?? ""]);
    let seq = 0n;
    for (const [state, calls] of Object.entries(STATES))
      for (const call of calls) {
        const path = `/server/${encodeURIComponent(state)}/${encodeURIComponent(call)}`;
        const deliver = { ...msg.request(`c${seq}`, "server", "client", "GET", `http://client.tear.test${path}`), seq: ++seq };
        const r = ok(await h.send({ op: "turn", node: "client", nowNs: T, deliver, schedules: {} } as SystemRequest));
        for (const m of json(r.out)) if (m.kind === "response") bodies.push([path, `${m.status} ${m.body.text}`]);
      }
    for (const spec of BODYLESS) {
      const path = `/server/bodyless/${encodeURIComponent(spec.id)}`;
      const deliver = { ...msg.request(`c${seq}`, "server", "client", spec.method, `http://client.tear.test${path}`), seq: ++seq };
      const r = ok(await h.send({ op: "turn", node: "client", nowNs: T, deliver, schedules: {} } as SystemRequest));
      for (const m of json(r.out)) if (m.kind === "response") bodies.push([path, `${m.status} ${m.body?.text ?? ""}`]);
    }
    const outcomes = json(ok(await act("outcomes")).result) as Outcomes;
    for (const [path, body] of bodies) {
      const [side, state, call] = path.slice(1).split("/").map(decodeURIComponent);
      if (state === "open" || state === "bodyless") outcomes[`${side} ${state}`]![call!]!.body = body;
    }
    return outcomes;
  } finally {
    await h.send({ op: "close" }).catch(() => {});
    await h.exit();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

describe.each(["bun", "node"] as const)("node:http body chunks on %s", (engine) => {
  let want: Outcomes;
  let got: Outcomes;
  beforeAll(async () => {
    want = JSON.parse(execFileSync(ENGINES[engine], [HTTP_CHUNKS_FIXTURE, "real"], { encoding: "utf8", stdio: "pipe" })) as Outcomes;
    got = await chunkOutcomes(engine);
  }, 60_000);

  for (const side of ["client", "server"])
    for (const state of Object.keys(STATES))
      test(`what ${state === "destroyed" ? "a" : "an"} ${state} ${side === "client" ? "request" : "response"} takes and refuses, as on the real engine`, () => {
        const g = structuredClone(got[`${side} ${state}`]!);
        const w = structuredClone(want[`${side} ${state}`]!);
        if (engine === "bun" && side === "server" && Bun.semver.satisfies(Bun.version, "<1.5.0")) {
          if (state === "open") {
            for (const call of BUN_14_SERVER_OPEN_LATE) {
              expect(g[call]!.headersSent).toBe(false);
              expect(w[call]!.headersSent).toBe(true);
              delete g[call]!.headersSent, delete w[call]!.headersSent;
              delete g[call]!.body, delete w[call]!.body;
            }
          } else {
            for (const call of BUN_14_SERVER_CLOSED_UNCHECKED) {
              expect(g[call]!.result).toMatch(/Error/);
              expect(w[call]!.result).toBe("false");
              delete g[call], delete w[call];
            }
          }
        }
        expect(g).toEqual(w);
      });

  test("bodyless responses (HEAD, 204, 304) and 205 match the real engine", () => {
    const g = structuredClone(got["server bodyless"]!);
    const w = structuredClone(want["server bodyless"]!);
    if (engine === "bun" && Bun.semver.satisfies(Bun.version, "<1.5.0")) {
      for (const late of [
        "204 statusCode write(0)",
        "204 statusCode write(false)",
        "304 statusCode write(NaN)",
        "HEAD 200 statusCode write(0n)",
        "205 statusCode write({})",
      ]) {
        expect(g[late]!.headersSent).toBe(false);
        expect(w[late]!.headersSent).toBe(true);
        delete g[late]!.headersSent, delete w[late]!.headersSent;
        delete g[late]!.body, delete w[late]!.body;
      }
    }
    expect(g).toEqual(w);
  });
});

test("with default HTTP checks enabled, a refused write after end throws without tripping response-twice, while a valid write still trips it", async () => {
  const http = await import("node:http");
  const seen: string[] = [];
  const h = track(
    drive(
      js<null, string>({
        start: () => {
          http.createServer((req, res) => {
            res.end("ok");
            if (req.url === "/refused") {
              try {
                res.write(123 as unknown as string);
                seen.push("no-throw");
              } catch (err) {
                seen.push((err as { code?: string }).code ?? "no-code");
              }
            } else {
              res.write("extra");
            }
          }).listen(80);
          return null;
        },
      }),
      "server",
    ),
  );
  ok(await h.open());
  const r1 = ok(await h.deliver(msg.request("c1", "client", "server", "GET", "http://server.tear.test/refused")));
  expect(json(r1.out)).toMatchObject([{ kind: "response", status: 200, body: { text: "ok" } }]);
  expect(seen).toEqual(["ERR_INVALID_ARG_TYPE"]);
  const r2 = await h.deliver(msg.request("c2", "client", "server", "GET", "http://server.tear.test/valid"));
  expect(failed(r2).error.message).toBe("http check response-twice on server: c2: write after the response ended");
});

test("a Buffer whose byteLength getter throws still propagates on Node, rather than turning into an empty body", async () => {
  const url = pathToFileURL(join(import.meta.dir, "..", "..", "src", "js", "node-http.ts")).href;
  const code = [
    `const { TearClientRequest, TearHttpServer } = await import(${JSON.stringify(url)});`,
    `const bad = () => Object.defineProperty(Buffer.from("ab"), "byteLength", { get() { throw new Error("boom-getter"); } });`,
    `const port = { fetch: async () => new Response("ok"), routes: () => true, escape: (a, d) => new Error(a + d), listen() {}, unlisten() {}, check() {}, fail(e) { throw e; } };`,
    `let clientErr = "none";`,
    `try { new TearClientRequest(port, "http://server.tear.test/", { method: "POST" }, undefined, { keepAlive: true }).write(bad()); } catch (e) { clientErr = e.message; }`,
    `let serverErr = "none";`,
    `const srv = new TearHttpServer(port, "node:http", [(_req, res) => { try { res.end(bad()); } catch (e) { serverErr = e.message; res.end("caught"); } }]);`,
    `await srv.handle("c1", new Request("http://server.tear.test/"));`,
    `console.log(JSON.stringify({ clientErr, serverErr }));`,
  ].join("\n");
  expect(JSON.parse(execFileSync(NODE, ["--input-type=module", "-e", code], { encoding: "utf8", stdio: "pipe" }))).toEqual({
    clientErr: "boom-getter",
    serverErr: "boom-getter",
  });
  expect(JSON.parse(execFileSync(ENGINES.bun, ["-e", code], { encoding: "utf8", stdio: "pipe" }))).toEqual({
    clientErr: "boom-getter",
    serverErr: "none",
  });
});

test("a Node host ignores globalThis.Bun when formatting ERR_INVALID_ARG_TYPE for a null-prototype chunk", async () => {
  const httpUrl = pathToFileURL(join(import.meta.dir, "..", "..", "src", "js", "node-http.ts")).href;
  const wsUrl = pathToFileURL(join(import.meta.dir, "..", "..", "src", "js", "ws.ts")).href;
  const code = [
    `const { TearHttpServer } = await import(${JSON.stringify(httpUrl)});`,
    `const port = { fetch: async () => new Response("ok"), routes: () => true, escape: (a, d) => new Error(a + d), listen() {}, unlisten() {}, check() {}, fail(e) { throw e; } };`,
    `const probe = async () => {`,
    `  let seen = null;`,
    `  const srv = new TearHttpServer(port, "node:http", [(_req, res) => { try { res.write(Object.create(null)); } catch (e) { seen = { name: e.name, code: e.code ?? null, msg: e.message }; } res.end("ok"); }]);`,
    `  await srv.handle("c1", new Request("http://server.tear.test/"));`,
    `  return seen;`,
    `};`,
    `globalThis.Bun = {};`,
    `const shadowed = await probe();`,
    `Object.defineProperty(globalThis, "Bun", { configurable: true, get() { throw new Error("boom-bun"); } });`,
    `const throwing = await probe();`,
    `const { received } = await import(${JSON.stringify(wsUrl)} + "?check-capture");`,
    `console.log(JSON.stringify({ shadowed, throwing, direct: received(Object.create(null)) }));`,
  ].join("\n");
  const out = JSON.parse(execFileSync(NODE, ["--input-type=module", "-e", code], { encoding: "utf8", stdio: "pipe" })) as {
    shadowed: { name: string; code: string | null; msg: string };
    throwing: { name: string; code: string | null; msg: string };
    direct: string;
  };
  for (const r of [out.shadowed, out.throwing]) {
    expect(r.name).toBe("TypeError");
    expect(r.code).toBe("ERR_INVALID_ARG_TYPE");
    expect(r.msg).toContain("Received [Object: null prototype]");
  }
  expect(out.direct).toContain("[Object: null prototype]");
});

test("changing statusCode after headers are sent does not toggle bodyless mode on Bun", async () => {
  const http = await import("node:http");
  const seen: Record<string, string> = {};
  const h = track(
    drive(
      js<null, string>({
        start: () => {
          http.createServer((req, res) => {
            if (req.url === "/200-to-204-body") {
              res.write("a");
              res.statusCode = 204;
              res.write("b");
              res.end();
            } else if (req.url === "/200-to-204-obj") {
              res.write("a");
              res.statusCode = 204;
              try {
                res.write({} as unknown as string);
                seen["200-to-204-obj"] = "no-throw";
              } catch (err) {
                seen["200-to-204-obj"] = (err as { code?: string }).code ?? "no-code";
              }
              res.end("c");
            } else if (req.url === "/204-to-200-body") {
              res.writeHead(204);
              res.statusCode = 200;
              res.write("b");
              res.end();
            } else if (req.url === "/204-to-200-obj") {
              res.writeHead(204);
              res.statusCode = 200;
              res.write({} as unknown as string);
              seen["204-to-200-obj"] = "ok";
              res.end();
            }
          }).listen(80);
          return null;
        },
      }),
      "server",
    ),
  );
  ok(await h.open());
  const r1 = ok(await h.deliver(msg.request("c1", "client", "server", "GET", "http://server.tear.test/200-to-204-body")));
  expect(json(r1.out)).toMatchObject([{ kind: "response", status: 200, body: { text: "ab" } }]);
  const r2 = ok(await h.deliver(msg.request("c2", "client", "server", "GET", "http://server.tear.test/200-to-204-obj")));
  expect(json(r2.out)).toMatchObject([{ kind: "response", status: 200, body: { text: "ac" } }]);
  expect(seen["200-to-204-obj"]).toBe("ERR_INVALID_ARG_TYPE");
  const r3 = ok(await h.deliver(msg.request("c3", "client", "server", "GET", "http://server.tear.test/204-to-200-body")));
  expect(json(r3.out)).toMatchObject([{ kind: "response", status: 204, body: { text: "" } }]);
  const r4 = ok(await h.deliver(msg.request("c4", "client", "server", "GET", "http://server.tear.test/204-to-200-obj")));
  expect(json(r4.out)).toMatchObject([{ kind: "response", status: 204, body: { text: "" } }]);
  expect(seen["204-to-200-obj"]).toBe("ok");
});

void raw;
