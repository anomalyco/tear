import { afterEach, afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { Clock, Context, Effect, Layer, PubSub, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { effectHost } from "../../src/effect/index.ts";
import { bodyOf, bytesOf } from "../../src/effect/system/index.ts";
import type { Message } from "../../src/system/index.ts";
import { closeDrivers, Driver, MS, T0, URLS, errorOf, expectOk, request, resultOf, textOf } from "./helpers.ts";

afterEach(closeDrivers);

// Nothing in this file may bind an OS port.
const realServe = Bun.serve;
beforeAll(() => {
  (Bun as { serve: unknown }).serve = () => {
    throw new Error("Bun.serve called: tear.httpServer must not bind a port");
  };
});
afterAll(() => {
  (Bun as { serve: unknown }).serve = realServe;
});

class Bus extends Context.Service<Bus, { readonly pubsub: PubSub.PubSub<string>; interrupted: boolean }>()("test/Bus") {
  static readonly layer = Layer.effect(
    Bus,
    Effect.map(PubSub.unbounded<string>(), (pubsub) => ({ pubsub, interrupted: false })),
  );
}

const encoder = new TextEncoder();
/** Made here because tear refuses `node:vm` inside a trial. */
const foreign: ArrayBuffer = runInNewContext("Uint8Array.of(103).buffer");
const shared = new SharedArrayBuffer(1);
new Uint8Array(shared)[0] = 104;
const Routes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/hello",
    Effect.flatMap(Clock.currentTimeMillis, (now) => HttpServerResponse.json({ hello: "world", now })),
  ),
  HttpRouter.add(
    "GET",
    "/events",
    Effect.gen(function* () {
      const bus = yield* Bus;
      const events = Stream.fromPubSub(bus.pubsub).pipe(
        Stream.takeWhile((e) => e !== "close"),
        Stream.map((e) => encoder.encode(`data: ${e}\n\n`)),
      );
      return HttpServerResponse.stream(events, { contentType: "text/event-stream" });
    }),
  ),
  HttpRouter.add(
    "GET",
    "/ndjson",
    Effect.sync(() => {
      const lines = Stream.fromIterable([1, 2, 3]).pipe(
        Stream.tap(() => Effect.sleep("20 millis")),
        Stream.map((n) => encoder.encode(`{"n":${n}}\n`)),
      );
      return HttpServerResponse.stream(lines, { contentType: "application/x-ndjson" });
    }),
  ),
  HttpRouter.add(
    "GET",
    "/parts",
    Effect.sync(() => {
      const parts = Stream.fromIterable(["a", "b", "c"]).pipe(Stream.map((p) => encoder.encode(p)));
      return HttpServerResponse.stream(parts, { contentType: "text/plain" });
    }),
  ),
  HttpRouter.add(
    "GET",
    "/strings",
    Effect.sync(() => {
      const body = new ReadableStream({
        start: (c) => {
          c.enqueue("a");
          c.enqueue(encoder.encode("b").buffer);
          c.enqueue(new Uint16Array(encoder.encode("cd").buffer));
          c.enqueue(new DataView(encoder.encode("-ef-").buffer, 1, 2));
          c.enqueue(foreign);
          c.enqueue(shared);
          c.close();
        },
      });
      return HttpServerResponse.raw(new Response(body));
    }),
  ),
  HttpRouter.add("GET", "/number", Effect.sync(() => HttpServerResponse.raw(new Response(new ReadableStream({ start: (c) => c.enqueue(5) }))))),
  HttpRouter.add(
    "GET",
    "/number-later",
    Effect.sync(() => {
      const parts = Stream.concat(
        Stream.fromIterable([encoder.encode("a")]),
        Stream.fromEffect(Effect.sleep("20 millis").pipe(Effect.as(5 as unknown as Uint8Array))),
      );
      return HttpServerResponse.stream(parts, { contentType: "text/plain" });
    }),
  ),
  HttpRouter.add(
    "GET",
    "/used",
    Effect.promise(async () => {
      const used = new Response("a");
      await used.text();
      return HttpServerResponse.raw(used);
    }),
  ),
  HttpRouter.add(
    "GET",
    "/part-used",
    Effect.promise(async () => {
      const used = new Response("a");
      const reader = used.body!.getReader();
      await reader.read();
      reader.releaseLock();
      return HttpServerResponse.raw(used);
    }),
  ),
  HttpRouter.add(
    "GET",
    "/breaks",
    Effect.sync(() => {
      const parts = Stream.concat(
        Stream.fromIterable([encoder.encode("a")]),
        Stream.fromEffect(Effect.sleep("20 millis").pipe(Effect.andThen(Effect.die(new Error("broke"))))),
      );
      return HttpServerResponse.stream(parts, { contentType: "text/plain" });
    }),
  ),
  HttpRouter.add(
    "POST",
    "/publish",
    Effect.gen(function* () {
      const bus = yield* Bus;
      const req = yield* HttpServerRequest.HttpServerRequest;
      const body = (yield* req.json) as { events: string[] };
      for (const e of body.events) yield* PubSub.publish(bus.pubsub, e);
      return yield* HttpServerResponse.json({ published: body.events.length });
    }),
  ),
  HttpRouter.add(
    "GET",
    "/slow",
    Effect.gen(function* () {
      const bus = yield* Bus;
      return yield* Effect.never.pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            bus.interrupted = true;
          }),
        ),
      );
    }),
  ),
);

const serverHost = () =>
  effectHost({
    layer: (tear) =>
      HttpRouter.serve(Routes, { disableLogger: true, disableListenLog: true }).pipe(
        Layer.provideMerge(Bus.layer),
        Layer.provide(tear.httpServer),
        Layer.provideMerge(tear.runtime),
      ),
    observe: () => Bus.use((bus) => Effect.succeed({ interrupted: bus.interrupted })),
  });

type ClientAct = "get" | "timeout" | "evil" | "sse" | "fetch-ref";

const clientHost = () =>
  effectHost({
    layer: (tear) => tear.httpClient.pipe(Layer.provideMerge(tear.runtime)),
    act: (a: ClientAct, ctx) =>
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const server = ctx.urls["server"]!;
        switch (a) {
          case "get":
            return yield* Effect.flatMap(client.get(`${server}/hello`), (r) => r.json);
          case "timeout":
            return yield* client.get(`${server}/hello`).pipe(Effect.timeout("1 second"), Effect.as("answered"), Effect.catch(() => Effect.succeed("timed out")));
          case "evil":
            return yield* client.get("http://evil.test/steal").pipe(Effect.as("sent"));
          case "sse": {
            const res = yield* client.get(`${server}/events`);
            const chunks = yield* res.stream.pipe(Stream.decodeText(), Stream.runCollect);
            return chunks.join("");
          }
          case "fetch-ref":
            return (yield* FetchHttpClient.Fetch) === globalThis.fetch ? "global fetch" : "switch fetch";
        }
      }),
    observe: () => Effect.succeed(null),
  });

const outOf = (reply: { out: readonly Message[] }) => reply.out;

describe("tear.httpServer: HttpRouter served in-band", () => {
  test("HttpServer.make + toWebHandlerWith: a JSON route answers a request message, no port bound", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    const reply = expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/hello`)));
    const [res] = outOf(reply);
    expect(res).toMatchObject({ conn: "client/1", from: "server", to: "client", kind: "response", status: 200 });
    expect(JSON.parse(textOf(res!))).toEqual({ hello: "world", now: Number(T0 / MS) });
  });

  test("SSE: a turn's events go out as one chunk per connection; an open stream doesn't block quiet", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    const opened = expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/events`)));
    expect(outOf(opened)).toEqual([
      { conn: "client/1", from: "server", to: "client", kind: "response", status: 200, headers: expect.any(Object), stream: true },
    ]);
    const pub = expectOk(await d.deliver(request("client", "client/2", "server", "POST", `${URLS.server}/publish`, { events: ["a", "b", "c"] })));
    const kinds = outOf(pub).map((m) => `${m.conn}:${m.kind}`);
    expect(kinds).toEqual(["client/2:response", "client/1:chunk"]);
    expect(textOf(outOf(pub)[1]!)).toBe("data: a\n\ndata: b\n\ndata: c\n\n");
    // Settling observes only: the open stream is not work.
    expectOk(await d.settle());
    const last = expectOk(await d.deliver(request("client", "client/3", "server", "POST", `${URLS.server}/publish`, { events: ["d", "close"] })));
    expect(outOf(last).map((m) => `${m.conn}:${m.kind}`)).toEqual(["client/3:response", "client/1:chunk", "client/1:end"]);
    expect(textOf(outOf(last)[1]!)).toBe("data: d\n\n");
  });

  test("a body that sleeps between parts is streamed, whatever its content type", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    const opened = expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/ndjson`)));
    expect(outOf(opened)).toMatchObject([{ kind: "response", status: 200, headers: { "content-type": "application/x-ndjson" }, stream: true }]);
    expect(opened.nextTimerNs).toBe(T0 + 20n * MS);
    const got: string[] = [];
    for (const ms of [20n, 40n, 60n]) {
      for (const m of outOf(expectOk(await d.timers(T0 + ms * MS)))) got.push(m.kind === "chunk" ? textOf(m) : m.kind);
    }
    expect(got).toEqual(['{"n":1}\n', '{"n":2}\n', '{"n":3}\n', "end"]);
  });

  test("a streamed body that ends within the turn is still one whole response", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    const out = outOf(expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/parts`))));
    expect(out.map((m) => m.kind)).toEqual(["response"]);
    expect(textOf(out[0]!)).toBe("abc");
  });

  test("a body of strings, buffers and views is read as bytes", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    const strings = outOf(expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/strings`))));
    expect(strings.map((m) => m.kind)).toEqual(["response"]);
    expect(textOf(strings[0]!)).toBe("abcdefgh");
  });

  test.each(["/used", "/part-used", "/number"])("a body that can't be sent answers 500: %s", async (path) => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    const out = outOf(expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}${path}`))));
    expect(out).toMatchObject([{ conn: "client/1", kind: "response", status: 500 }]);
  });

  test("a chunk that isn't bytes resets a stream already sent", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/number-later`)));
    expect(outOf(expectOk(await d.timers(T0 + 20n * MS)))).toMatchObject([{ conn: "client/1", kind: "reset", reason: expect.stringContaining("neither bytes nor text") }]);
  });

  test("a body that fails after its first turn resets the connection", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    const opened = outOf(expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/breaks`))));
    expect(opened.map((m) => m.kind)).toEqual(["response", "chunk"]);
    expect(outOf(expectOk(await d.timers(T0 + 20n * MS)))).toMatchObject([{ conn: "client/1", kind: "reset", reason: expect.stringContaining("broke") }]);
  });

  test("a client that leaves a sleeping stream stops it", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/ndjson`)));
    const left = expectOk(await d.deliver({ conn: "client/1", from: "client", to: "server", kind: "reset", reason: "aborted" }));
    expect(outOf(left)).toEqual([]);
    expect(left.nextTimerNs).toBeNull();
  });

  test("a reset from the client interrupts the request's fiber", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    expect(outOf(expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/slow`))))).toEqual([]);
    expectOk(await d.deliver({ conn: "client/1", from: "client", to: "server", kind: "reset", reason: "aborted" }));
    expect(resultOf(expectOk(await d.settle()))).toEqual({ interrupted: true });
  });
});

describe("tear.httpClient: HttpClient over the switch", () => {
  test("a request becomes a message; the delivered response completes the pending act", async () => {
    const d = new Driver(clientHost(), "client");
    expectOk(await d.open());
    const acted = expectOk(await d.act("get"));
    expect("pending" in acted).toBe(true);
    const [req] = outOf(acted);
    expect(req).toMatchObject({ conn: "client/1", from: "client", to: "server", kind: "request", method: "GET", url: `${URLS.server}/hello` });
    // HttpClient's trace headers come from the seeded tracer, the same every trial.
    const traceparent = req!.kind === "request" ? req!.headers["traceparent"] : undefined;
    expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    const res = expectOk(
      await d.deliver({ conn: "client/1", from: "server", to: "client", kind: "response", status: 200, headers: { "content-type": "application/json" }, body: { text: '{"ok":1}' } }),
    );
    expect(res.done).toEqual([{ id: 2, result: { ok: 1 } }]);
    const again = new Driver(clientHost(), "client");
    expectOk(await again.open());
    const req2 = outOf(expectOk(await again.act("get")))[0]!;
    expect(req2.kind === "request" ? req2.headers["traceparent"] : null).toBe(traceparent!);
  });

  test("FetchHttpClient.Fetch is the switch fetch, not the global", async () => {
    const d = new Driver(clientHost(), "client");
    expectOk(await d.open());
    expect(resultOf(expectOk(await d.act("fetch-ref")))).toBe("switch fetch");
  });

  test("an interrupted request (Effect.timeout on tear's clock) aborts its signal and sends reset", async () => {
    const d = new Driver(clientHost(), "client");
    expectOk(await d.open());
    const acted = expectOk(await d.act("timeout"));
    expect(acted.nextTimerNs).toBe(T0 + 1000n * MS);
    const fired = expectOk(await d.timers(T0 + 1000n * MS));
    expect(outOf(fired)).toEqual([{ conn: "client/1", from: "client", to: "server", kind: "reset", reason: "aborted" }]);
    expect(fired.done).toEqual([{ id: 2, result: "timed out" }]);
  });

  test("a streamed response reads its chunks until end", async () => {
    const d = new Driver(clientHost(), "client");
    expectOk(await d.open());
    expectOk(await d.act("sse"));
    const to = { conn: "client/1", from: "server", to: "client" } as const;
    expectOk(await d.deliver({ ...to, kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true }));
    expectOk(await d.deliver({ ...to, kind: "chunk", body: { text: "data: a\n\n" } }));
    const end = expectOk(await d.deliver({ ...to, kind: "end" }));
    expect(end.done).toEqual([{ id: 2, result: "data: a\n\n" }]);
  });

  test("a destination outside open.urls fails the request as unhooked-traffic", async () => {
    const d = new Driver(clientHost(), "client");
    expectOk(await d.open());
    const err = errorOf(await d.act("evil"));
    expect(err.kind).toBe("unhooked-traffic");
    expect(err.message).toContain("http://evil.test/steal");
  });
});

test("HttpServer's address names the node, not a port", async () => {
  const d = new Driver(
    effectHost({
      layer: (tear) => tear.httpServer.pipe(Layer.provideMerge(tear.runtime)),
      act: () => HttpServer.HttpServer.use((s) => Effect.succeed(s.address)),
      observe: () => Effect.succeed(null),
    }),
    "server",
  );
  expectOk(await d.open());
  expect(resultOf(expectOk(await d.act(null)))).toMatchObject({ _tag: "UnixPathAddress", path: "tear/server" });
});

test("effectHost(): a leading UTF-8 BOM is kept byte for byte in message bodies", () => {
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
  const body = bodyOf(bom);
  expect(body).toEqual({ text: "\uFEFFa" });
  expect([...bytesOf(body)]).toEqual([...bom]);
});
