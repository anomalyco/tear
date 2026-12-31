import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeTimers from "node:timers";
import timersPromises from "node:timers/promises";
import { promisify } from "node:util";
import { builtins } from "../src/builtins/index.ts";
import { effect } from "../src/effect/system/index.ts";
import { createVirtualClock } from "../src/system/contract.ts";
import { currentTimeHandler } from "../src/system/hooks.ts";
import { virtualTrialClock } from "../src/virtual-clock.ts";
import { T0 } from "./wire.ts";

test("builtins(): a timer that fired another one inside it can still clear itself by id", async () => {
  const rt = builtins();
  const clock = createVirtualClock(T0);
  rt.install(1n, clock);
  try {
    const out: string[] = [];
    await rt.run("a", () => {
      setTimeout(() => out.push("inner"), 5);
      const outer = setTimeout(() => {
        out.push("outer");
        void rt.advance("a", T0 + 5_000_000n);
        clearTimeout(Number(outer));
        outer.refresh();
      }, 0);
    }, T0);
    clock.setNowNs(T0 + 20_000_000n);
    await rt.run("a", () => null, clock.nowNs());
    expect(out).toEqual(["outer", "inner"]);
  } finally {
    rt.uninstall();
  }
});

describe("builtins(): a purged node", () => {
  /** UUIDs node `a` draws before and after each of `purges` purges, in one trial seeded `seed`. */
  async function draws(seed: bigint, purges: number): Promise<string[]> {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    rt.install(seed, clock);
    try {
      const out: string[] = [];
      for (let i = 0; i <= purges; i++) {
        const ran = await rt.run("a", () => [crypto.randomUUID(), crypto.randomUUID()], clock.nowNs());
        if (!ran.done) throw new Error("didn't finish");
        out.push(...ran.value);
        rt.purge("a");
      }
      return out;
    } finally {
      rt.uninstall();
    }
  }

  test("draws UUIDs the node before it never drew, and the same ones trial after trial", async () => {
    const first = await draws(9n, 3);
    expect(new Set(first).size).toBe(first.length);
    expect(await draws(9n, 3)).toEqual(first);
    // A trial starts over: its first node draws what the first trial's did.
    expect((await draws(9n, 0)).slice(0, 2)).toEqual(first.slice(0, 2));
  });

  test("stops being the node the patched globals serve, and a new trial starts with none", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    rt.install(1n, clock);
    try {
      await rt.run("a", () => null, clock.nowNs());
      expect(currentTimeHandler()).not.toBeNull();
      rt.purge("a");
      expect(currentTimeHandler()).toBeNull();
      await rt.run("a", () => null, clock.nowNs());
      expect(currentTimeHandler()).not.toBeNull();
      rt.install(2n, clock);
      expect(currentTimeHandler()).toBeNull();
    } finally {
      rt.uninstall();
    }
  });
});

const MS = 1_000_000n;

for (const [name, runtime] of [
  ["builtins()", () => builtins()],
  ["effect({ patchBuiltins: true })", () => effect({ patchBuiltins: true })],
] as const) {
  describe(`${name}: timers match Node and Bun (#327)`, () => {
    /** Runs `arm`, then moves time from timer to timer: what each turn logged, by ms since the start. */
    async function play(arm: (log: (what: string) => void) => void): Promise<string[]> {
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      const out: string[] = [];
      const log = (what: string) => out.push(`${Number(clock.nowNs() - T0) / 1e6}: ${what}`);
      try {
        await rt.run("a", () => arm(log), clock.nowNs());
        // Bounded, so a timer that wrongly keeps coming back fails the test instead of hanging it.
        for (let turn = 0; turn < 12; turn++) {
          const next = rt.quiet("a").nextTimerNs;
          if (next === null) break;
          clock.setNowNs(next);
          await rt.run("a", () => null, next);
        }
        return out;
      } finally {
        rt.uninstall();
      }
    }

    test("a delay below 1 ms is 1 ms; 0 ms still drains within the turn, before an earlier 1 ms timer", async () => {
      expect(
        await play((log) => {
          setTimeout(() => log("1"), 1);
          setTimeout(() => log("0.5"), 0.5);
          void timersPromises.scheduler.wait(0.5).then(() => log("wait 0.5"));
          void timersPromises.setInterval(0.5)[Symbol.asyncIterator]().next().then(() => log("interval 0.5"));
          // Bun.sleep drops the fraction, as in Bun.
          void Bun.sleep(2.5).then(() => log("sleep 2.5"));
          void Bun.sleep(0.5).then(() => log("sleep 0.5"));
          // Deliberately not Node's order (1 ms first): see the book's builtins() section.
          setTimeout(() => log("0"), 0);
        }),
      ).toEqual(["0: sleep 0.5", "0: 0", "1: 1", "1: 0.5", "1: wait 0.5", "1: interval 0.5", "2: sleep 2.5"]);
    });

    test("promise timeouts reject non-numeric delays before scheduling (#327)", async () => {
      const calls = ["timeout", "scheduler", "node promisify", "global promisify"];
      const invalid = ["abc", "5", null, true];
      expect(
        await play((log) => {
          const timeout = (name: string, fn: (delay: number) => Promise<unknown>) => {
            for (const delay of invalid) {
              void fn(delay as unknown as number).then(
                () => log(`${name}: resolved`),
                (error: unknown) => log(`${name}: ${error instanceof TypeError} ${(error as { code?: string }).code}`),
              );
            }
          };
          timeout("timeout", timersPromises.setTimeout);
          timeout("scheduler", (delay) => timersPromises.scheduler.wait(delay));
          timeout("node promisify", promisify(nodeTimers.setTimeout));
          timeout("global promisify", promisify(setTimeout));
          void timersPromises.setTimeout(5).then(() => log("valid"));
        }),
      ).toEqual([...calls.flatMap((name) => invalid.map(() => `0: ${name}: true ERR_INVALID_ARG_TYPE`)), "5: valid"]);
    });

    test("promise timers reject invalid options in the calling turn without leaving a timer", async () => {
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      try {
        const errors: string[] = [];
        const options: [unknown, string][] = [
          [null, "options"], [[], "options"], [1, "options"],
          [{ signal: null, ref: 7 }, "options.signal"], [{ signal: "no" }, "options.signal"],
          [{ signal: AbortSignal.abort(), ref: 0 }, "options.ref"], [{ ref: null }, "options.ref"],
          [{ signal: AbortSignal.prototype, ref: 0 }, "options.ref"],
        ];
        await rt.run("a", () => {
          // Use the public entry points: the custom promisify hooks do not share the native function.
          const calls = [
            (o: never) => timersPromises.setTimeout(5, null, o),
            (o: never) => timersPromises.setImmediate(null, o),
            (o: never) => timersPromises.scheduler.wait(5, o),
            (o: never) => promisify(nodeTimers.setTimeout)(5, null, o),
            (o: never) => promisify(nodeTimers.setImmediate)(null, o),
            (o: never) => promisify(setTimeout)(5, null, o),
            (o: never) => promisify(setImmediate)(null, o),
          ];
          for (const call of calls) {
            for (const [value, property] of options) {
              void call(value as never).catch((error: NodeJS.ErrnoException) => {
                if (error instanceof TypeError && error.code === "ERR_INVALID_ARG_TYPE" && error.message.includes(`"${property}"`)) {
                  errors.push(property);
                }
              });
            }
          }
        }, T0);
        expect(errors).toEqual(Array.from({ length: 7 }, () => options.map(([, key]) => key)).flat());
        expect(rt.quiet("a").nextTimerNs).toBeNull();
      } finally {
        rt.uninstall();
      }
    });

    test("promise timers throw synchronously when reading the abort state throws", async () => {
      const error = new Error("signal getter");
      expect(await play((log) => {
        for (const signal of [
          { get aborted(): boolean { throw error; } },
          { aborted: true, get reason(): unknown { throw error; } },
        ]) {
          try {
            void timersPromises.setTimeout(5, null, { signal: signal as AbortSignal })
              .catch(() => log("rejected"));
          } catch (caught) {
            log(caught === error ? "threw original error" : "threw different error");
          }
        }
      })).toEqual(["0: threw original error", "0: threw original error"]);
    });

    test("promise timers preserve valid signals and clean up a failed listener registration", async () => {
      const error = new Error("registration failed");
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      try {
        const seen: unknown[] = [];
        await rt.run("a", () => {
          const signal = {
            aborted: false,
            addEventListener() { throw error; },
            removeEventListener() { throw new Error("never attached"); },
          };
          void timersPromises.setTimeout(5, null, { signal: signal as unknown as AbortSignal }).catch((e) => seen.push(e));
        }, T0);
        expect(seen).toEqual([error]);
        expect(rt.quiet("a").nextTimerNs).toBeNull();
      } finally {
        rt.uninstall();
      }
      const target = Object.assign(new EventTarget(), { aborted: false });
      expect(await play((log) => {
        void timersPromises.setTimeout(2, "fired", { signal: target as AbortSignal }).then(log);
      })).toEqual(["2: fired"]);
      // Broken signal cleanup rejects the promise, not the turn that fires the timeout.
      const badCleanup = { aborted: false, addEventListener() {}, removeEventListener() { throw error; } };
      expect(await play((log) => {
        void timersPromises.setTimeout(2, null, { signal: badCleanup as unknown as AbortSignal })
          .catch((e) => log(e === error ? "cleanup" : "wrong error"));
        setTimeout(() => log("next"), 3);
      })).toEqual(["2: cleanup", "3: next"]);
    });

    test("promise intervals reject non-number delays on the first next(), without arming a timer", async () => {
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      try {
        const bad = ["2", null, true, 2n, Symbol("delay"), { valueOf() { throw new Error("coerced"); } }];
        const errors: string[] = [];
        await rt.run("a", () => {
          for (const delay of bad) {
            const it = timersPromises.setInterval(delay as unknown as number);
            void it.next().then(
              () => errors.push("resolved"),
              (e: unknown) => errors.push(`${e instanceof TypeError} ${(e as NodeJS.ErrnoException).code}`),
            );
          }
        }, T0);
        expect(rt.quiet("a").nextTimerNs).toBeNull();
        expect(errors).toEqual(bad.map(() => "true ERR_INVALID_ARG_TYPE"));
      } finally {
        rt.uninstall();
      }
    });

    test("a rejected promise interval keeps the engine's iterator contract", async () => {
      const delay = Symbol("delay") as unknown as number;
      async function probe(write: (s: string) => void) {
        const fresh = timersPromises.setInterval(delay);
        write(fresh.return ? `closed: ${(await fresh.return(undefined)).done}` : "no return()");
        const aborted = timersPromises.setInterval(delay, undefined, { signal: AbortSignal.abort() });
        for (let i = 0; i < 2; i++) {
          try {
            write(`done: ${(await aborted.next()).done}`);
          } catch (e) {
            write(String((e as NodeJS.ErrnoException).code));
          }
        }
      }
      const native: string[] = [];
      await probe((s) => native.push(s));
      expect(await play((log) => { void probe(log).catch((e: Error) => log(e.message)); })).toEqual(native.map((s) => `0: ${s}`));
    });

    test("promise intervals reject invalid options without arming a timer", async () => {
      const invalid = [5, undefined].flatMap((delay) => [
        null, [], 1, "options", { signal: null, ref: 7 }, { signal: "no" },
        { signal: {} }, { ref: 0 }, { signal: AbortSignal.abort(), ref: 0 },
      ].map((options) => ({ delay, options })));
      const probe = async ({ delay, options }: typeof invalid[number], errors: string[]) => {
        const it = timersPromises.setInterval(delay, undefined, options as never);
        errors.push(typeof it.return, typeof it.throw);
        expect(it[Symbol.asyncIterator]()).toBe(it);
        for (let i = 0; i < 2; i++) {
          try {
            errors.push(`done: ${(await it.next()).done}`);
          } catch (error) {
            const e = error as NodeJS.ErrnoException;
            errors.push(`${e instanceof TypeError} ${e.code} ${e.message.match(/"[^"]+"/)?.[0]}`);
          }
        }
      };
      // These options cannot arm a native timer.
      const native = await Promise.all(invalid.map(async (entry) => {
        const errors: string[] = [];
        await probe(entry, errors);
        return errors;
      }));
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      try {
        const errors: string[][] = invalid.map(() => []);
        await rt.run("a", () => {
          invalid.forEach((options, i) => { void probe(options, errors[i]!); });
        }, T0);
        expect(rt.quiet("a").nextTimerNs).toBeNull();
        expect(errors).toEqual(native);
      } finally {
        rt.uninstall();
      }
    });

    test("promise intervals leave no timer when an abort listener cannot be registered", async () => {
      const error = new Error("registration failed");
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      try {
        const settled: unknown[] = [];
        const signals = [
          { aborted: false },
          { aborted: false, addEventListener() { throw error; }, removeEventListener() {} },
        ];
        await rt.run("a", () => {
          for (const signal of signals) {
            const it = timersPromises.setInterval(5, undefined, { signal: signal as unknown as AbortSignal });
            void it.next().then((value) => settled.push(value), (e) => settled.push(e));
          }
        }, T0);
        expect(rt.quiet("a").nextTimerNs).toBeNull();
        expect(settled).toHaveLength(signals.length);
        expect(settled[0]).toBeInstanceOf(TypeError);
        expect(settled[1]).toBe(error);
      } finally {
        rt.uninstall();
      }
    });

    test("promise intervals preserve getter failures without leaving a timer", async () => {
      const marker = new Error("getter failed");
      const invalid = [
        { get signal(): AbortSignal { throw marker; } },
        { get ref(): boolean { throw marker; } },
        { signal: "no", get ref(): boolean { throw marker; } },
        { signal: { get aborted(): boolean { throw marker; } } },
        { signal: { aborted: true, get reason(): unknown { throw marker; } } },
      ];
      async function probe(options: unknown): Promise<string> {
        let iterator: ReturnType<typeof timersPromises.setInterval>;
        try {
          iterator = timersPromises.setInterval(5, undefined, options as never);
        } catch (error) {
          return error === marker ? "thrown" : "wrong throw";
        }
        try {
          await iterator.next();
          return "resolved";
        } catch (error) {
          return error === marker ? "rejected" : "wrong rejection";
        }
      }
      const native = await Promise.all(invalid.map(probe));
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      try {
        const seen: string[] = [];
        await rt.run("a", () => {
          invalid.forEach((options, i) => { void probe(options).then((out) => { seen[i] = out; }); });
        }, T0);
        expect(rt.quiet("a").nextTimerNs).toBeNull();
        expect(seen).toEqual(native);
      } finally {
        rt.uninstall();
      }
    });

    test("promise intervals distinguish throwing next() from rejection and guard proxy validation", async () => {
      const marker = new Error("signal access failed");
      const factories = [
        (read: () => void) => ({ signal: { aborted: true, get reason(): unknown { read(); throw marker; } } }),
        (read: () => void) => ({
          signal: new Proxy({ aborted: false }, {
            has() { read(); throw marker; },
          }),
        }),
      ];
      async function probe(make: typeof factories[number]): Promise<string[]> {
        const events: string[] = [];
        let iterator: ReturnType<typeof timersPromises.setInterval>;
        try {
          iterator = timersPromises.setInterval(5, undefined, make(() => events.push("read")) as never);
          events.push("created", typeof iterator.return, typeof iterator.throw);
        } catch (error) {
          events.push(error === marker ? "creation threw" : "wrong creation throw");
          return events;
        }
        for (let i = 0; i < 2; i++) {
          let pending: ReturnType<typeof iterator.next>;
          try {
            pending = iterator.next();
            events.push("returned promise");
          } catch (error) {
            events.push(error === marker ? "next threw" : "wrong next throw");
            continue;
          }
          try {
            events.push(`done: ${(await pending).done}`);
          } catch (error) {
            events.push(error === marker ? "next rejected" : "wrong next rejection");
          }
        }
        return events;
      }
      const native = await Promise.all(factories.map(probe));
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      try {
        const seen: string[][] = [];
        await rt.run("a", () => {
          factories.forEach((make, i) => { void probe(make).then((out) => { seen[i] = out; }); });
        }, T0);
        expect(rt.quiet("a").nextTimerNs).toBeNull();
        expect(seen).toEqual(native);
      } finally {
        rt.uninstall();
      }
    });

    test("promise intervals clear their timer even if removing the abort listener throws", async () => {
      const marker = new Error("cleanup failed");
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      try {
        const results: unknown[] = [];
        const signal = { aborted: false, addEventListener() {}, removeEventListener() { throw marker; } };
        await rt.run("a", () => {
          const it = timersPromises.setInterval(5, "tick", { signal: signal as unknown as AbortSignal });
          void it.next().then(async (value) => {
            results.push(value);
            await it.return!(undefined);
          }).catch((error) => results.push(error));
        }, T0);
        expect(rt.quiet("a").nextTimerNs).toBe(T0 + 5n * MS);
        clock.setNowNs(T0 + 5n * MS);
        await rt.run("a", () => null, clock.nowNs());
        expect(rt.quiet("a").nextTimerNs).toBeNull();
        expect(results).toEqual([{ done: false, value: "tick" }, marker]);
      } finally {
        rt.uninstall();
      }
    });

    test("promise intervals reject a throwing abort reason without leaking a timer", async () => {
      const rt = runtime();
      const clock = createVirtualClock(T0);
      const marker = new Error("abort reason getter failed");
      const signal = Object.assign(new EventTarget(), { aborted: false });
      Object.defineProperty(signal, "reason", { get() { throw marker; } });
      rt.install(1n, clock);
      try {
        const errors: unknown[] = [];
        await rt.run("a", () => {
          const it = timersPromises.setInterval(5, "tick", { signal: signal as AbortSignal });
          void it.next().then((v) => errors.push(v), (e) => errors.push(e));
        }, T0);
        expect(rt.quiet("a").nextTimerNs).toBe(T0 + 5n * MS);
        await rt.run("a", () => {
          signal.aborted = true;
          signal.dispatchEvent(new Event("abort"));
        }, T0);
        expect(rt.quiet("a").nextTimerNs).toBeNull();
        expect(errors).toEqual([marker]);
      } finally {
        rt.uninstall();
      }
    });

    test("promise intervals arm on next(), honor ref: false, and clear on abort", async () => {
      const rt = runtime();
      const clock = createVirtualClock(T0);
      const ac = new AbortController();
      rt.install(1n, clock);
      try {
        const seen: unknown[] = [];
        const it = (await rt.run("a", () => timersPromises.setInterval(5, "tick", { signal: ac.signal, ref: false }), T0));
        if (!it.done) throw new Error("interval creation did not finish");
        expect(rt.quiet("a").nextTimerNs).toBeNull();
        await rt.run("a", () => {
          void it.value.next().then((v) => seen.push(v), (e) => seen.push(e));
        }, T0);
        expect(rt.quiet("a").nextTimerNs).toBeNull();
        clock.setNowNs(T0 + 5n * MS);
        await rt.run("a", () => null, clock.nowNs());
        expect(seen).toEqual([{ done: false, value: "tick" }]);
        await rt.run("a", () => {
          void it.value.next().catch((error) => seen.push((error as NodeJS.ErrnoException).code));
          ac.abort("stopped");
        }, clock.nowNs());
        expect(seen).toEqual([{ done: false, value: "tick" }, "ABORT_ERR"]);
        expect(rt.quiet("a").nextTimerNs).toBeNull();
      } finally {
        rt.uninstall();
      }
    });

    test("refresh() starts a timer that fired again, from its callback too, and never a cleared one", async () => {
      expect(
        await play((log) => {
          const again = setTimeout(() => log("again"), 5);
          const cleared = setTimeout(() => log("cleared"), 5);
          const early = setTimeout(() => log("early"), 5);
          clearTimeout(early);
          let n = 0;
          const self = setTimeout(() => {
            log("self");
            if (++n === 2) clearTimeout(self);
            self.refresh();
          }, 5);
          const byId = setTimeout(() => {
            log("byId");
            clearTimeout(Number(byId));
            byId.refresh();
          }, 5);
          let zeros = 0;
          const zero = setTimeout(() => {
            log("zero");
            if (++zeros < 3) zero.refresh();
          }, 0);
          setTimeout(() => {
            clearTimeout(cleared);
            for (const t of [again, cleared, early]) t.refresh();
          }, 20);
        }),
      ).toEqual(["0: zero", "1: zero", "2: zero", "5: again", "5: cleared", "5: self", "5: byId", "10: self", "25: again"]);
    });

    test("refresh() keeps an unref'd timer unref'd", async () => {
      expect(
        await play((log) => {
          const t = setTimeout(() => log("t"), 5);
          setTimeout(() => t.unref().refresh(), 10);
          setTimeout(() => log(String(t.hasRef())), 12);
          setTimeout(() => t.refresh(), 20);
          setTimeout(() => log("30"), 30);
        }),
      ).toEqual(["5: t", "12: false", "20: t", "30: t", "30: 30"]);
    });

    test("refresh() on a timer that fired before its node was purged does nothing", async () => {
      const rt = runtime();
      const clock = createVirtualClock(T0);
      rt.install(1n, clock);
      try {
        let fired = 0;
        const t = (await rt.run("a", () => setTimeout(() => fired++, 5), T0)) as unknown;
        const handle = (t as { value: ReturnType<typeof setTimeout> }).value;
        clock.setNowNs(T0 + 10n * MS);
        await rt.run("a", () => null, clock.nowNs());
        rt.purge!("a");
        handle.refresh();
        clock.setNowNs(T0 + 30n * MS);
        await rt.run("a", () => null, clock.nowNs());
        expect(fired).toBe(1);
      } finally {
        rt.uninstall();
      }
    });

    test("the clear functions take an id's exact decimal string, and no other string", async () => {
      expect(
        await play((log) => {
          for (const [from, clear] of [["global", clearTimeout], ["global interval", clearInterval], ["node:timers", nodeTimers.clearTimeout]] as const) {
            const armed = (what: string) => String(Number(setTimeout(() => log(`${from} ${what}`), 5)));
            clear(armed("exact"));
            clear(` ${armed("space")}`);
            clear(`${armed("fraction")}.0`);
          }
        }),
      ).toEqual(["global", "global interval", "node:timers"].flatMap((from) => [`5: ${from} space`, `5: ${from} fraction`]));
    });
  });
}

describe("builtins(): timer failure drains and round limits", () => {
  function afterSix(callback: () => void) {
    let chain = Promise.resolve();
    for (let i = 0; i < 6; i++) chain = chain.then(() => {});
    void chain.then(callback);
  }

  test("a throwing timer still lets an act rejection take precedence", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    const timerError = new Error("timer throw");
    const actError = new Error("act rejected");
    rt.install(1n, clock);
    try {
      await expect(rt.run("a", () => new Promise<void>((_, reject) => {
        setTimeout(() => {
          afterSix(() => reject(actError));
          throw timerError;
        }, 0);
      }), T0)).rejects.toBe(actError);
    } finally {
      rt.uninstall();
    }
  });

  test("a throwing timer flushes its queued promise chain before run rejects", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    const error = new Error("timer throw");
    let finished = false;
    rt.install(1n, clock);
    try {
      await expect(rt.run("a", () => {
        setTimeout(() => {
          afterSix(() => { finished = true; });
          throw error;
        }, 0);
      }, T0)).rejects.toBe(error);
      expect(finished).toBe(true);
    } finally {
      rt.uninstall();
    }
  });

  test("advance flushes promises queued by a throwing nested timer at its due time", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    const error = new Error("nested timer throw");
    const dates: number[] = [];
    rt.install(1n, clock);
    try {
      let start = 0;
      await rt.run("a", () => {
        start = Date.now();
        setTimeout(() => {
          setTimeout(() => {
            afterSix(() => dates.push(Date.now() - start));
            throw error;
          }, 0);
        }, 5);
      }, T0);
      await expect(rt.advance("a", T0 + 5n * MS)).rejects.toBe(error);
      expect(dates).toEqual([5]);
    } finally {
      rt.uninstall();
    }
  });

  test("a timer that a clock move or a later request fires runs its nextTicks before its promises", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    const order: string[] = [];
    const arm = (name: string, ms: number) =>
      setTimeout(() => {
        void Promise.resolve().then(() => order.push(`${name} promise`));
        process.nextTick(() => order.push(`${name} tick`));
      }, ms);
    rt.install(1n, clock);
    try {
      await rt.run("a", () => {
        arm("moved", 5);
        arm("late", 10);
      }, T0);
      expect(await rt.advance("a", T0 + 5n * MS)).toBe(1);
      await rt.run("a", () => {}, T0 + 10n * MS);
      expect(order).toEqual(["moved tick", "moved promise", "late tick", "late promise"]);
    } finally {
      rt.uninstall();
    }
  });

  test("a node entered again while advance waits stays the active node when it finishes", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    rt.install(1n, clock);
    try {
      await rt.run("a", () => void setTimeout(() => {}, 5), T0);
      rt.enter("b");
      let entered: ReturnType<typeof currentTimeHandler> = null;
      const move = rt.advance("a", T0 + 5n * MS);
      void Promise.resolve().then(() => {
        rt.enter("a");
        entered = currentTimeHandler();
      });
      await move;
      expect(entered).not.toBeNull();
      expect(currentTimeHandler()).toBe(entered);
    } finally {
      rt.uninstall();
    }
  });

  test("advance purge: previous node purged while waiting clears active handler", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    rt.install(1n, clock);
    try {
      await rt.run("a", () => void setTimeout(() => {}, 5), T0);
      rt.enter("b");
      const move = rt.advance("a", T0 + 5n * MS);
      rt.purge("b");
      await move;
      expect(currentTimeHandler()).toBeNull();
    } finally {
      rt.uninstall();
    }
  });

  test("advance purge: nested advance restores outer node then clears purged current", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    let bHandler!: ReturnType<typeof currentTimeHandler>;
    let firedHandler!: ReturnType<typeof currentTimeHandler>;
    rt.install(1n, clock);
    try {
      await rt.run("a", () => void setTimeout(() => {}, 5), T0);
      await rt.run("b", () => {
        setTimeout(() => {
          void rt.advance("a", T0 + 5n * MS);
          void Promise.resolve().then(() => rt.purge("c"));
        }, 5);
        setTimeout(() => {
          firedHandler = currentTimeHandler();
        }, 10);
      }, T0);
      bHandler = currentTimeHandler();
      rt.enter("c");
      await rt.advance("b", T0 + 10n * MS);
      expect(firedHandler).toBe(bHandler);
      expect(currentTimeHandler()).toBeNull();
    } finally {
      rt.uninstall();
    }
  });

  test("advance purge: one runtime restores another runtime's active handler", async () => {
    const rt1 = builtins();
    const rt2 = builtins();
    const clock = createVirtualClock(T0);
    rt1.install(1n, clock);
    rt2.install(2n, clock);
    try {
      await rt1.run("a", () => void setTimeout(() => {}, 5), T0);
      rt1.enter("b");
      rt2.enter("x");
      const x = currentTimeHandler();
      const move = rt1.advance("a", T0 + 5n * MS);
      rt1.purge("b");
      await move;
      expect(currentTimeHandler()).toBe(x);
    } finally {
      rt2.uninstall();
      rt1.uninstall();
    }
  });

  // Each move starts next to a promise chain, which finishes before the timer it would fire.
  const soon = async (then: () => void) => {
    for (let i = 0; i < 20; i++) await null;
    then();
  };
  const moves: [name: string, move: (rt: ReturnType<typeof builtins>, trial: ReturnType<typeof virtualTrialClock>) => Promise<unknown>, fired: unknown, seenAt: number][] = [
    ["advance", (rt) => rt.advance("a", T0 + 10n * MS), 0, 4],
    ["runAllTimers", (_rt, trial) => trial.handle.runAllTimers({ maxMs: 9 }), 0, 4],
    ["a later request", (rt, trial) => (trial.clock.setNowNs(T0 + 10n * MS), rt.run("a", () => "ran", T0 + 10n * MS)), { done: true, value: "ran" }, 10],
  ];
  test("advanceToNextTimer goes to the timer that is next once queued microtasks have run", async () => {
    for (const [change, moved, ran] of [
      ["clear", null, []],
      ["set", 1, ["t1 at 5"]],
      ["refresh", 10, ["t10 at 14"]],
    ] as const) {
      const rt = builtins();
      const trial = virtualTrialClock(rt, "a", T0);
      const log: string[] = [];
      const at = () => Date.now() - Number(T0 / MS);
      rt.install(1n, trial.clock);
      try {
        let id!: ReturnType<typeof setTimeout>;
        await rt.run("a", () => void (id = setTimeout(() => log.push(`t10 at ${at()}`), 10)), T0);
        await trial.handle.advanceMs(4);
        void rt.run("a", () => soon(() => {
          if (change === "clear") clearTimeout(id);
          else if (change === "set") setTimeout(() => log.push(`t1 at ${at()}`), 1);
          else id.refresh();
        }), T0 + 4n * MS);
        expect([change, await trial.handle.advanceToNextTimer(), log, trial.handle.nowMs() - Number(T0 / MS)]).toEqual([change, moved, [...ran], 4 + (moved ?? 0)]);
      } finally {
        rt.uninstall();
      }
    }
  });

  for (const [name, move, fired, seenAt] of moves) {
    test(`a queued microtask can clear or refresh the timer that ${name} is about to fire`, async () => {
      const rt = builtins();
      const trial = virtualTrialClock(rt, "a", T0);
      const log: string[] = [];
      const at = () => Date.now() - Number(T0 / MS);
      rt.install(1n, trial.clock);
      try {
        let id!: ReturnType<typeof setTimeout>;
        await rt.run("a", () => void (id = setTimeout(() => log.push(`cleared ran at ${at()}`), 10)), T0);
        await rt.advance("a", T0 + 4n * MS);
        trial.clock.setNowNs(T0 + 4n * MS);
        void soon(() => clearTimeout(id));
        expect(await move(rt, trial)).toEqual(fired);
        expect(log).toEqual([]);
        expect(rt.pendingTimers("a")).toEqual([]);
        // Nothing ran, so the clock stays where it was before the move.
        expect(trial.handle.nowMs() - Number(T0 / MS)).toBe(seenAt);
      } finally {
        rt.uninstall();
      }

      const again = builtins();
      const second = virtualTrialClock(again, "a", T0);
      again.install(1n, second.clock);
      try {
        let id!: ReturnType<typeof setTimeout>;
        await again.run("a", () => void (id = setTimeout(() => log.push(`ran at ${at()}`), 10)), T0);
        // Due at 10, until the microtask refreshes it for another 10 ms from the time it reads.
        await again.advance("a", T0 + 4n * MS);
        second.clock.setNowNs(T0 + 4n * MS);
        void soon(() => {
          log.push(`microtask at ${at()}`);
          id.refresh();
        });
        await move(again, second);
        expect(log).toEqual([`microtask at ${seenAt}`]);
        second.clock.setNowNs(T0 + 30n * MS);
        await again.run("a", () => {}, T0 + 30n * MS);
        expect(log.slice(1)).toEqual([`ran at ${seenAt + 10}`]);
      } finally {
        again.uninstall();
      }
    });
  }

  test("immediates that start clock moves still count toward maxRounds", async () => {
    const rt = builtins({ maxRounds: 10 });
    const clock = createVirtualClock(T0);
    let fired = 0;
    let stopped = false;
    const moves: Promise<void>[] = [];
    let handle: ReturnType<typeof setImmediate> | undefined;
    rt.install(1n, clock);
    try {
      function loop() {
        if (stopped) return;
        fired++;
        moves.push(rt.serialize("a", async () => {
          await rt.advance("a", T0);
          // Bound this even if the round limit regresses: the test must fail, not hang.
          if (!stopped && fired < 20) handle = setImmediate(loop);
        }));
      }
      await expect(rt.run("a", () => { handle = setImmediate(loop); }, T0)).rejects.toThrow("didn't go quiet after 10 rounds");
      expect(fired).toBe(10);
    } finally {
      stopped = true;
      await Promise.all(moves);
      if (handle !== undefined) clearImmediate(handle);
      rt.uninstall();
    }
  });
});

describe("builtins() under --schedule: ports and immediates", () => {
  const SEEDS = 100n;
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  async function scheduled(seed: bigint, app: (got: string[]) => void, strategy: "random" | "pct" = "random"): Promise<string[]> {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    rt.install(1n, clock);
    try {
      const got: string[] = [];
      rt.begin("a", { strategy, seed });
      const ran = await rt.run("a", () => app(got), clock.nowNs());
      if (!ran.done) throw new Error("didn't finish");
      return got;
    } finally {
      rt.uninstall();
    }
  }

  async function outcomes(app: (got: string[]) => void): Promise<string[]> {
    const seen = new Set<string>();
    for (const strategy of ["random", "pct"] as const) {
      for (let seed = 0n; seed < SEEDS; seed++) seen.add((await scheduled(seed, app, strategy)).join(" "));
    }
    return [...seen].sort();
  }

  const only = (name: string, n: number) => upTo(n).map((i) => `${name}${i}`).join(" ");

  test("a port delivers in posting order", async () => {
    const app = (got: string[]) => {
      const { port1, port2 } = new MessageChannel();
      port2.onmessage = (e) => got.push(`p${e.data}`);
      for (const i of upTo(5)) port1.postMessage(i);
    };
    expect(await outcomes(app)).toEqual([only("p", 5)]);
  });

  test("immediates run in the order they were set, through every API", async () => {
    const app = (got: string[]) => {
      setImmediate(() => got.push("i1"));
      process.getBuiltinModule("node:timers").setImmediate(() => got.push("i2"));
      void process.getBuiltinModule("node:timers/promises").setImmediate().then(() => got.push("i3"));
      setImmediate(() => got.push("i4")).unref();
      setImmediate(() => got.push("i5"));
    };
    expect(await outcomes(app)).toEqual([only("i", 5)]);
  });

  test("messages posted and immediates set from inside a handler queue behind the waiting ones", async () => {
    const app = (got: string[]) => {
      const { port1, port2 } = new MessageChannel();
      port2.onmessage = (e) => {
        got.push(`p${e.data}`);
        if (e.data === 1) port1.postMessage(4);
      };
      for (const i of upTo(3)) port1.postMessage(i);
    };
    expect(await outcomes(app)).toEqual([only("p", 4)]);
    const immediates = (got: string[]) => {
      setImmediate(() => {
        got.push("i1");
        setImmediate(() => got.push("i4"));
      });
      setImmediate(() => got.push("i2"));
      setImmediate(() => got.push("i3"));
    };
    expect(await outcomes(immediates)).toEqual([only("i", 4)]);
  });

  test("clearing the oldest immediate leaves the rest in order", async () => {
    const app = (got: string[]) => {
      const first = setImmediate(() => got.push("cleared"));
      for (const i of upTo(3)) setImmediate(() => got.push(`i${i}`));
      clearImmediate(first);
    };
    expect(await outcomes(app)).toEqual([only("i", 3)]);
  });

  test("a port closed with messages waiting drops them, and another port still delivers", async () => {
    const app = (got: string[]) => {
      const a = new MessageChannel();
      const b = new MessageChannel();
      a.port2.onmessage = (e) => {
        got.push(`a${e.data}`);
        a.port2.close();
      };
      b.port2.onmessage = (e) => got.push(`b${e.data}`);
      for (const i of upTo(3)) a.port1.postMessage(i);
      for (const i of upTo(2)) b.port1.postMessage(i);
    };
    for (const outcome of await outcomes(app)) {
      expect(outcome.split(" ").sort()).toEqual(["a1", "b1", "b2"]);
      expect(outcome.indexOf("b1")).toBeLessThan(outcome.indexOf("b2"));
    }
  });

  test("two ports, and a port and an immediate, still swap in some seed", async () => {
    const app = (got: string[]) => {
      const a = new MessageChannel();
      const b = new MessageChannel();
      a.port2.onmessage = () => got.push("a");
      b.port2.onmessage = () => got.push("b");
      a.port1.postMessage(null);
      b.port1.postMessage(null);
      setImmediate(() => got.push("i"));
    };
    const seen = await outcomes(app);
    expect(seen).toContain("a b i");
    expect(seen).toContain("b a i");
    expect(seen).toContain("i a b");
  });

  test("callbacks of concurrent node:crypto work still swap in some seed", async () => {
    const app = (got: string[]) => {
      const crypto = process.getBuiltinModule("node:crypto");
      crypto.randomBytes(1, () => got.push("first"));
      crypto.randomBytes(1, () => got.push("second"));
    };
    expect(await outcomes(app)).toEqual(["first second", "second first"]);
  });

  test("an fs.watch event and an immediate still swap in some seed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-watch-"));
    try {
      const app = (got: string[]) => {
        const fs = process.getBuiltinModule("node:fs");
        const watcher = fs.watch(dir, () => {
          got.push("watch");
          watcher.close();
        });
        fs.writeFileSync(join(dir, "file"), "x");
        setImmediate(() => got.push("immediate"));
      };
      expect(await outcomes(app)).toEqual(["immediate watch", "watch immediate"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a replay of the recorded decisions runs the same order", async () => {
    const rt = builtins();
    const clock = createVirtualClock(T0);
    const app = (got: string[]) => {
      const { port1, port2 } = new MessageChannel();
      port2.onmessage = (e) => got.push(`p${e.data}`);
      for (const i of upTo(3)) port1.postMessage(i);
      for (const i of upTo(3)) setImmediate(() => got.push(`i${i}`));
    };
    const trial = async (schedule: Parameters<typeof rt.begin>[1]) => {
      rt.install(1n, clock);
      try {
        const got: string[] = [];
        rt.begin("a", schedule);
        await rt.run("a", () => app(got), clock.nowNs());
        return { order: got.join(" "), decisions: rt.drainDecisions("a").decisions };
      } finally {
        rt.uninstall();
      }
    };
    for (let seed = 0n; seed < SEEDS; seed++) {
      const first = await trial({ strategy: "random", seed });
      const replay = first.decisions.map((d, at) => ({ at, pick: d.pick }));
      expect((await trial({ replay })).order).toBe(first.order);
    }
  });

  test("the ambient pump keeps both orders too", async () => {
    for (let seed = 0n; seed < SEEDS; seed++) {
      const rt = builtins({ ambientPump: true });
      rt.install(1n, createVirtualClock(T0));
      try {
        rt.begin("a", { strategy: "random", seed });
        rt.enter("a");
        const got: string[] = [];
        await new Promise<void>((resolve) => {
          const { port1, port2 } = new MessageChannel();
          const push = (what: string) => {
            got.push(what);
            if (got.length === 6) resolve();
          };
          port2.onmessage = (e) => push(`p${e.data}`);
          for (const i of upTo(3)) port1.postMessage(i);
          for (const i of upTo(3)) setImmediate(() => push(`i${i}`));
        });
        expect(got.filter((s) => s.startsWith("p")).join(" ")).toBe(only("p", 3));
        expect(got.filter((s) => s.startsWith("i")).join(" ")).toBe(only("i", 3));
      } finally {
        rt.uninstall();
      }
    }
  });
});
