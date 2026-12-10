import { describe, expect, test } from "bun:test";
import { builtins } from "../src/builtins/index.ts";
import { createVirtualClock } from "../src/system/contract.ts";
import { currentTimeHandler } from "../src/system/hooks.ts";
import { T0 } from "./wire.ts";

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
