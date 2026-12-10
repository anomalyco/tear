/** Review round 3 of Stage 3b (review-sys-3b-real.md): B1, SF1 and SF3. */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { IncomingMessage, ServerResponse } from "node:http";
import { js } from "../../src/js/index.ts";
import { effect, effectHost } from "../../src/effect/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { hooksInstalled } from "../../src/system/hooks.ts";
import { deterministicRuntimeActive } from "../../src/system/preload.ts";
import { Driver, URLS } from "../effect-system/helpers.ts";
import { MS, T, drive, msg, ok } from "./helpers.ts";

let open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const h of open.reverse()) await h.close();
  open = [];
});
const track = <H extends { close(): Promise<unknown> }>(h: H) => (open.push(h), h);

describe("B1: a node:http streamed response the client reset takes writes and end() quietly", () => {
  test("write() and end() after a client reset are no-ops, not 'Controller is already closed' defects", async () => {
    const state: { res: ServerResponse | null; wrote: unknown[] } = { res: null, wrote: [] };
    const h = track(
      drive(
        js<typeof state, { kind: string }>({
          runtime: builtins(),
          start: async () => {
            const http = await import("node:http");
            http
              .createServer((_req: IncomingMessage, res: ServerResponse) => {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write("data: hello\n\n");
                state.res = res;
              })
              .listen(80);
            return state;
          },
          act: (app, a) => {
            if (a.kind === "write") app.wrote.push(app.res!.write("data: late\n\n"));
            if (a.kind === "end") app.res!.end();
            return [app.res!.destroyed, app.res!.writableEnded, ...app.wrote];
          },
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/event")));
    ok(await h.deliver(msg.reset("client/0", "client", "server", "cut")));
    const w = ok(await h.act({ kind: "write" }));
    expect(w.result).toEqual([true, false, false]);
    expect(w.out).toEqual([]);
    const e = ok(await h.act({ kind: "end" }));
    expect(e.result).toEqual([true, true, false]);
    expect(e.out).toEqual([]);
  });
});

describe("SF1: an effectHost whose open fails before its trial exists still uninstalls the hooks", () => {
  test("open naming two nodes fails, and the hook table and finalizers are back to normal", async () => {
    const d = new Driver(effectHost({ layer: (tear) => tear.runtime, observe: () => Effect.succeed(null) }), "client");
    const r = await d.dispatcher.handle(1, {
      op: "open",
      seed: 1n,
      nowNs: T,
      nodes: ["a", "b"],
      urls: URLS,
      dataDir: "/tmp/opencode",
      bug: null,
      restart: false,
    });
    expect(r.ok).toBe(false);
    expect(hooksInstalled()).toBe(false);
    expect(deterministicRuntimeActive()).toBe(false);
  });

  test("an env hook that throws during open does too", async () => {
    const d = new Driver(
      effectHost({
        layer: (tear) => tear.runtime,
        env: () => {
          throw new Error("bad env");
        },
        observe: () => Effect.succeed(null),
      }),
      "client",
    );
    expect((await d.open()).ok).toBe(false);
    expect(hooksInstalled()).toBe(false);
    expect(deterministicRuntimeActive()).toBe(false);
  });
});

describe("SF3: patched timers under effect({ patchBuiltins: true }) have real ids and refresh()", () => {
  function mixed() {
    const fired: number[] = [];
    let handle: { refresh(): unknown } | null = null;
    const d = track(
      new Driver(
        effectHost({
          runtime: effect({ patchBuiltins: true }),
          layer: (tear) => tear.runtime,
          act: (a: string) =>
            Effect.sync(() => {
              if (a === "ids") {
                const x = setTimeout(() => fired.push(1), 10);
                const y = setTimeout(() => fired.push(2), 20);
                clearTimeout(+x as unknown as Parameters<typeof clearTimeout>[0]);
                return [typeof +x, +x !== +y];
              }
              if (a === "arm") handle = setTimeout(() => fired.push(Date.now()), 30) as unknown as typeof handle;
              if (a === "refresh") handle!.refresh();
              return [...fired];
            }),
          observe: () => Effect.succeed(null),
        }),
        "mixed",
      ),
    );
    return d;
  }

  test("clearTimeout(+handle) clears the timer the number names", async () => {
    const d = mixed();
    ok(await d.open());
    const r = ok(await d.act("ids"));
    expect((r as { result?: unknown }).result).toEqual(["number", true]);
    expect(r.nextTimerNs).toBe(T + 20n * MS);
    ok(await d.timers(T + 20n * MS));
    expect((ok(await d.act("look")) as { result?: unknown }).result).toEqual([2]);
  });

  test("refresh() re-arms the timer at now + delay", async () => {
    const d = mixed();
    ok(await d.open());
    expect(ok(await d.act("arm")).nextTimerNs).toBe(T + 30n * MS);
    ok(await d.timers(T + 20n * MS));
    const r = ok(await d.act("refresh"));
    expect(r.nextTimerNs).toBe(T + 50n * MS);
    ok(await d.timers(T + 50n * MS));
    expect((ok(await d.act("look")) as { result?: unknown }).result).toEqual([Number(T / MS) + 50]);
  });
});
