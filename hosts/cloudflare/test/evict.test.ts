/**
 * Eviction under the `effect()` runtime: the object's memory, built context, fibers and sleeps
 * go, with no `Scope` finalizer run; its storage and alarm stay; `observe` reads the file
 * without waking it. Plus a pure Effect object runs with no escape, and its `HttpClient` traffic
 * outside the system fails as `unhooked-traffic`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, fixtureHost } from "./helpers.ts";

let rig: Rig;
beforeEach(async () => {
  log.length = 0;
  rig = new Rig(fixtureHost({ pure: true }));
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

const NODE = "do:Efx/e";

describe("an Effect Durable Object", () => {
  test("runs on tear's runtime with zero escapes (Clock reads T)", async () => {
    const c = rig.send("/efx/e/incr");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ n: 1, now: Number(T0 / MS) });
  });

  test("evict: no finalizer, fibers and sleeps purged, storage kept, observe doesn't wake it", async () => {
    rig.send("/efx/e/incr");
    rig.send("/efx/e/sleep");
    await rig.run();
    expect(rig.host.runtime.quiet(NODE).nextTimerNs).toBe(T0 + 3_600_000n * MS);
    const evicted = await rig.evict(NODE);
    expect(evicted.ok).toBe(true);
    expect(log).toEqual([]); // the Scope was dropped, not closed
    expect(rig.host.runtime.quiet(NODE)).toEqual({ idle: true, nextTimerNs: null });
    expect(evicted.timers[NODE]).toBeUndefined(); // no alarm, no fibers: nothing left to wake it
    expect(rig.platform.inspect(NODE)!.instantiated).toBe(false);

    const seen = await rig.settle(NODE);
    expect(seen.ok).toBe(true);
    expect("result" in seen && seen.result).toEqual({ kv: { n: 1 }, alarmNs: null });
    expect(rig.platform.inspect(NODE)).toMatchObject({ instantiated: false, starts: 1 });

    // The next request wakes it: a fresh instance on the same storage; the purged sleep never fires.
    rig.T = T0 + 7_200_000n * MS;
    const c = rig.send("/efx/e/incr");
    await rig.run();
    expect(JSON.parse(rig.response(c)!.text).n).toBe(2);
    expect(rig.platform.inspect(NODE)!.starts).toBe(2);
    expect(log).toEqual([]);
  });

  test("evict with a request in flight resets its connections (callers see the reset)", async () => {
    const c = rig.send("/efx/e/pay");
    await rig.run();
    expect(rig.payments).toHaveLength(1);
    const evicted = await rig.evict(NODE);
    expect(evicted.out).toEqual([
      expect.objectContaining({ from: NODE, to: "worker", kind: "reset", reason: "evicted" }),
      expect.objectContaining({ from: NODE, to: "payments", kind: "reset", reason: "evicted" }),
    ]);
    await rig.run();
    expect(rig.response(c)!.status).toBe(500);
  });

  test("HttpClient traffic outside open.urls fails the turn as unhooked-traffic", async () => {
    rig.send("/efx/u/evil");
    const replies = await rig.run();
    const failed = replies.find((r) => !r.ok);
    expect(failed !== undefined && !failed.ok && failed.error.kind).toBe("unhooked-traffic");
    expect(failed !== undefined && !failed.ok && failed.error.message).toContain("http://evil.test/steal");
  });
});
