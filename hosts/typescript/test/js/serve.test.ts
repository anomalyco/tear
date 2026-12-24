import { afterEach, describe, expect, test } from "bun:test";
import { js, rawNet } from "../../src/js/index.ts";
import { raw } from "../../src/system/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { drive, json, msg, ok } from "./helpers.ts";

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
