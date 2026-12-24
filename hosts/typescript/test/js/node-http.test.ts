/** node:http(s) and XMLHttpRequest in-band, and the HTTP adapter checks (plan §8, §13.3). */
import { afterEach, describe, expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { js, rawNet } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { raw } from "../../src/system/index.ts";
import { drive, failed, json, msg, ok } from "./helpers.ts";

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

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
            if (a.kind === "get") {
              http.get({ hostname: "server.tear.test", path: "/events" }, (res) => {
                res.setEncoding("utf8");
                res.on("data", (c: string) => log.push(["chunk", c]));
                res.on("end", () => log.push(["end"]));
              });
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

type Mode = "buffered" | "sse" | "twice" | "destroy" | "throw" | "end-throw" | "hang";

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
      if (a.kind === "end") app.sse?.end();
      return app.listening;
    },
    observe: () => "observed",
  });
  return track(drive(host, "server"));
}

describe("node:http servers, captured", () => {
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

void raw;
