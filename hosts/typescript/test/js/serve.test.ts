import { afterEach, describe, expect, test } from "bun:test";
import { js, rawNet } from "../../src/js/index.ts";
import { raw } from "../../src/system/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { drive, failed, json, msg, ok } from "./helpers.ts";

interface App {
  server: { port: number; url: URL; stop(): unknown };
  publish(text: string): void;
  cancelled: string[];
  handled: number;
}

/** A plain Bun.serve app: JSON routes, an SSE stream, and a route that waits on a timer. */
function server() {
  const host = js<App, { kind: string; text?: string }>({
    runtime: builtins(),
    start: () => {
      const subscribers = new Set<ReadableStreamDefaultController<string>>();
      const app: App = {
        server: null as unknown as App["server"],
        publish: (text) => {
          for (const c of subscribers) c.enqueue(`data: ${text}\n\n`);
        },
        cancelled: [],
        handled: 0,
      };
      app.server = Bun.serve({
        port: 4096,
        async fetch(req) {
          app.handled++;
          const url = new URL(req.url);
          if (url.pathname === "/hello") return Response.json({ hello: await req.text() });
          if (url.pathname === "/later") {
            await new Promise((r) => setTimeout(r, 20));
            return new Response("done");
          }
          if (url.pathname === "/event") {
            let mine: ReadableStreamDefaultController<string>;
            return new Response(
              new ReadableStream<string>({
                start(c) {
                  mine = c;
                  subscribers.add(c);
                  c.enqueue(": connected\n\n");
                },
                cancel(reason) {
                  subscribers.delete(mine);
                  app.cancelled.push(String(reason));
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          if (url.pathname === "/throw") throw new Error("handler bug");
          return new Response("not found", { status: 404 });
        },
      }) as unknown as App["server"];
      return app;
    },
    act: (app, a) => {
      if (a.kind === "publish") app.publish(a.text!);
      if (a.kind === "publish-twice") {
        app.publish("one");
        queueMicrotask(() => app.publish("two"));
        setTimeout(() => app.publish("three"), 0);
      }
      if (a.kind === "server") return { port: app.server.port, url: String(app.server.url) };
      return "ok";
    },
    observe: (app) => ({ handled: app.handled, cancelled: app.cancelled }),
  });
  return drive(host, "server");
}

let current: ReturnType<typeof server> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});

describe("js(): Bun.serve is captured as the node's inbound side", () => {
  test("no port is bound: the stand-in server has port 0 and the node's tear URL", async () => {
    const h = (current = server());
    ok(await h.open());
    expect(ok(await h.act({ kind: "server" })).result).toEqual({ port: 0, url: "http://server.tear.test/" });
    // Nothing listens on the port the app asked for.
    const probe = await Promise.race([
      rawNet.fetch("http://127.0.0.1:4096/hello").then(() => "bound", () => "refused"),
      new Promise((r) => raw.setTimeout(() => r("timeout"), 2000)),
    ]);
    expect(probe).toBe("refused");
  });

  test("a request message runs the handler; a whole body replies with one response message", async () => {
    const h = (current = server());
    ok(await h.open());
    const r = ok(await h.deliver(msg.request("client/0", "client", "server", "POST", "http://server.tear.test/hello", "there")));
    expect(json(r.out)).toEqual([
      { conn: "client/0", from: "server", to: "client", kind: "response", status: 200, headers: { "content-type": "application/json;charset=utf-8" }, body: { text: '{"hello":"there"}' } },
    ]);
  });

  test("a handler waiting on a timer replies in the turn its timer fires", async () => {
    const h = (current = server());
    ok(await h.open());
    const first = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/later")));
    expect(first.out).toEqual([]);
    expect(first.nextTimerNs).toBe(h.now + 20_000_000n);
    const fired = ok(await h.timers(h.now + 20_000_000n));
    expect(json(fired.out)).toMatchObject([{ kind: "response", status: 200, body: { text: "done" } }]);
  });

  test("a handler that throws answers 500, as Bun does", async () => {
    const h = (current = server());
    ok(await h.open());
    const r = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/throw")));
    expect(json(r.out)).toMatchObject([{ kind: "response", status: 500 }]);
  });

  test("a handler that throws synchronously answers 500 too, unlike node:http", async () => {
    const h = (current = drive(
      js<null>({
        runtime: builtins(),
        start: () => {
          Bun.serve({
            fetch: () => {
              throw new Error("handler bug");
            },
          });
          return null;
        },
      }),
      "server",
    ));
    ok(await h.open());
    const r = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/")));
    expect(json(r.out)).toMatchObject([{ kind: "response", status: 500 }]);
  });

  test("an SSE stream: response stream:true, then every write of a turn merged into one chunk; an idle stream stays quiet", async () => {
    const h = (current = server());
    ok(await h.open());
    const opened = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/event")));
    expect(json(opened.out)).toEqual([
      { conn: "client/0", from: "server", to: "client", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true },
      { conn: "client/0", from: "server", to: "client", kind: "chunk", body: { text: ": connected\n\n" } },
    ]);
    // The open stream with nothing enqueued doesn't keep the node busy.
    expect(ok(await h.settle()).result).toEqual({ handled: 1, cancelled: [] });
    const merged = ok(await h.act({ kind: "publish-twice" }));
    expect(json(merged.out)).toEqual([{ conn: "client/0", from: "server", to: "client", kind: "chunk", body: { text: "data: one\n\ndata: two\n\ndata: three\n\n" } }]);
    const nothing = ok(await h.act({ kind: "noop" }));
    expect(nothing.out).toEqual([]);
  });

  test("responses come before the turn's stream chunks, in the order they were sent", async () => {
    const h = (current = server());
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/event")));
    const r = ok(await h.deliver(msg.request("client/1", "client", "server", "POST", "http://server.tear.test/hello", "x")));
    expect(json(r.out).map((m: { conn: string; kind: string }) => `${m.conn} ${m.kind}`)).toEqual(["client/1 response"]);
  });

  test("a reset from the client cancels the app's ReadableStream", async () => {
    const h = (current = server());
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/event")));
    const r = ok(await h.deliver(msg.reset("client/0", "client", "server", "cancelled")));
    expect(r.out).toEqual([]);
    expect(ok(await h.settle()).result).toEqual({ handled: 1, cancelled: ["cancelled"] });
    // Writes after the cancel go nowhere.
    expect(ok(await h.act({ kind: "publish", text: "late" })).out).toEqual([]);
  });
});

describe("js(): Bun.serve routes", () => {
  type Options = Parameters<typeof Bun.serve>[0];
  type Ask = [method: string, path: string, headers?: Record<string, string>];
  const fallback = () => new Response("fallback", { status: 404 });

  /** A server started with `options`; action `i` reloads it with `reloads[i]`, and swallows what `reload` throws. */
  const serving = (options: object, reloads: object[] = []) =>
    drive(
      js<{ reload(o: Options): unknown }, number>({
        runtime: builtins(),
        start: () => Bun.serve(options as Options),
        act: (server, i) => {
          try {
            server.reload(reloads[i] as Options);
          } catch {}
          return "ok";
        },
      }),
      "server",
    );

  let h: ReturnType<typeof serving> | null = null;
  afterEach(async () => {
    await h?.close();
    h = null;
  });

  const pick = (status: number, header: (name: string) => unknown, text: string) => [status, text, header("etag") ?? null, [header("set-cookie") ?? []].flat()];

  /** What Bun's own server answers, reloaded with each of `reloads` first. */
  async function real(options: object, asks: Ask[], reloads: object[] = []): Promise<unknown[]> {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", ...options } as Options);
    try {
      for (const next of reloads) server.reload(next as Options);
      const answers: unknown[] = [];
      for (const [method, path, headers = {}] of asks) {
        const res = await fetch(new URL(path, server.url), { method, headers });
        answers.push(pick(res.status, (name) => (name === "set-cookie" ? res.headers.getSetCookie() : res.headers.get(name)), await res.text()));
      }
      return answers;
    } finally {
      await server.stop(true);
    }
  }

  /** What the app's server answers under tear. */
  async function tears(options: object, asks: Ask[], reloads: object[] = []): Promise<unknown[]> {
    h = serving(options, reloads);
    ok(await h.open());
    for (const i of reloads.keys()) ok(await h.act(i));
    const answers: unknown[] = [];
    for (const [i, [method, path, headers]] of asks.entries()) {
      const r = ok(await h.deliver(msg.request(`client/${i}`, "client", "server", method, `http://server.tear.test${path}`, null, headers)));
      const [m] = json(r.out);
      // Bun's server leaves out the body of an answer to HEAD.
      answers.push(pick(m.status, (name) => m.headers[name], method === "HEAD" ? "" : m.body.text));
    }
    return answers;
  }

  const name = (text: string) => (req: Request) => Response.json([text, (req as Bun.BunRequest).params]);
  const tag = (text: string) => `"${Bun.hash.xxHash64(text).toString(16).padStart(16, "0")}"`;
  const tables: Record<string, [options: object, asks: Ask[], reloads?: object[]]> = {
    "the most specific path wins, whatever the order": [
      {
        routes: { "/*": name("rest"), "/u/*": name("under"), "/u/:id": name("id"), "/u/me": name("me"), "/u/:id/posts/:post": name("post"), "/u/me/:tab": name("tab"), "/dir/": name("dir"), "/a/*/b": name("no") },
        fetch: fallback,
      },
      ["/", "/u", "/u/", "/u/1", "/u/me", "/u/me/", "/u/1/posts/2", "/u/me/posts", "/u/me/posts/2", "/u/1/x/y", "/dir", "/dir/", "/a/1/b", "/u/me?x=1", "/U/me"].map((path) => ["GET", path]),
    ],
    "parameters are decoded": [{ routes: { "/p/:x": name("p") } }, ["a%20b", "a%2Fb", "%C3%BC", "a+b", "%E4%B8x"].map((x) => ["GET", `/p/${x}`])],
    "methods": [
      { routes: { "/m": { GET: name("get"), POST: name("post"), DELETE: new Response("deleted"), PUT: false }, "/h": { GET: name("get"), HEAD: new Response(null, { status: 204 }) }, "/m/:x": { GET: name("one") }, "/m/1": { POST: name("1") }, "/any": name("any") }, fetch: fallback },
      [["GET", "/m"], ["HEAD", "/m"], ["POST", "/m"], ["DELETE", "/m"], ["PUT", "/m"], ["PATCH", "/m"], ["HEAD", "/h"], ["GET", "/m/1"], ["POST", "/m/1"], ["POST", "/m/2"], ["OPTIONS", "/any"]],
    ],
    "false goes to fetch, past less specific routes": [{ routes: { "/api/*": name("api"), "/api/no": false }, fetch: fallback }, [["GET", "/api/no"], ["GET", "/api/yes"]]],
    "a Response is sent each time, with an etag": [
      { routes: { "/s": new Response("k20"), "/made": new Response("x", { status: 201 }), "/own": new Response("x", { headers: { etag: "mine" } }), "/empty": new Response(null, { status: 204 }) } },
      [["GET", "/s"], ["GET", "/s"], ["POST", "/s"], ["GET", "/made"], ["GET", "/own"], ["GET", "/empty"], ["GET", "/none"]],
    ],
    "a client that has a Response's etag gets a 304": [
      { routes: { "/s": new Response("s"), "/made": new Response("x", { status: 201 }) } },
      [["GET", "/s", { "if-none-match": tag("s") }], ["HEAD", "/s", { "if-none-match": `"other", W/${tag("s")}` }], ["GET", "/s", { "if-none-match": "*" }], ["GET", "/s", { "if-none-match": '"other"' }], ["POST", "/s", { "if-none-match": tag("s") }], ["GET", "/made", { "if-none-match": tag("x") }]],
    ],
    "cookies": [
      {
        routes: {
          "/read": (req: Bun.BunRequest) => new Response(req.cookies.get("a")),
          "/set": (req: Bun.BunRequest) => (req.cookies.set("b", "2"), req.cookies.delete("a"), new Response("set", { headers: { "set-cookie": "c=3" } })),
          "/clone": (req: Bun.BunRequest) => ((req.clone() as Bun.BunRequest).cookies.set("b", "2"), Response.json((req.clone() as Bun.BunRequest).cookies.get("a"))),
          "/throw": (req: Bun.BunRequest) => {
            req.cookies.set("b", "2");
            throw new Error("bug");
          },
        },
        error: (err: Error) => new Response(err.message, { status: 500 }),
      },
      ["/read", "/set", "/clone", "/throw"].map((path) => ["GET", path, { cookie: "a=1" }]),
    ],
    "reload() replaces the routes, or keeps them if it gets none": [{ routes: { "/a": name("a") }, fetch: fallback }, [["GET", "/a"], ["GET", "/b"], ["GET", "/c"]], [{ routes: { "/b": name("b") } }, { fetch: () => new Response("new") }]],
    "reload() with no routes leaves fetch": [{ routes: { "/a": name("a") }, fetch: fallback }, [["GET", "/a"]], [{ routes: {} }]],
  };
  for (const [what, [options, asks, reloads]] of Object.entries(tables)) {
    test(`as in Bun: ${what}`, async () => {
      const expected = await real(options, asks, reloads);
      expect(await tears(options, asks, reloads)).toEqual(expected);
    });
  }

  test("a route's handler can upgrade a WebSocket", async () => {
    h = serving({ routes: { "/ws/:room": (req: Bun.BunRequest, server: Bun.Server<unknown>) => void server.upgrade(req, { data: req.params }) }, websocket: { open: (ws: { data: unknown; send(s: string): void }) => ws.send(JSON.stringify(ws.data)), message() {} } });
    ok(await h.open());
    const r = ok(await h.deliver({ conn: "client/0", from: "client", to: "server", kind: "ws-open", url: "ws://server.tear.test/ws/a", protocols: [] }));
    expect(json(r.out)).toMatchObject([{ kind: "ws-accept" }, { kind: "ws-message", body: { text: '{"room":"a"}' } }]);
  });

  for (const [what, route] of Object.entries({ "Bun.file()": Bun.file(import.meta.path), "an HTML bundle": { index: "./index.html" } })) {
    test(`${what} as a route fails as unhooked-traffic, on start and on reload() though the app caught the error`, async () => {
      const message = "server: Bun.serve routes to server's /app (only a Response, a handler or false is hooked: handle this path in fetch instead)";
      h = serving({ routes: { "/app": route }, fetch: fallback });
      const start = failed(await h.open()).error;
      expect([start.kind, start.message.startsWith(message)]).toEqual(["unhooked-traffic", true]);
      await h.close();
      h = serving({ fetch: fallback }, [{ routes: { "/app": route } }]);
      ok(await h.open());
      const reload = failed(await h.act(0)).error;
      expect([reload.kind, reload.message.startsWith(message)]).toEqual(["unhooked-traffic", true]);
    });
  }
});
