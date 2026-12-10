import { afterEach, describe, expect, test } from "bun:test";
import { Clock, Effect, Layer, Random } from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpClient, HttpRouter, HttpServerResponse } from "effect/http";
import { effectHost } from "../../src/effect/index.ts";
import { closeDrivers, Driver, MS, T0, URLS, errorOf, expectOk, request, textOf } from "./helpers.ts";

afterEach(closeDrivers);

type Direct =
  | "Date.now"
  | "new Date"
  | "Date()"
  | "performance.now"
  | "setTimeout"
  | "setInterval"
  | "setImmediate"
  | "AbortSignal.timeout"
  | "Bun.sleep"
  | "Math.random"
  | "crypto.randomUUID"
  | "crypto.getRandomValues"
  | "fetch"
  | "WebSocket";

// Each call is kept out of tail position: JavaScriptCore's proper tail calls would drop this frame.
function callDirect(what: Direct): unknown {
  const v = direct0(what);
  return v;
}

function direct0(what: Direct): unknown {
  let out: unknown;
  switch (what) {
    case "Date.now":
      out = Date.now();
      break;
    case "new Date":
      out = new Date().getTime();
      break;
    case "Date()":
      out = Date();
      break;
    case "performance.now":
      out = performance.now();
      break;
    case "setTimeout":
      out = setTimeout(() => {}, 10);
      break;
    case "setInterval":
      out = setInterval(() => {}, 10);
      break;
    case "setImmediate":
      out = setImmediate(() => {});
      break;
    case "AbortSignal.timeout":
      out = AbortSignal.timeout(10);
      break;
    case "Bun.sleep":
      out = Bun.sleep(10);
      break;
    case "Math.random":
      out = Math.random();
      break;
    case "crypto.randomUUID":
      out = crypto.randomUUID();
      break;
    case "crypto.getRandomValues":
      out = crypto.getRandomValues(new Uint8Array(4));
      break;
    case "fetch":
      out = fetch(`${URLS.server}/hello`);
      break;
    case "WebSocket":
      out = new WebSocket("ws://server.tear.test/");
      break;
  }
  return out;
}

const direct = () =>
  effectHost({
    layer: (tear) => tear.httpClient.pipe(Layer.provideMerge(tear.runtime)),
    // The app swallows the throw: the request must fail anyway.
    act: (what: Direct) => Effect.sync(() => callDirect(what)).pipe(Effect.as("swallowed"), Effect.catchDefect(() => Effect.succeed("swallowed"))),
    observe: () => Effect.succeed(null),
  });

const cases: [Direct, "unhooked-time" | "unhooked-traffic", RegExp][] = [
  ["Date.now", "unhooked-time", /Date\.now\(\)/],
  ["new Date", "unhooked-time", /new Date\(\)/],
  ["Date()", "unhooked-time", /Date\(\)/],
  ["performance.now", "unhooked-time", /performance\.now\(\)/],
  ["setTimeout", "unhooked-time", /setTimeout\(\)/],
  ["setInterval", "unhooked-time", /setInterval\(\)/],
  ["setImmediate", "unhooked-time", /setImmediate\(\)/],
  ["AbortSignal.timeout", "unhooked-time", /AbortSignal\.timeout\(\)/],
  ["Bun.sleep", "unhooked-time", /Bun\.sleep\(\)/],
  ["Math.random", "unhooked-time", /Math\.random\(\)/],
  ["crypto.randomUUID", "unhooked-time", /crypto\.randomUUID\(\)/],
  ["crypto.getRandomValues", "unhooked-time", /crypto\.getRandomValues\(\)/],
  ["fetch", "unhooked-traffic", /fetch\(http:\/\/server\.tear\.test\/hello\)/],
  ["WebSocket", "unhooked-traffic", /new WebSocket\(ws:\/\/server\.tear\.test\/\)/],
];

describe("pure effect(): a direct global call during a turn fails the request, naming the call site", () => {
  for (const [what, kind, api] of cases) {
    test(what, async () => {
      const d = new Driver(direct(), "client");
      expectOk(await d.open());
      const err = errorOf(await d.act(what));
      expect(err.kind).toBe(kind);
      expect(err.message).toMatch(api);
      // The call site is the app's line, in this file.
      expect(err.message).toMatch(/direct0 \(.*escape-watch\.test\.ts:\d+:\d+\)/);
    });
  }

  test("outside a run the globals are the real ones (a watch, not a patch)", async () => {
    const d = new Driver(direct(), "client");
    expectOk(await d.open());
    const before = Date.now();
    expect(Math.abs(Date.now() - before)).toBeLessThan(1000);
    expect(new Date().getFullYear()).toBeGreaterThanOrEqual(2026);
    expect(typeof Math.random()).toBe("number");
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
    expect(new Date(0).toISOString()).toBe("1970-01-01T00:00:00.000Z");
    expect(new Date(0) instanceof Date).toBe(true);
  });
});

describe("Effect 4.1.0's own internals under tear's layers trip nothing", () => {
  test("HttpRouter (with its logger), HttpClient, Clock, Random, SecureRandom, Tracer, forkScoped and sleep", async () => {
    const Routes = HttpRouter.add(
      "POST",
      "/work",
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const sr = yield* SecureRandom.SecureRandom;
        const id = yield* sr.uuidV7();
        const ulid = yield* sr.ulid;
        const r = yield* Random.nextInt;
        // Scoped to the request: interrupted when the response is sent.
        yield* Effect.forkScoped(Effect.sleep("5 millis"));
        // Detached: outlives the request, as a virtual timer.
        yield* Effect.forkDetach(Effect.sleep("7 millis"));
        yield* Effect.sleep("0 millis");
        yield* Effect.logInfo("working", id);
        const llm = yield* Effect.flatMap(client.post(`${URLS.llm}/v1/chat`), (res) => res.text).pipe(Effect.withSpan("llm"));
        const now = yield* Clock.currentTimeMillis;
        return yield* HttpServerResponse.json({ id, ulid, r, llm, now });
      }),
    );
    const d = new Driver(
      effectHost({
        // The default HttpRouter.serve: request logger and listen log on.
        layer: (tear) =>
          HttpRouter.serve(Routes).pipe(Layer.provide(tear.httpServer), Layer.provide(tear.httpClient), Layer.provideMerge(tear.runtime)),
        observe: () => Effect.succeed(null),
      }),
      "server",
    );
    expectOk(await d.open());
    const got = expectOk(await d.deliver(request("client", "client/1", "server", "POST", `${URLS.server}/work`, {})));
    const llmReq = got.out.find((m) => m.to === "llm");
    expect(llmReq).toMatchObject({ kind: "request", method: "POST", url: `${URLS.llm}/v1/chat` });
    const done = expectOk(
      await d.deliver({ conn: llmReq!.conn, from: "llm", to: "server", kind: "response", status: 200, headers: {}, body: { text: "hi" } }),
    );
    const res = done.out.find((m) => m.kind === "response");
    expect(JSON.parse(textOf(res!))).toMatchObject({ llm: "hi", now: Number(T0 / MS) });
    expect(done.nextTimerNs).toBe(T0 + 7n * MS);
  });
});
