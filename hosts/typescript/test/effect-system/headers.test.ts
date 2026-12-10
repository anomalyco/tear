/** S3-08: repeated headers (`Set-Cookie`) cross the switch losslessly through effectHost(). */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { HttpClient, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { effectHost } from "../../src/effect/index.ts";
import type { Message } from "../../src/system/index.ts";
import { Driver, URLS, closeDrivers, expectOk } from "./helpers.ts";

afterEach(closeDrivers);

const COOKIES = ["session=abc; Path=/; HttpOnly", "theme=dark; Path=/"];

const Routes = HttpRouter.add(
  "GET",
  "/cookies",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    return HttpServerResponse.text(String(req.headers["x-many"])).pipe(
      HttpServerResponse.setHeader("set-cookie", COOKIES[0]!),
      HttpServerResponse.setCookieUnsafe("theme", "dark", { path: "/" }),
    );
  }),
);

const serverHost = () =>
  effectHost({
    layer: (tear) => HttpRouter.serve(Routes, { disableLogger: true, disableListenLog: true }).pipe(Layer.provide(tear.httpServer), Layer.provideMerge(tear.runtime)),
    observe: () => Effect.succeed(null),
  });

const clientHost = () =>
  effectHost({
    layer: (tear) => tear.httpClient.pipe(Layer.provideMerge(tear.runtime)),
    act: (_a: "get", ctx) =>
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const res = yield* client.get(`${ctx.urls["server"]!}/cookies`);
        const cookies = Object.values(res.cookies.cookies).map((c) => `${c.name}=${c.value}`);
        return { cookies, many: res.headers["x-many"] };
      }),
    observe: () => Effect.succeed(null),
  });

describe("effectHost(): repeated headers", () => {
  test("tear.httpServer sends every Set-Cookie, in order, and reads a repeated request header combined", async () => {
    const d = new Driver(serverHost(), "server");
    expectOk(await d.open());
    const reply = expectOk(
      await d.deliver({ conn: "client/1", from: "client", to: "server", kind: "request", method: "GET", url: `${URLS.server}/cookies`, headers: { "x-many": ["a", "b"] }, body: null }),
    );
    const [res] = reply.ok ? reply.out : [];
    expect(res).toMatchObject({ kind: "response", status: 200, body: { text: "a, b" } });
    expect((res as Extract<Message, { kind: "response" }>).headers["set-cookie"]).toEqual(COOKIES);
  });

  test("tear.httpClient sees every Set-Cookie", async () => {
    const d = new Driver(clientHost(), "client");
    expectOk(await d.open());
    expectOk(await d.act("get"));
    const done = expectOk(
      await d.deliver({ conn: "client/1", from: "server", to: "client", kind: "response", status: 200, headers: { "set-cookie": COOKIES, "x-many": ["a", "b"] }, body: { text: "ok" } }),
    );
    expect(done.ok && done.done).toEqual([{ id: 2, result: { cookies: ["session=abc", "theme=dark"], many: "a, b" } }]);
  });
});
