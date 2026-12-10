/**
 * `js()` across a peer's restart and a warm re-open: a WebSocket upgrade still pending when its
 * peer resets is dropped (S4-04), `JsPlatform.open` re-opens without the dispatcher (S4-08), and
 * `keepModules` refuses a `main` without `start` and keeps one `XMLHttpRequest` class (S5-11).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { type Message, type SystemOpenRequest, createVirtualClock } from "../../src/system/index.ts";
import { T, URLS, drive, json, msg, ok } from "./helpers.ts";

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

const wsOpen = (conn: string): Message => ({ conn, from: "client", to: "server", kind: "ws-open", url: "ws://server.tear.test/room", protocols: [] });
const wsText = (conn: string, text: string): Message => ({ conn, from: "client", to: "server", kind: "ws-message", body: { text } });

describe("S4-04: an upgrade pending when its peer resets", () => {
  for (const answer of ["refuses", "upgrades"] as const) {
    test(`a stale handler that then ${answer} leaves the restarted peer's connection alone`, async () => {
      const log: unknown[] = [];
      let calls = 0;
      let signal: AbortSignal | null = null;
      const h = track(
        drive(
          js<{ log: unknown[] }, { kind: string }>({
            runtime: builtins(),
            start: () => {
              Bun.serve<{ gen: number }, never>({
                port: 3000,
                async fetch(req, server) {
                  const gen = ++calls;
                  if (gen === 1) {
                    signal = req.signal;
                    // An auth check on another service: the peer restarts meanwhile.
                    await fetch("http://llm.tear.test/auth");
                    if (answer === "refuses") return new Response("no", { status: 403 });
                  }
                  return server.upgrade(req, { data: { gen } }) ? undefined : new Response("no", { status: 400 });
                },
                websocket: {
                  open(ws) {
                    log.push(["open", ws.data.gen]);
                  },
                  message(ws, m) {
                    log.push(["message", ws.data.gen, String(m)]);
                  },
                },
              });
              return { log };
            },
            act: (app) => app.log.splice(0),
          }),
          "server",
        ),
      );
      ok(await h.open());
      const first = ok(await h.deliver(wsOpen("client/0")));
      const auth = json(first.out) as { conn: string; url: string }[];
      expect(auth.map((m) => m.url)).toEqual(["http://llm.tear.test/auth"]);
      // The client restarts: the cut resets generation 1, and the new process reuses the name.
      ok(await h.deliver(msg.reset("client/0", "client", "server")));
      expect((signal as AbortSignal | null)?.aborted).toBe(true);
      const second = ok(await h.deliver(wsOpen("client/0")));
      expect(json(second.out)).toEqual([{ conn: "client/0", from: "server", to: "client", kind: "ws-accept", protocol: null }]);
      // Generation 1's handler settles now.
      const late = ok(await h.deliver(msg.response(auth[0]!.conn, "llm", "server", "{}")));
      expect(json(late.out).filter((m: { conn: string }) => m.conn === "client/0")).toEqual([]);
      ok(await h.deliver(wsText("client/0", "hi")));
      expect(ok(await h.act({ kind: "log" })).result).toEqual([
        ["open", 2],
        ["message", 2, "hi"],
      ]);
    });
  }
});

describe("S4-04: what a cancelled upgrade's handler sees", () => {
  /** A server whose first upgrade waits on an auth check, logging what its handler sees. */
  function slowServer(seen: unknown[]) {
    return track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => {
            Bun.serve<null, never>({
              port: 3000,
              async fetch(req, server) {
                req.signal.addEventListener("abort", () => {
                  seen.push("abort");
                  // App code reacting to the abort runs on the node: its timer fires and its
                  // traffic goes out in the same turn.
                  setTimeout(() => seen.push("timer"), 0);
                  void fetch("http://llm.tear.test/cleanup").catch(() => {});
                });
                await fetch("http://llm.tear.test/auth");
                seen.push(["upgrade", server.upgrade(req, { data: null })]);
                return undefined;
              },
              websocket: { message() {} },
            });
            return null;
          },
          act: () => null,
        }),
        "server",
      ),
    );
  }

  test("server.upgrade() returns false once the peer reset, and the abort runs on the node", async () => {
    const seen: unknown[] = [];
    const h = slowServer(seen);
    ok(await h.open());
    const auth = json(ok(await h.deliver(wsOpen("client/0"))).out) as { conn: string }[];
    const reset = ok(await h.deliver(msg.reset("client/0", "client", "server")));
    expect(seen).toEqual(["abort", "timer"]);
    expect(json(reset.out).map((m: { url?: string }) => m.url)).toEqual(["http://llm.tear.test/cleanup"]);
    const late = ok(await h.deliver(msg.response(auth[0]!.conn, "llm", "server", "{}")));
    expect(seen).toEqual(["abort", "timer", ["upgrade", false]]);
    expect(json(late.out).filter((m: { conn: string }) => m.conn === "client/0")).toEqual([]);
  });

  test("closing the trial drops a pending upgrade without running the app's abort listeners", async () => {
    const seen: unknown[] = [];
    const h = slowServer(seen);
    ok(await h.open());
    ok(await h.deliver(wsOpen("client/0")));
    ok(await h.close());
    expect(seen).toEqual([]);
  });
});

describe("S4-08: JsPlatform.open re-opens a warm platform by itself", () => {
  test("a second open installs the runtime again instead of failing", async () => {
    const runtime = builtins();
    const host = js<{ n: number }, { kind: string }, unknown>({ runtime, node: "solo", start: () => ({ n: 0 }), act: (app) => ++app.n });
    const platform = host.platform();
    const req = (seed: bigint): SystemOpenRequest => ({ op: "open", seed, nowNs: T, nodes: ["solo"], urls: URLS, dataDir: "/tmp/opencode/tear-bun-trial", bug: null, restart: false });
    const first = createVirtualClock(T);
    runtime.install(1n, first);
    await platform.open(req(1n), runtime, first);
    expect(await platform.act("solo", { kind: "bump" }, undefined)).toEqual({ kind: "done", result: 1 });
    const second = createVirtualClock(T);
    await platform.open(req(2n), runtime, second);
    expect(await platform.act("solo", { kind: "bump" }, undefined)).toEqual({ kind: "done", result: 1 });
    await platform.close();
  });
});

describe("S5-11: keepModules", () => {
  test("a main without start is refused when the host is made, not in trial 2", () => {
    expect(() => js({ runtime: builtins(), main: new URL("./fixtures/pid-main.ts", import.meta.url), keepModules: true })).toThrow(
      "js({ keepModules: true }) needs start",
    );
    expect(() => js({ runtime: builtins(), main: new URL("./fixtures/pid-main.ts", import.meta.url), start: () => null, keepModules: true })).not.toThrow();
  });

  test("XMLHttpRequest is one class across trials, so a kept reference still matches instanceof", async () => {
    const seen: unknown[] = [];
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: () => {
            const g = globalThis as unknown as { XMLHttpRequest: new () => object };
            seen.push(g.XMLHttpRequest);
            const Kept = seen[0] as new () => object;
            return new Kept() instanceof g.XMLHttpRequest;
          },
        }),
        "client",
      ),
    );
    for (let trial = 0; trial < 2; trial++) {
      ok(await h.open({ seed: BigInt(trial + 1) }));
      expect(ok(await h.act({ kind: "xhr" })).result).toBe(true);
      ok(await h.close());
    }
    expect(seen[0]).toBe(seen[1]);
  });
});
