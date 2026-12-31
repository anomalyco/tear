/**
 * Review round 2 (`/tmp/opencode/review-sys-s2.md`): B1 drain to quiet, B2 clean global restore,
 * B3 crossing messages and dead nets, SF1 the SystemHost shape, SF2 decision logs and observe.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { types } from "node:util";
import { Effect, Fiber, Layer } from "effect";
import { HttpClient } from "effect/http";
import { type EffectPlatform, effect, effectHost } from "../../src/effect/index.ts";
import { fallbackHandler } from "../../src/effect/system/escape-watch.ts";
import { createVirtualClock, raw } from "../../src/system/index.ts";
import { Driver, MS, T0, URLS, adapterOf, closeDrivers, errorOf, expectOk, request, resultOf } from "./helpers.ts";

afterEach(closeDrivers);

// The globals the hooks touch, as they were when this file loaded.
type Slot = readonly [object, string];
const g = globalThis as unknown as Record<string, object>;
const slots: Slot[] = [
  [globalThis, "Date"],
  [globalThis, "setTimeout"],
  [globalThis, "clearTimeout"],
  [globalThis, "setInterval"],
  [globalThis, "clearInterval"],
  [globalThis, "setImmediate"],
  [globalThis, "clearImmediate"],
  [globalThis, "fetch"],
  [globalThis, "WebSocket"],
  ...Object.getOwnPropertyNames(WebSocket.prototype).map((k): Slot => [WebSocket.prototype, k]),
  [Math, "random"],
  [globalThis.crypto, "randomUUID"],
  [globalThis.crypto, "getRandomValues"],
  [globalThis.performance, "now"],
  [AbortSignal, "timeout"],
  [g["Bun"]!, "sleep"],
];
const snapshot = () => slots.map(([o, k]) => Object.getOwnPropertyDescriptor(o, k));
const original = snapshot();
const expectRestored = () => {
  const now = snapshot();
  slots.forEach(([, k], i) => {
    expect([k, now[i]]).toEqual([k, original[i]]);
    expect([k, now[i]?.value]).toEqual([k, original[i]?.value]);
  });
  // An earlier file may have left a wrapper on the real sockets' prototype before `original` was taken.
  for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(WebSocket.prototype))) {
    expect([k, [d.get, d.set, d.value].some((v) => types.isProxy(v))]).toEqual([k, false]);
  }
  expect(globalThis.Date).toBe(raw.Date);
  expect(fallbackHandler()).toBeNull();
};

describe("B1: run and runEffect drain the node to quiet", () => {
  test("a forkDetach fiber runs to completion before runEffect returns", async () => {
    const rt = effect();
    rt.install(1n, createVirtualClock(T0));
    let ran = false;
    const work = Effect.andThen(
      Effect.yieldNow,
      Effect.sync(() => {
        ran = true;
      }),
    );
    const out = await rt.runEffect("n", Effect.forkDetach(work).pipe(Effect.as(42)), T0);
    expect(out).toEqual({ done: true, value: 42 });
    expect(ran).toBe(true);
    expect(rt.quiet("n").idle).toBe(true);
    rt.uninstall();
  });

  test("RuntimeAdapter.run drains a zero-delay timer and a 30-deep .then() chain (patchBuiltins)", async () => {
    const rt = effect({ patchBuiltins: true });
    rt.install(1n, createVirtualClock(T0));
    const fired: string[] = [];
    const out = await rt.run(
      "n",
      () => {
        setTimeout(() => fired.push("zero"), 0);
        let p = Promise.resolve();
        for (let i = 0; i < 30; i++) p = p.then(() => {});
        void p.then(() => setTimeout(() => fired.push("chained"), 0));
        return 7;
      },
      T0,
    );
    expect(out).toEqual({ done: true, value: 7 });
    expect(fired).toEqual(["zero", "chained"]);
    expect(rt.quiet("n")).toEqual({ idle: true, nextTimerNs: null });
    rt.uninstall();
  });

  test("an effectHost act whose plain chain sets a timer late still replies quiet", async () => {
    const d = new Driver(
      effectHost({
        runtime: effect({ patchBuiltins: true }),
        layer: (tear) => tear.runtime,
        act: () =>
          Effect.sync(() => {
            let p = Promise.resolve();
            for (let i = 0; i < 30; i++) p = p.then(() => {});
            void p.then(() => setTimeout(() => {}, 10));
            return "ok";
          }),
        observe: () => Effect.succeed(null),
      }),
      "client",
    );
    expectOk(await d.open());
    const acted = expectOk(await d.act(null));
    expect(resultOf(acted)).toBe("ok");
    expect(acted.nextTimerNs).toBe(T0 + 10n * MS);
  });
});

describe("B2: the hooks restore every global, and the fallback handler clears", () => {
  test("install + uninstall restores every descriptor", () => {
    const rt = effect({ patchBuiltins: true });
    rt.install(1n, createVirtualClock(T0));
    rt.attach("n");
    expect(globalThis.Date).not.toBe(raw.Date);
    expect(fallbackHandler()).not.toBeNull();
    rt.uninstall();
    expectRestored();
  });

  test("closing a mixed effectHost restores them too", async () => {
    const d = new Driver(
      effectHost({ runtime: effect({ patchBuiltins: true }), layer: (tear) => tear.runtime, act: () => Effect.sync(() => Date.now()), observe: () => Effect.succeed(null) }),
      "client",
    );
    expectOk(await d.open());
    expect(resultOf(expectOk(await d.act(null)))).toBe(Number(T0 / MS));
    expectOk(await d.close());
    expectRestored();
    expect(Math.abs(Date.now() - raw.dateNow())).toBeLessThan(1000);
  });

  test("two adapters share the hooks: they stay until the last one uninstalls", () => {
    const a = effect();
    const b = effect();
    a.install(1n, createVirtualClock(T0));
    b.install(2n, createVirtualClock(T0));
    a.uninstall();
    expect(globalThis.Date).not.toBe(raw.Date);
    b.uninstall();
    expectRestored();
  });
});

const clientHost = () =>
  effectHost({
    layer: (tear) => tear.httpClient.pipe(Layer.provideMerge(tear.runtime)),
    act: (a: "timeout" | "two-evil" | "ok") =>
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        if (a === "timeout") {
          return yield* client.get(`${URLS.server}/hello`).pipe(Effect.timeout("1 second"), Effect.as("answered"), Effect.catch(() => Effect.succeed("timed out")));
        }
        if (a === "two-evil") {
          // Both requests go out before either fails, and the act itself fails.
          yield* Effect.all([client.get("http://evil.test/one"), client.get("http://evil.test/two")], { concurrency: 2 });
          return "both sent";
        }
        return "ok";
      }),
    observe: () => Effect.succeed(null),
  });

describe("B3: crossing messages, dead nets, and failures that don't leak", () => {
  test("messages crossing a locally aborted request are ignored", async () => {
    const d = new Driver(clientHost(), "client");
    expectOk(await d.open());
    expectOk(await d.act("timeout"));
    const fired = expectOk(await d.timers(T0 + 1000n * MS));
    expect(fired.out).toEqual([{ conn: "client/1", from: "client", to: "server", kind: "reset", reason: "aborted" }]);
    const to = { conn: "client/1", from: "server", to: "client" } as const;
    for (const m of [
      { ...to, kind: "response" as const, status: 200, headers: {}, stream: true as const },
      { ...to, kind: "chunk" as const, body: { text: "late" } },
      { ...to, kind: "end" as const },
      { ...to, kind: "reset" as const, reason: "cut" },
    ]) {
      const r = expectOk(await d.deliver(m));
      expect(r.out).toEqual([]);
    }
    // A connection the node never had is still a protocol error.
    expect(errorOf(await d.deliver({ conn: "client/9", from: "server", to: "client", kind: "end" })).kind).toBe("protocol");
  });

  test("a cut reset after the server already answered is ignored", async () => {
    const d = new Driver(
      effectHost({ layer: (tear) => tear.httpServer.pipe(Layer.provideMerge(tear.runtime)), observe: () => Effect.succeed(null) }),
      "server",
    );
    expectOk(await d.open());
    // No routes: the request gets a 503 or 404 response, and the connection closes.
    const answered = expectOk(await d.deliver(request("client", "client/1", "server", "GET", `${URLS.server}/x`)));
    expect(answered.out.map((m) => m.kind)).toEqual(["response"]);
    expect(expectOk(await d.deliver({ conn: "client/1", from: "client", to: "server", kind: "reset", reason: "cut" })).out).toEqual([]);
  });

  test("close and evict silence the old net: a late abort never reaches the next trial", async () => {
    for (const end of ["close", "evict"] as const) {
      const host = clientHost();
      const d = new Driver(host, "client");
      expectOk(await d.open());
      const platform = adapterOf(host) as EffectPlatform;
      const ac = new AbortController();
      void platform.net!.fetch(`${URLS.server}/late`, { signal: ac.signal }).catch(() => {});
      platform.drainOut();
      if (end === "close") {
        expectOk(await d.close());
        expectOk(await d.open());
      } else {
        expectOk(await d.dispatcher.handle(90, { op: "evict", node: "client", nowNs: T0 }));
      }
      ac.abort();
      await Promise.resolve();
      expect([end, platform.drainOut()]).toEqual([end, []]);
    }
  });

  test("two failures in one turn: the second doesn't fail the next request", async () => {
    const d = new Driver(clientHost(), "client");
    expectOk(await d.open());
    const failed = errorOf(await d.act("two-evil"));
    expect(failed.kind).toBe("unhooked-traffic");
    expect(resultOf(expectOk(await d.act("ok")))).toBe("ok");
  });
});

/** Stage 1b's discovery rule (`mbt/typescript/src/system.ts` on systems-1b-runner). */
function hostNodes(name: string, h: { nodes?: readonly string[]; platform?: unknown }): string[] {
  if (h.nodes !== undefined) return [...h.nodes];
  const p = h.platform as { nodes?: () => { name: string }[] } | undefined;
  if (typeof p === "object" && p !== null && typeof p.nodes === "function") return p.nodes().map((n) => n.name);
  return [name];
}

describe("SF1: effectHost is a Stage 1b SystemHost", () => {
  const base = { layer: (tear: { runtime: Layer.Layer<never> }) => tear.runtime, observe: () => Effect.succeed(null) };
  test("nodes is data or absent, never a method; one node named after the host by default", () => {
    const pure = effectHost({ layer: (tear) => tear.runtime, observe: base.observe });
    expect(typeof (pure as { nodes?: unknown }).nodes).not.toBe("function");
    expect(hostNodes("client", pure)).toEqual(["client"]);
    expect(hostNodes("x", effectHost({ name: "solo", layer: (tear) => tear.runtime, observe: base.observe }))).toEqual(["solo"]);
    expect(pure.platform !== undefined && pure.runtime !== undefined && typeof pure.serve === "function").toBe(true);
  });

  test("mixed or pure, a host preloads @tear/host/preload and @tear/host/preload-builtins (a pure one's built-ins are watched)", () => {
    expect(effectHost({ runtime: effect({ patchBuiltins: true }), layer: (tear) => tear.runtime, observe: base.observe }).preload).toEqual([
      "@tear/host/preload",
      "@tear/host/preload-builtins",
    ]);
    expect(effectHost({ layer: (tear) => tear.runtime, observe: base.observe }).preload).toEqual(["@tear/host/preload", "@tear/host/preload-builtins"]);
  });
});

const race = (names: string[]) =>
  Effect.gen(function* () {
    const order: string[] = [];
    const fibers = [];
    for (const n of names) fibers.push(yield* Effect.forkChild(Effect.andThen(Effect.yieldNow, Effect.sync(() => order.push(n))).pipe(Effect.withSpan(n))));
    for (const f of fibers) yield* Fiber.join(f);
    return order;
  });

describe("SF2: decision logs and observe", () => {
  test("a drained log carries no stale labels", async () => {
    const host = effectHost({ layer: (tear) => tear.runtime, act: () => race(["a", "b"]), observe: () => Effect.succeed(null) });
    const d = new Driver(host, "server");
    expectOk(await d.open());
    const acted = expectOk(await d.act(null));
    expect(acted.decisions.runtime.labels).toBeDefined();
    expect(host.runtime.drainDecisions("server")).toEqual({ decisions: [], forced: 0 });
  });

  test("observe runs in default order, not on the last request's schedule", async () => {
    const host = effectHost({ layer: (tear) => tear.runtime, act: () => Effect.succeed("nothing to race"), observe: () => race(["a", "b", "c", "d"]) });
    const d = new Driver(host, "server");
    expectOk(await d.open());
    const replay = [0, 1, 2, 3, 4, 5].map((at) => ({ at, pick: 1 }));
    expectOk(await d.act(null, { runtime: { replay } }));
    expect(resultOf(expectOk(await d.settle()))).toEqual(["a", "b", "c", "d"]);
  });
});
