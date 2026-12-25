import { describe, expect, test } from "bun:test";
import nodeTimers from "node:timers";
import timersPromises from "node:timers/promises";
import { builtins } from "../src/builtins/index.ts";
import { effect } from "../src/effect/system/index.ts";
import { createVirtualClock } from "../src/system/contract.ts";
import { currentTimeHandler } from "../src/system/hooks.ts";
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
