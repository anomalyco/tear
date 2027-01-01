/** Review round 2 of Stage 3b (review-sys-3b.md): the should-fix items SF1 and SF2. */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { IncomingMessage, ServerResponse } from "node:http";
import { js } from "../../src/js/index.ts";
import { effect, effectHost } from "../../src/effect/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { raw } from "../../src/system/index.ts";
import { Driver } from "../effect-system/helpers.ts";
import { MS, T, drive, failed, json, msg, ok } from "./helpers.ts";

let open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const h of open.reverse()) await h.close();
  open = [];
});
const track = <H extends { close(): Promise<unknown> }>(h: H) => (open.push(h), h);

describe("SF1: node:http and the unanswered-at-quiet check", () => {
  test("a request waiting on an accepted inbound WebSocket isn't flagged", async () => {
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => {
            let wake: (() => void) | null = null;
            Bun.serve({
              fetch(req, srv) {
                if (new URL(req.url).pathname === "/ws") return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
                return new Promise<Response>((r) => (wake = () => r(new Response("woken"))));
              },
              websocket: { message: () => wake?.() },
            });
            return null;
          },
          observe: () => "observed",
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver({ conn: "peer/0", from: "peer", to: "server", kind: "ws-open", url: "ws://server.tear.test/ws", protocols: [] }));
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/wait")));
    expect(ok(await h.settle()).result).toBe("observed");
  });

  test("a request is flagged beside a client WebSocket closed while connecting, which stays CLOSING on Node", async () => {
    let socket: WebSocket | undefined;
    const h = track(
      drive(
        js<null, unknown>({
          engine: "node",
          runtime: builtins(),
          start: async () => {
            const http = await import("node:http");
            http
              .createServer(() => {
                socket = new WebSocket("ws://client.tear.test/");
                socket.close();
              })
              .listen(8080);
            return null;
          },
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/hang")));
    expect(socket?.readyState).toBe(WebSocket.CLOSING);
    expect(failed(await h.settle()).error.message).toContain("client/0 still unanswered at quiet");
  });

  test("start-up isn't over at a client WebSocket closed while connecting", async () => {
    let started = false;
    const start = async () => {
      new WebSocket("ws://client.tear.test/").close();
      await new Promise((resolve) => raw.setTimeout(resolve, 50)); // work tear doesn't see
      started = true;
      return null;
    };
    const h = track(drive(js<null, unknown>({ engine: "node", runtime: builtins(), start }), "server"));
    ok(await h.open());
    expect(started).toBe(true);
  });

  function nodeServer(log: unknown[]) {
    return track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          checks: { unansweredAtQuiet: false },
          start: async () => {
            const http = await import("node:http");
            http
              .createServer((req: IncomingMessage, res: ServerResponse) => {
                if (req.url === "/reset") {
                  res.writeHead(205);
                  res.end("a 205 has no body");
                  return;
                }
                req.on("close", () => log.push(["req close", res.destroyed]));
              })
              .listen(80);
            return null;
          },
        }),
        "server",
      ),
    );
  }

  test("205 (like 101, 204 and 304) answers with no body, whatever the app wrote", async () => {
    const h = nodeServer([]);
    ok(await h.open());
    const r = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/reset")));
    expect(json(r.out)).toEqual([{ conn: "client/0", from: "server", to: "client", kind: "response", status: 205, headers: {}, body: { text: "" } }]);
  });

  test("on a client reset, the response is destroyed before the request's close event", async () => {
    const log: unknown[] = [];
    const h = nodeServer(log);
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/hold")));
    ok(await h.deliver(msg.reset("client/0", "client", "server")));
    expect(log).toEqual([["req close", true]]);
  });
});

describe("SF2: unref'd patched timers under effect({ patchBuiltins: true }), and Bun.file(fd)", () => {
  test("an unref'd timer doesn't pin nextTimerNs; settle past it doesn't fire it; the next turn does; ref() pins it again", async () => {
    const fired: number[] = [];
    let handle: { unref(): unknown; ref(): unknown; hasRef(): boolean } | null = null;
    const d = track(
      new Driver(
        effectHost({
          runtime: effect({ patchBuiltins: true }),
          layer: (tear) => tear.runtime,
          act: (a: string) =>
            Effect.sync(() => {
              if (a === "arm") {
                handle = setInterval(() => fired.push(Date.now()), 10) as unknown as typeof handle;
                handle!.unref();
                return handle!.hasRef();
              }
              if (a === "ref") {
                handle!.ref();
                return handle!.hasRef();
              }
              return [...fired];
            }),
          observe: () => Effect.sync(() => ({ fired: [...fired] })),
        }),
        "mixed",
      ),
    );
    ok(await d.open());
    const armed = ok(await d.act("arm"));
    expect((armed as { result?: unknown }).result).toBe(false);
    expect(armed.nextTimerNs).toBeNull();
    d.now = T + 25n * MS;
    expect((ok(await d.settle()) as { result?: unknown }).result).toEqual({ fired: [] });
    const ms = Number(T / MS);
    expect((ok(await d.act("look")) as { result?: unknown }).result).toEqual([ms + 10, ms + 20]);
    const r = ok(await d.act("ref"));
    expect(r.nextTimerNs).toBe(T + 30n * MS);
  });

  test("unref() on a one-shot timer that already fired keeps nothing dormant", async () => {
    const fired: number[] = [];
    let handle: { unref(): unknown } | null = null;
    const d = track(
      new Driver(
        effectHost({
          runtime: effect({ patchBuiltins: true }),
          layer: (tear) => tear.runtime,
          act: (a: string) =>
            Effect.sync(() => {
              if (a === "arm") handle = setTimeout(() => fired.push(Date.now()), 10) as unknown as typeof handle;
              if (a === "unref") handle!.unref();
              return [...fired];
            }),
          observe: () => Effect.succeed(null),
        }),
        "mixed",
      ),
    );
    ok(await d.open());
    expect(ok(await d.act("arm")).nextTimerNs).toBe(T + 10n * MS);
    ok(await d.timers(T + 10n * MS));
    ok(await d.act("unref"));
    d.now = T + 100n * MS;
    expect((ok(await d.timers(T + 100n * MS)) as { nextTimerNs: bigint | null }).nextTimerNs).toBeNull();
    expect((ok(await d.act("look")) as { result?: unknown }).result).toEqual([Number(T / MS) + 10]);
  });

  test("Bun.file(fd) isn't tracked as local I/O (an fd may be a pipe, like tear's channel)", async () => {
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => null,
          act: () => {
            const byFd = Bun.file(0);
            const byPath = Bun.file("/etc/hostname");
            return [Object.hasOwn(byFd, "text"), Object.hasOwn(byPath, "text")];
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act({})).result).toEqual([false, true]);
  });
});
