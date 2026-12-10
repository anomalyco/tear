/** Review round 2 of Stage 3b (review-sys-3b.md): the blockers B1 and B2. */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { IncomingMessage, ServerResponse } from "node:http";
import { js } from "../../src/js/index.ts";
import { effect, effectHost } from "../../src/effect/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { Driver } from "../effect-system/helpers.ts";
import { MS, T, drive, failed, json, msg, ok } from "./helpers.ts";

let open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const h of open.reverse()) await h.close();
  open = [];
});
const track = <H extends { close(): Promise<unknown> }>(h: H) => (open.push(h), h);

describe("B1: unref'd timers don't break quiet, and observe never fires them", () => {
  test("T moves 50 ms past an unref'd timer without a timers turn: settle is clean and doesn't fire it; the next act does", async () => {
    const fired: number[] = [];
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "arm") (setTimeout(() => fired.push(Date.now()), 10) as unknown as { unref(): void }).unref();
            return [...fired];
          },
          observe: () => ({ fired: [...fired] }),
        }),
        "server",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act({ kind: "arm" })).nextTimerNs).toBeNull();
    const later = T + 50n * MS;
    const s = ok(await h.send({ op: "settle", node: "server", nowNs: later }));
    expect(s.result).toEqual({ fired: [] });
    const a = ok(await h.send({ op: "act", node: "server", nowNs: later, action: { kind: "look" }, schedules: {} }));
    expect(a.result).toEqual([Number(T / MS) + 10]);
  });
});

describe("B2: a js() host's network target is scoped to its own requests", () => {
  function pair() {
    const server = track(
      drive(
        js<null, unknown>({ runtime: builtins(), start: () => null, act: () => "ok" }),
        "server",
      ),
    );
    const mixed = track(
      new Driver(
        effectHost({
          runtime: effect({ patchBuiltins: true }),
          layer: (tear) => tear.runtime,
          act: (a: string) =>
            Effect.sync(() => {
              if (a === "fetch") void fetch("http://server.tear.test/hello").catch(() => {});
              if (a === "spawn") {
                try {
                  Bun.spawn(["ls"]);
                } catch {
                  return "caught";
                }
              }
              return "done";
            }),
          observe: () => Effect.succeed(null),
        }),
        "mixed",
      ),
    );
    return { server, mixed };
  }

  test("a main module's top-level Bun.serve, loaded while the start-up waits on module I/O, is still captured", async () => {
    const h = track(drive(js({ runtime: builtins(), main: new URL("./fixtures/serve-main.ts", import.meta.url) }), "server"));
    ok(await h.open());
    const r = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/")));
    expect(json(r.out)[0]).toMatchObject({ kind: "response", status: 200, body: { text: "from main" } });
  });

  test("the effectHost's fetch goes to its own outbox, not the js() host's", async () => {
    const { server, mixed } = pair();
    ok(await server.open());
    ok(await mixed.open());
    const m = ok(await mixed.act("fetch"));
    expect(json(m.out).map((x: { from: string; to: string; kind: string }) => `${x.kind} ${x.from}>${x.to}`)).toEqual(["request mixed>server"]);
    expect(ok(await server.act({})).out).toEqual([]);
  });

  test("an escape inside the effectHost fails the effectHost's request, not the js() host's", async () => {
    const { server, mixed } = pair();
    ok(await server.open());
    ok(await mixed.open());
    expect(failed(await mixed.act("spawn")).error.kind).toBe("unhooked-traffic");
    expect(ok(await server.act({})).result).toBe("ok");
  });
});

