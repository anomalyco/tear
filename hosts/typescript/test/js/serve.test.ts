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
          if (url.pathname === "/views") {
            const start = (c: ReadableStreamDefaultController) => {
              // Detached before it's read: Bun sends nothing for it, and goes on.
              const detached = new ArrayBuffer(2);
              c.enqueue(new DataView(detached));
              c.enqueue(detached);
              structuredClone(detached, { transfer: [detached] });
              c.enqueue(new DataView(new TextEncoder().encode("-ab-").buffer, 1, 2));
              c.enqueue(new Uint16Array(new Uint8Array([99, 100]).buffer));
              c.close();
            };
            return new Response(new ReadableStream({ start }));
          }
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
    const views = ok(await h.deliver(msg.request("client/1", "client", "server", "GET", "http://server.tear.test/views")));
    expect(json(views.out)).toMatchObject([{ kind: "response", body: { text: "abcd" } }]);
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

  // The header names the handler for HEAD, whose answer has no body.
  const name = (text: string) => (req: Request) => Response.json([text, (req as Bun.BunRequest).params], { headers: { etag: text } });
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
    "a method set to nothing is skipped": [{ routes: { "/a": { GET: undefined, POST: name("post") }, "/b": { GET: undefined }, "/c": { GET: name("get"), PUT: null } }, fetch: fallback }, [["GET", "/a"], ["POST", "/a"], ["GET", "/b"], ["GET", "/c"], ["PUT", "/c"]]],
    "of routes that differ in a parameter's name, a Response wins, then false, then the last one": [
      { routes: { "/a/:x": new Response("x"), "/a/:y": name("y"), "/b/:x": name("x"), "/b/:y": new Response("y"), "/c/:x": false, "/c/:y": name("y"), "/d/:x": false, "/d/:y": new Response("y"), "/e/:x": name("x"), "/e/:y": name("y"), "/f/:x": { GET: new Response("x") }, "/f/:y": { GET: name("y") } }, fetch: fallback },
      ["a", "b", "c", "d", "e", "f"].map((x) => ["GET", `/${x}/1`]),
    ],
    "for HEAD, a Response wins such a tie, and false beats a handler for one method": [
      { routes: { "/a/:x": { GET: name("x") }, "/a/:y": new Response("y"), "/b/:x": false, "/b/:y": { GET: name("y") }, "/c/:x": { GET: new Response("x") }, "/c/:y": { HEAD: name("y") }, "/d/:x": { GET: name("x") }, "/d/:y": name("y") }, fetch: fallback },
      ["a", "b", "c", "d"].flatMap((x) => ["HEAD", "GET"].map((method): Ask => [method, `/${x}/1`])),
    ],
    "for HEAD, the last of two Responses wins such a tie, for one method or for any": [
      { routes: { "/a/:x": { GET: new Response("x") }, "/a/:y": new Response("y"), "/b/:x": { HEAD: new Response("x") }, "/b/:y": new Response("y"), "/c/:x": new Response("x"), "/c/:y": { GET: new Response("y") }, "/d/:x": { GET: new Response("x") }, "/d/:y": new Response("y"), "/d/:z": name("z") }, fetch: fallback },
      ["a", "b", "c", "d"].flatMap((x) => ["HEAD", "GET"].map((method): Ask => [method, `/${x}/1`])),
    ],
    "of wildcards with different names, the one Bun sets first wins: a handler, then false, then a Response": [
      { routes: { "/a/*": name("rest"), "/a/*x": name("x"), "/b/*x": name("x"), "/b/*": name("rest"), "/c/*x": new Response("x"), "/c/*y": name("y"), "/d/*x": false, "/d/*y": name("y"), "/e/*x": new Response("x"), "/e/*y": false, "/f/*x": name("x"), "/f/*y": { GET: name("y") }, "/g/*x": { POST: name("x") }, "/g/*y": name("y") }, fetch: fallback },
      ["a", "b", "c", "d", "e", "f", "g"].flatMap((x) => ["GET", "HEAD", "POST"].map((method): Ask => [method, `/${x}/1`])),
    ],
    "a wildcard set again goes after the others, but for HEAD a Response or false keeps its place": [
      { routes: { "/a/:x/*p": name("x"), "/a/:y/*q": name("y"), "/a/:z/*p": name("z"), "/b/:x/*p": new Response("x"), "/b/:y/*q": new Response("y"), "/b/:z/*p": new Response("z"), "/c/:x/*p": name("x"), "/c/:y/*q": name("y"), "/c/:z/*p": false }, fetch: fallback },
      ["a", "b", "c"].flatMap((x) => ["GET", "HEAD"].map((method): Ask => [method, `/${x}/1/2`])),
    ],
    "method-specific wildcard replacement still moves the wildcard on that method while keeping other methods": [
      { routes: { "/a/:x/*p": { GET: name("x_get"), POST: name("x_post") }, "/a/:y/*q": name("y_any"), "/a/:z/*p": { GET: new Response("z_get") } }, fetch: fallback },
      ["GET", "HEAD", "POST"].map((method): Ask => [method, "/a/1/2"]),
    ],
    "inherited HTTP methods on a route object are ignored": [
      { routes: { "/a/*p": Object.assign(Object.create({ GET: name("proto") }), { POST: name("own_post") }), "/a/*q": { GET: name("q_get") }, "/b": Object.assign(Object.create({ HEAD: new Response("proto_head") }), { GET: name("own_get") }) }, fetch: fallback },
      [["GET", "/a/1"], ["HEAD", "/a/1"], ["POST", "/a/1"], ["GET", "/b"], ["HEAD", "/b"]],
    ],
    "a non-final wildcard holds its place for a later wildcard on the same method": [
      { routes: { "/a/*/b": name("mid"), "/a/*x": name("x"), "/a/*": name("rest"), "/b/:x/*/c": name("mid"), "/b/:y/*q": name("q"), "/b/:z/*": name("z"), "/b/:w/*": name("w"), "/c/*/b": { POST: name("mid") }, "/c/*x": { GET: name("x") }, "/c/*": { GET: name("rest") }, "/*/b": name("root_mid"), "/*x": name("root_x") }, fetch: fallback },
      [["GET", "/a/1"], ["HEAD", "/a/1"], ["POST", "/a/1"], ["GET", "/b/1/2"], ["GET", "/c/1"], ["GET", "/1"]],
    ],
    "a replaced non-final wildcard releases its node unless another child remains": [
      { routes: { "/*/:x": name("m1"), "/*q": name("q"), "/*/:y": name("m2") }, fetch: fallback },
      ["GET", "HEAD", "POST"].map((method): Ask => [method, "/1"]),
    ],
    "a replaced non-final wildcard under a prefix, with two children, or for HEAD": [
      {
        routes: {
          "/a/*/:x": name("m1"), "/a/*q": name("q"), "/a/*/:y": name("m2"), "/a/*": name("s"),
          "/b/*/:x": name("m1"), "/b/*/other": name("o"), "/b/*q": name("q"), "/b/*/:y": name("m2"), "/b/*": name("s"),
          "/c/:x/*/b": name("m1"), "/c/:y/*q": name("q"), "/c/:z/*/b": name("m2"), "/c/:w/*": name("s"),
          "/d/*/:x": name("m1"), "/d/*q": name("q"), "/d/*/:y": new Response("m2"), "/d/*": name("s"),
          "/e/*/:x": { GET: name("m1") }, "/e/*q": name("q"), "/e/*/:y": new Response("m2"), "/e/*": name("s"),
          "/f/:x/*/": name("m1"), "/f/:y/*q": name("q"), "/f/:z/*/": name("m2"), "/f/:w/*": name("s"),
        },
        fetch: fallback,
      },
      ["a", "b", "c", "d", "e", "f"].flatMap((x) => (x === "c" || x === "f" ? ["GET", "HEAD"].map((m): Ask => [m, `/${x}/1/2`]) : ["GET", "HEAD"].map((m): Ask => [m, `/${x}/1`]))),
    ],
    "/* set to false goes after other wildcards, but not for HEAD": [{ routes: { "/*": false, "/*x": new Response("x") }, fetch: fallback }, [["GET", "/1"], ["HEAD", "/1"]]],
    "methods": [
      { routes: { "/m": { GET: name("get"), POST: name("post"), DELETE: new Response("deleted"), PUT: false }, "/h": { GET: name("get"), HEAD: new Response(null, { status: 204 }) }, "/m/:x": { GET: name("one") }, "/m/1": { POST: name("1") }, "/any": name("any"), "/odd": { GET: name("get"), HEAD: true } }, fetch: fallback },
      [["GET", "/m"], ["HEAD", "/m"], ["POST", "/m"], ["DELETE", "/m"], ["PUT", "/m"], ["PATCH", "/m"], ["HEAD", "/h"], ["GET", "/m/1"], ["POST", "/m/1"], ["POST", "/m/2"], ["OPTIONS", "/any"], ["HEAD", "/any"], ["HEAD", "/odd"]],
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
    "if-none-match is read tag by tag": [
      { routes: Object.fromEntries(Object.entries({ empty: "", none: '""', comma: '"a,b"', bare: "a", weak: 'W/"a"', plain: '"a"' }).map(([path, etag]) => [`/${path}`, new Response("x", { headers: { etag } })])) },
      [
        ["GET", "/empty", { "if-none-match": '""' }], ["GET", "/none"], ["GET", "/none", { "if-none-match": '""' }], ["GET", "/comma", { "if-none-match": '"z", "a,b"' }], ["GET", "/comma", { "if-none-match": "a,b" }],
        ...["/bare", "/weak", "/plain"].flatMap((path) => ['"a"', "a", 'W/"a"', '"z", a', '"z,"a"', '"a', '"z";"a"', '"z", *', '"*"'].map((tags): Ask => ["GET", path, { "if-none-match": tags }])),
      ],
    ],
    "an etag of the app's own gets a 304 whatever the body, and a File gets one from Bun": [
      { routes: { "/null": new Response(null, { headers: { etag: '"a"' } }), "/empty": new Response("", { headers: { etag: '"a"' } }), "/disk": new Response(Bun.file(import.meta.path), { headers: { etag: '"a"' } }), "/file": new Response(new File(["f"], "f.txt")) } },
      [...["/null", "/empty", "/disk"].map((path): Ask => ["GET", path, { "if-none-match": '"a"' }]), ["GET", "/empty"], ["GET", "/file"], ["GET", "/file", { "if-none-match": tag("f") }]],
    ],
    "cookies": [
      {
        routes: {
          "/read": (req: Bun.BunRequest) => new Response(req.cookies.get("a")),
          "/set": (req: Bun.BunRequest) => (req.cookies.set("b", "2"), req.cookies.delete("a"), new Response("set", { headers: { "set-cookie": "c=3" } })),
          "/clone": (req: Bun.BunRequest) => {
            const before = req.clone() as Bun.BunRequest;
            req.cookies.set("b", "2");
            const after = req.clone().clone() as Bun.BunRequest;
            after.cookies.delete("a");
            return Response.json([before, req, after].map((r) => [...r.cookies]));
          },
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

  // Bun's own server would report these errors to the test runner.
  const errors: Record<string, (() => unknown) | undefined> = { "no error()": undefined, "an error() that returns nothing": () => undefined, "an error() that throws": () => { throw new Error("again"); }, "an error() that rejects": () => Promise.reject(new Error("again")) };
  for (const [what, error] of Object.entries(errors)) {
    test(`the 500 for a handler that throws, with ${what}, has none of its cookies`, async () => {
      const route = (req: Bun.BunRequest) => {
        req.cookies.set("b", "2");
        throw new Error("bug");
      };
      expect(await tears({ routes: { "/a": route }, error }, [["GET", "/a"]])).toEqual([[500, "Internal Server Error: bug", null, []]]);
    });
  }

  test("what Bun refuses to serve is a TypeError too", async () => {
    const stream = new ReadableStream({ start: (c) => (c.enqueue("x"), c.close()) });
    const refused: Record<string, object> = {
      nothing: {},
      "only false": { routes: { "/a": false } },
      "only a skipped method": { routes: { "/a": { GET: undefined } } },
      "a path without a slash": { routes: { a: fallback } },
      "a path that isn't ASCII": { routes: { "/café": fallback } },
      "a streaming Response": { routes: { "/a": new Response(stream) } },
    };
    const errors = (serve: (options: Options) => unknown) => Object.entries(refused).map(([what, options]) => {
      try {
        serve({ port: 0, ...options } as Options);
        return [what, "served"];
      } catch (err) {
        return [what, (err as Error).name];
      }
    });
    const expected = errors(Bun.serve);
    const reload = (server: Bun.Server<unknown>) => {
      try {
        server.reload({ routes: {} } as Options);
        return "reloaded";
      } catch (err) {
        return (err as Error).name;
      }
    };
    const server = Bun.serve({ port: 0, routes: { "/a": fallback } });
    expected.push(["reload() to nothing", reload(server)]);
    await server.stop(true);
    const host = drive(
      js<unknown[], null>({ runtime: builtins(), start: () => [...errors(Bun.serve), ["reload() to nothing", reload(Bun.serve({ routes: { "/a": fallback } }))]], act: (seen) => seen }),
      "server",
    );
    ok(await host.open());
    expect(ok(await host.act(null)).result).toEqual(expected);
    await host.close();
  });

  test("a streaming Response it refused can fail later", async () => {
    const unhandled: unknown[] = [];
    const seen = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", seen);
    try {
      let stream!: ReadableStreamDefaultController;
      h = serving({ routes: { "/a": new Response(new ReadableStream({ start: (c) => void (stream = c) })) } });
      expect(failed(await h.open()).error.message).toContain("Body must be fully buffered");
      stream.error(new Error("late"));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", seen);
    }
  });

  test("server.fetch() calls the fetch handler reload() set", async () => {
    const host = drive(
      js<Bun.Server<unknown>, null>({
        runtime: builtins(),
        start: () => Bun.serve({ routes: { "/a": fallback } }),
        act: async (server) => {
          server.reload({ fetch: () => new Response("new") });
          return (await server.fetch(new Request("http://server.tear.test/a"))).text();
        },
      }),
      "server",
    );
    ok(await host.open());
    expect(ok(await host.act(null)).result).toBe("new");
    await host.close();
  });

  const ip = { address: "127.0.0.1", family: "IPv4", port: 0 };

  test("server.requestIP() gives the address of a request until it's answered", async () => {
    let seen: unknown[] = [];
    let last!: Request;
    const answer = async (req: Request, server: Bun.Server<unknown>) => {
      last = req;
      seen = [server.requestIP(req)];
      await null;
      seen.push(server.requestIP(req), server.requestIP(req.clone()), server.requestIP(new Request(req.url)));
      setImmediate(() => seen.push(server.requestIP(req)));
      return new Response(new URL(req.url).pathname === "/whole" ? "whole" : new ReadableStream({ start: (c) => c.enqueue("part") }));
    };
    h = drive(
      js<Bun.Server<unknown>, null>({
        runtime: builtins(),
        start: () => Bun.serve({ routes: { "/whole": answer }, fetch: answer }),
        act: (server) => {
          expect(() => server.requestIP({} as Request)).toThrow(TypeError);
          return server.requestIP(last);
        },
      }),
      "server",
    );
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/whole")));
    expect([...seen, ok(await h.act(null)).result]).toEqual([ip, ip, null, null, null, null]);
    ok(await h.deliver(msg.request("client/1", "client", "server", "GET", "http://server.tear.test/stream")));
    expect([...seen, ok(await h.act(null)).result]).toEqual([ip, ip, null, null, ip, ip]);
    ok(await h.deliver(msg.reset("client/1", "client", "server")));
    expect(ok(await h.act(null)).result).toBeNull();
  });

  test("server.requestIP() gives the address of a WebSocket upgrade until it's accepted or refused", async () => {
    const seen: unknown[] = [];
    let last!: Request;
    h = drive(
      js<Bun.Server<unknown>, null>({
        runtime: builtins(),
        start: () =>
          Bun.serve({
            async fetch(req, server) {
              last = req;
              await null;
              seen.push(server.requestIP(req));
              const upgraded = new URL(req.url).pathname === "/ws" && server.upgrade(req, { data: undefined });
              seen.push(server.requestIP(req));
              return upgraded ? undefined : new Response("no", { status: 400 });
            },
            websocket: { message() {} },
          }),
        act: (server) => server.requestIP(last),
      }),
      "server",
    );
    ok(await h.open());
    for (const [i, path] of ["/ws", "/no"].entries()) {
      ok(await h.deliver({ conn: `client/${i}`, from: "client", to: "server", kind: "ws-open", url: `ws://server.tear.test${path}`, protocols: [] }));
      seen.push(ok(await h.act(null)).result);
    }
    expect(seen).toEqual([ip, null, null, ip, ip, null]);
  });

  test("a route's handler can upgrade a WebSocket", async () => {
    h = serving({ routes: { "/ws/:room": (req: Bun.BunRequest, server: Bun.Server<unknown>) => void server.upgrade(req, { data: req.params }) }, websocket: { open: (ws: { data: unknown; send(s: string): void }) => ws.send(JSON.stringify(ws.data)), message() {} } });
    ok(await h.open());
    const r = ok(await h.deliver({ conn: "client/0", from: "client", to: "server", kind: "ws-open", url: "ws://server.tear.test/ws/a", protocols: [] }));
    expect(json(r.out)).toMatchObject([{ kind: "ws-accept" }, { kind: "ws-message", body: { text: '{"room":"a"}' } }]);
  });

  test("as in Bun: WebSocket upgrades follow Bun's handler and /* fallback order", async () => {
    const up = (id: string) => (req: Request, server: Bun.Server<unknown>) => (server.upgrade(req, { data: id }) ? undefined : new Response(id));
    const cases: [string, Record<string, unknown>, string][] = [
      ["/* GET vs /*x GET", { "/*": { GET: up("a") }, "/*x": { GET: up("b") } }, "/1"],
      ["/* any vs /*x GET", { "/*": up("a"), "/*x": { GET: up("b") } }, "/1"],
      ["/* GET alone falls back to fetch", { "/*": { GET: up("a") } }, "/1"],
      ["/:x GET then /:y any", { "/:x": { GET: up("a") }, "/:y": up("b") }, "/1"],
      ["Response does not override a handler for upgrades", { "/a/:x/*p": up("x"), "/a/:y/*q": up("y"), "/a/:z/*p": new Response("z") }, "/a/1/2"],
      ["/*/b reserves /* for Bun's upgrade fallback", { "/*/b": { GET: up("mid") }, "/*x": up("x"), "/*": { GET: up("rest") } }, "/1"],
      ["replaced /*/:x releases /* so /*q wins upgrades", { "/*/:x": up("m1"), "/*q": up("q"), "/*/:y": up("m2") }, "/1"],
      ["replaced /*/:x with another child /*/other keeps /* ahead of /*q", { "/*/:x": up("m1"), "/*/other": up("o"), "/*q": up("q"), "/*/:y": up("m2") }, "/1"],
    ];
    const wsHandlers = { open: (ws: { data: unknown; send(s: string): void; close(): void }) => { ws.send(String(ws.data)); ws.close(); }, message() {} };
    for (const [label, routes, path] of cases) {
      const srv = Bun.serve({ port: 0, routes, fetch: up("fallback"), websocket: wsHandlers } as Bun.Serve.Options<unknown>);
      const realWs = await new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}${path}`);
        let got: string | null = null;
        ws.onmessage = (e) => { got = String(e.data); };
        ws.onerror = () => resolve("ERR");
        ws.onclose = () => resolve(got ?? "CLOSE");
      });
      srv.stop(true);

      const host = serving({ routes, fetch: up("fallback"), websocket: wsHandlers });
      ok(await host.open());
      const out = json(ok(await host.deliver({ conn: "client/0", from: "client", to: "server", kind: "ws-open", url: `ws://server.tear.test${path}`, protocols: [] })).out) as { kind?: string; body?: { text?: string } }[];
      await host.close();
      const msg = out.find((m) => m.kind === "ws-message");
      expect([label, msg?.body?.text]).toEqual([label, realWs]);
    }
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
