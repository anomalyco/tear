import { afterEach, describe, expect, test } from "bun:test";
import { Clock, Context, Effect, Fiber, Layer, Random, Scheduler, Tracer } from "effect";
import { SecureRandom, WebCrypto } from "effect/crypto";
import { type EffectPlatform, effect, effectHost } from "../../src/effect/index.ts";
import { adapterOf, closeDrivers, Driver, MS, T0, errorOf, expectOk, resultOf } from "./helpers.ts";

afterEach(closeDrivers);

class Counter extends Context.Service<Counter, { readonly n: number }>()("test/Counter") {}

type Probe = "ids" | "sleep" | "race" | "native-tracer" | "webcrypto-default" | "uuidv7-unsafe" | "default-scheduler" | "services";

const probe = (kind: Probe): Effect.Effect<unknown, unknown, SecureRandom.SecureRandom> => {
    switch (kind) {
      case "ids": return Effect.gen(function* () {
        const sr = yield* SecureRandom.SecureRandom;
        const v4 = yield* sr.uuidV4();
        const v7 = yield* sr.uuidV7();
        const ulid = yield* sr.ulid;
        const bytes = Array.from(yield* sr.randomBytes(4));
        const rnd = yield* Random.next;
        const crypto = yield* WebCrypto.WebCrypto;
        const uuid = crypto.randomUUID();
        const span = yield* Effect.withSpan(Effect.currentSpan, "probe");
        const now = yield* Clock.currentTimeMillis;
        return { v4, v7, ulid, bytes, rnd, uuid, traceId: span.traceId, spanId: span.spanId, now };
      });
      case "sleep": return Effect.gen(function* () {
        yield* Effect.sleep("2 seconds");
        return { woke: yield* Clock.currentTimeMillis };
      });
      case "race": return Effect.gen(function* () {
        const order: string[] = [];
        const a = yield* Effect.forkChild(Effect.andThen(Effect.yieldNow, Effect.sync(() => order.push("a"))));
        const b = yield* Effect.forkChild(Effect.andThen(Effect.yieldNow, Effect.sync(() => order.push("b"))));
        yield* Fiber.join(a);
        yield* Fiber.join(b);
        return order;
      });
      case "native-tracer":
        // Effect's own tracer draws span IDs from Math.random (Hex.random): the watch catches it.
        return Effect.withSpan(Effect.currentSpan, "probe").pipe(
          Effect.map((span) => span.spanId),
          Effect.provideService(Tracer.Tracer, Tracer.nativeTracer),
        );
      case "webcrypto-default":
        // SecureRandom over the default WebCrypto reads globalThis.crypto.
        return Effect.gen(function* () {
          const sr = yield* SecureRandom.SecureRandom;
          return yield* sr.uuidV4();
        }).pipe(Effect.provide(SecureRandom.layerWebCrypto), Effect.provideService(WebCrypto.WebCrypto, globalThis.crypto));
      case "uuidv7-unsafe":
        return Effect.sync(() => SecureRandom.uuidV7Unsafe());
      case "default-scheduler":
        // Effect's default MixedScheduler yields with setImmediate/setTimeout.
        return Effect.yieldNow.pipe(Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler()));
      case "services":
        return Effect.map(Effect.context<never>(), (ctx) => ({
          counter: Context.getOption(ctx, Counter)._tag,
          secure: Context.getOption(ctx, SecureRandom.SecureRandom)._tag,
        }));
    }
};

function host(layerKind: "merge" | "provide" = "merge") {
  if (layerKind === "provide") {
    return effectHost({
      layer: (tear) => Layer.succeed(Counter, { n: 1 }).pipe(Layer.provide(tear.runtime)),
      observe: () => Effect.succeed(null),
    });
  }
  return effectHost({
    layer: (tear) => Layer.succeed(Counter, { n: 1 }).pipe(Layer.provideMerge(tear.runtime)),
    act: (a: Probe) => probe(a),
    observe: () => Effect.succeed(null),
  });
}

async function run(kind: Probe, seed = 7n, node = "server") {
  const d = new Driver(host(), node);
  expectOk(await d.open({ seed }));
  return { d, reply: await d.act(kind) };
}

describe("tear.runtime: Clock, Random, SecureRandom, WebCrypto, Tracer, Scheduler", () => {
  test("ids are seeded per (trial seed, node), read T, and never touch a watched global", async () => {
    const a = resultOf(expectOk((await run("ids")).reply)) as Record<string, unknown>;
    const again = resultOf(expectOk((await run("ids")).reply));
    const otherSeed = resultOf(expectOk((await run("ids", 8n)).reply)) as Record<string, unknown>;
    const otherNode = resultOf(expectOk((await run("ids", 7n, "client")).reply)) as Record<string, unknown>;
    expect(again).toEqual(a);
    for (const k of ["v4", "v7", "ulid", "uuid", "traceId", "spanId"] as const) {
      expect(otherSeed[k]).not.toEqual(a[k]);
      expect(otherNode[k]).not.toEqual(a[k]);
    }
    expect(a["now"]).toBe(Number(T0 / MS));
    // UUIDv7 and ULID carry T (2026-01-01T00:00:00Z) as their timestamp.
    expect(parseInt(String(a["v7"]).replace(/-/g, "").slice(0, 12), 16)).toBe(Number(T0 / MS));
    expect(String(a["v4"])[14]).toBe("4");
    expect(String(a["traceId"])).toMatch(/^[0-9a-f]{32}$/);
    expect(String(a["spanId"])).toMatch(/^[0-9a-f]{16}$/);
  });

  test("a sleep becomes nextTimerNs and wakes on a timers turn at T", async () => {
    const d = new Driver(host(), "server");
    expectOk(await d.open());
    const acted = expectOk(await d.act("sleep"));
    expect("pending" in acted && acted.pending).toBe(true);
    expect(acted.nextTimerNs).toBe(T0 + 2000n * MS);
    const woke = expectOk(await d.timers(T0 + 2000n * MS));
    expect(woke.done).toEqual([{ id: 2, result: { woke: Number(T0 / MS) + 2000 } }]);
    expect(woke.nextTimerNs).toBeNull();
  });

  test("fiber order is the runtime stream: decisions are logged and replay", async () => {
    const d = new Driver(host(), "server");
    expectOk(await d.open());
    const first = expectOk(await d.act("race"));
    expect(resultOf(first)).toEqual(["a", "b"]);
    // The last choice point is a against b (the earlier one, the parent against a).
    const points = first.decisions.runtime.decisions;
    expect(points.length).toBeGreaterThanOrEqual(1);
    const at = points.length - 1;
    expect(points[at]!.runnable.length).toBe(2);
    // Deviate there: b runs first, and the log records it.
    const swapped = expectOk(await d.act("race", { runtime: { replay: [{ at, pick: 1 }] } }));
    expect(resultOf(swapped)).toEqual(["b", "a"]);
    expect(swapped.decisions.runtime.decisions[at]?.pick).toBe(1);
  });

  test("Layer.provideMerge keeps tear.runtime and the app's services in the built context; provide doesn't", async () => {
    const merged = new Driver(host("merge"), "server");
    expectOk(await merged.open());
    expect(resultOf(expectOk(await merged.act("services")))).toEqual({ counter: "Some", secure: "Some" });
    expect(((adapterOf(merged.host) as EffectPlatform).context as Context.Context<never> | null) !== null).toBe(true);
    const provided = new Driver(host("provide"), "server");
    expectOk(await provided.open());
    // The fiber context still has tear's services (every fiber runs on tear's runtime), but the
    // built context lost them: Layer.provide discards its dependencies' output.
    const ctx = (adapterOf(provided.host) as EffectPlatform).context as Context.Context<never>;
    expect(Context.getOption(ctx, SecureRandom.SecureRandom)._tag).toBe("None");
    expect(Context.getOption((adapterOf(merged.host) as EffectPlatform).context as Context.Context<never>, SecureRandom.SecureRandom)._tag).toBe("Some");
  });
});

describe("the escape watch catches Effect's own escapes when tear's services are missing (B1)", () => {
  test("the native tracer's span IDs come from Math.random", async () => {
    const err = errorOf((await run("native-tracer")).reply);
    expect(err.kind).toBe("unhooked-time");
    expect(err.message).toContain("Math.random()");
    expect(err.message).toContain("Hex");
  });

  test("SecureRandom over the default WebCrypto reads crypto.getRandomValues", async () => {
    const err = errorOf((await run("webcrypto-default")).reply);
    expect(err.kind).toBe("unhooked-time");
    expect(err.message).toContain("crypto.getRandomValues()");
  });

  test("SecureRandom.uuidV7Unsafe reads Date.now", async () => {
    const err = errorOf((await run("uuidv7-unsafe")).reply);
    expect(err.kind).toBe("unhooked-time");
    // It draws its random bytes from globalThis.crypto first, then reads Date.now().
    expect(err.message).toMatch(/Date\.now\(\)|crypto\.getRandomValues\(\)/);
    expect(err.message).toContain("SecureRandom");
  });

  test("Effect's default MixedScheduler yields on a global timer", async () => {
    const err = errorOf((await run("default-scheduler")).reply);
    expect(err.kind).toBe("unhooked-time");
    expect(err.message).toMatch(/setImmediate\(\)|setTimeout\(\)/);
    expect(err.message).toContain("Scheduler");
  });
});

describe("Layer construction runs on tear's runtime", () => {
  test("a layer that forks, sleeps and draws IDs while building trips nothing, and its sleep is tear's", async () => {
    let built = "";
    const Boot = Layer.effectDiscard(
      Effect.gen(function* () {
        const sr = yield* SecureRandom.SecureRandom;
        built = yield* sr.ulid;
        yield* Effect.forkScoped(Effect.sleep("30 millis"));
        yield* Effect.yieldNow;
        yield* Effect.withSpan(Effect.void, "boot");
      }),
    );
    const h = effectHost({
      layer: (tear) => Boot.pipe(Layer.provideMerge(tear.runtime)),
      observe: () => Effect.succeed(null),
    });
    const d = new Driver(h, "server");
    const opened = expectOk(await d.open());
    expect(built).toMatch(/^[0-9A-Z]{26}$/);
    // The scoped sleep is a virtual timer on T, not a real one.
    expect(opened.timers["server"]).toBe(T0 + 30n * MS);
  });

  test("the adapter's runtime is the effect() runtime, patching nothing by default", () => {
    expect(effect().patchBuiltins).toBe(false);
    expect(effect({ patchBuiltins: true }).patchBuiltins).toBe(true);
  });
});

describe("purge and the generic run", () => {
  test("evict purges the node's fibers and sleeps without running finalizers; the next act rebuilds", async () => {
    let finalized = 0;
    let builds = 0;
    const h = effectHost({
      layer: (tear) =>
        Layer.effectDiscard(Effect.sync(() => {
          builds += 1;
        })).pipe(Layer.provideMerge(tear.runtime)),
      act: () =>
        Effect.forkDetach(
          Effect.sleep("1 second").pipe(
            Effect.ensuring(
              Effect.sync(() => {
                finalized += 1;
              }),
            ),
          ),
        ).pipe(Effect.as("forked")),
      observe: () => Effect.succeed(null),
    });
    const d = new Driver(h, "server");
    expectOk(await d.open());
    expect(expectOk(await d.act(null)).nextTimerNs).toBe(T0 + 1000n * MS);
    const evicted = expectOk(await d.dispatcher.handle(99, { op: "evict", node: "server", nowNs: T0 }));
    expect(evicted.timers).toEqual({});
    expect(finalized).toBe(0);
    expect(builds).toBe(1);
    expectOk(await d.act(null));
    expect(builds).toBe(2);
    expect(finalized).toBe(0);
  });

  test("RuntimeAdapter.run runs a plain invocation on the node's runtime", async () => {
    const rt = effect();
    const { createVirtualClock } = await import("../../src/system/index.ts");
    rt.install(1n, createVirtualClock(T0));
    rt.begin("n", undefined);
    const ran = await rt.run("n", () => Promise.resolve(41).then((x) => x + 1), T0);
    expect(ran).toEqual({ done: true, value: 42 });
    expect(rt.quiet("n")).toEqual({ idle: true, nextTimerNs: null });
    expect(rt.drainDecisions("n")).toEqual({ decisions: [], forced: expect.any(Number) });
    expect(rt.drainDecisions("n")).toEqual({ decisions: [], forced: 0 });
    rt.uninstall();
  });
});
