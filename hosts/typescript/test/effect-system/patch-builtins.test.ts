import { afterEach, describe, expect, test } from "bun:test";
import { Clock, Effect, Layer, Random } from "effect";
import { effect, effectHost } from "../../src/effect/index.ts";
import { closeDrivers, Driver, MS, T0, URLS, expectOk, resultOf } from "./helpers.ts";

afterEach(closeDrivers);

// Plain code, as a UI library would write it: no Effect, direct globals.
const plain = {
  fired: [] as number[],
  responses: [] as string[],
  schedule(): void {
    setTimeout(() => {
      plain.fired.push(Date.now());
      void fetch(`${URLS.server}/flush`, { method: "POST", body: "batch" })
        .then((r) => r.text())
        .then((t) => plain.responses.push(t));
    }, 10);
  },
};

type MixedAct = "clocks" | "schedule" | "random" | "interval" | "plain-await";

const mixed = () =>
  effectHost({
    runtime: effect({ patchBuiltins: true }),
    layer: (tear) => tear.httpClient.pipe(Layer.provideMerge(tear.runtime)),
    act: (a: MixedAct) =>
      Effect.gen(function* () {
        switch (a) {
          case "clocks": {
            const effectNow = yield* Clock.currentTimeMillis;
            const mono = yield* Clock.currentTimeNanos;
            return { effectNow, dateNow: Date.now(), newDate: new Date().getTime(), perf: performance.now(), mono: String(mono) };
          }
          case "schedule":
            plain.schedule();
            return "scheduled";
          case "random":
            return { math: Math.random(), effect: yield* Random.next, uuid: crypto.randomUUID() };
          case "interval": {
            const ticks: number[] = [];
            const h = setInterval(() => {
              ticks.push(Date.now());
              if (ticks.length === 3) clearInterval(h);
            }, 20);
            return yield* Effect.promise(
              () =>
                new Promise<number[]>((resolve) => {
                  setTimeout(() => resolve(ticks), 100);
                }),
            );
          }
          case "plain-await":
            return yield* Effect.promise(async () => {
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
              await Bun.sleep(5);
              return Date.now();
            });
        }
      }),
    observe: () => Effect.succeed({ fired: plain.fired.length, responses: [...plain.responses] }),
  });

describe("effect({ patchBuiltins: true }): plain globals on the node's clock, seed and switch", () => {
  test("Date, new Date and performance.now read the same T as Effect's Clock", async () => {
    const d = new Driver(mixed(), "client");
    expectOk(await d.open());
    const r = resultOf(expectOk(await d.act("clocks"))) as Record<string, number>;
    expect(r["dateNow"]).toBe(Number(T0 / MS));
    expect(r["newDate"]).toBe(r["effectNow"]!);
    expect(r["dateNow"]).toBe(r["effectNow"]!);
    expect(r["perf"]).toBe(0);
  });

  test("a plain setTimeout is a virtual timer: nextTimerNs, fired on T, and its plain fetch goes to the switch", async () => {
    plain.fired.length = 0;
    plain.responses.length = 0;
    const d = new Driver(mixed(), "client");
    expectOk(await d.open());
    const acted = expectOk(await d.act("schedule"));
    expect(acted.nextTimerNs).toBe(T0 + 10n * MS);
    expect(plain.fired).toEqual([]);
    const fired = expectOk(await d.timers(T0 + 10n * MS));
    expect(plain.fired).toEqual([Number(T0 / MS) + 10]);
    expect(fired.out).toEqual([
      {
        conn: "client/1",
        from: "client",
        to: "server",
        kind: "request",
        method: "POST",
        url: `${URLS.server}/flush`,
        headers: {},
        body: { text: "batch" },
      },
    ]);
    expectOk(await d.deliver({ conn: "client/1", from: "server", to: "client", kind: "response", status: 200, headers: {}, body: { text: "ok" } }));
    expect(resultOf(expectOk(await d.settle()))).toEqual({ fired: 1, responses: ["ok"] });
  });

  test("setInterval and clearInterval tick on virtual time; setTimeout(0) and Bun.sleep drain on T", async () => {
    const d = new Driver(mixed(), "client");
    expectOk(await d.open());
    const interval = expectOk(await d.act("interval"));
    let at = T0;
    for (const step of [20n, 40n, 60n, 100n]) {
      at = T0 + step * MS;
      const r = expectOk(await d.timers(at));
      if (step === 100n) expect(r.done).toEqual([{ id: interval.id, result: [20, 40, 60].map((x) => Number(T0 / MS) + x) }]);
    }
    expect(expectOk(await d.settle()).nextTimerNs).toBeNull();
    const awaited = expectOk(await d.act("plain-await"));
    expect(awaited.nextTimerNs).toBe(at + 5n * MS);
    const slept = expectOk(await d.timers(at + 5n * MS));
    expect(slept.done).toEqual([{ id: awaited.id, result: Number((at + 5n * MS) / MS) }]);
  });

  test("Math.random and crypto.randomUUID are seeded per (trial seed, node)", async () => {
    const draw = async (seed: bigint) => {
      const d = new Driver(mixed(), "client");
      expectOk(await d.open({ seed }));
      return resultOf(expectOk(await d.act("random")));
    };
    const a = await draw(3n);
    expect(await draw(3n)).toEqual(a);
    expect(await draw(4n)).not.toEqual(a);
  });
});
