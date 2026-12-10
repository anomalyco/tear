/**
 * Alarms on tear's clock: stored in the object's SQLite file (so they survive eviction), reported as
 * the node's platform timer, and fired by a `timers` turn at their time, waking an evicted object.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, T0_MS, fixtureHost } from "./helpers.ts";

let rig: Rig;
beforeEach(async () => {
  log.length = 0;
  rig = new Rig(fixtureHost());
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

const NODE = "do:Probe/a";

describe("alarms", () => {
  test("setAlarm is stored in the file and reported as the node's timer; getAlarm reads it", async () => {
    rig.send(`/probe/a/alarm-set?at=${T0_MS + 1000}`);
    const replies = await rig.run();
    expect(replies.at(-2)!.timers[NODE]).toBe(T0 + 1000n * MS);
    expect(rig.platform.nextTimerNs(NODE)).toBe(T0 + 1000n * MS);
    expect(rig.platform.storageFile(NODE).alarm()).toEqual({ alarmNs: T0 + 1000n * MS, running: false, retries: 0 });
    const c = rig.send("/probe/a/alarm-get");
    await rig.run();
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ alarm: T0_MS + 1000 });
  });

  test("a timers turn at its time fires it once; inside alarm() getAlarm() is null; then it's gone", async () => {
    rig.send(`/probe/a/alarm-set?at=${T0_MS + 1000}`);
    await rig.run();
    await rig.timers(NODE, T0 + 500n * MS);
    expect(log).toEqual([]);
    const fired = await rig.timers(NODE, T0 + 1000n * MS);
    expect(fired.ok).toBe(true);
    expect(log).toEqual(["alarm:getAlarm=null"]);
    expect(fired.nextTimerNs).toBeNull();
    expect(fired.events.map((e) => e.name)).toEqual(["alarm"]);
    expect(rig.platform.storageFile(NODE).alarm()).toBeNull();
  });

  test("a second setAlarm replaces the first: only one alarm fires", async () => {
    rig.send(`/probe/a/alarm-twice?a=${T0_MS + 1000}&b=${T0_MS + 2000}`);
    await rig.run();
    expect(rig.platform.nextTimerNs(NODE)).toBe(T0 + 2000n * MS);
    await rig.timers(NODE, T0 + 2000n * MS);
    await rig.timers(NODE, T0 + 3000n * MS);
    expect(log).toEqual(["alarm:getAlarm=null"]);
  });

  test("an alarm survives eviction: still the node's timer, and its turn wakes the object", async () => {
    rig.send(`/probe/a/alarm-set?at=${T0_MS + 60_000}`);
    await rig.run();
    expect(rig.platform.inspect(NODE)!.starts).toBe(1);
    const evicted = await rig.evict(NODE);
    expect(evicted.ok).toBe(true);
    expect(evicted.timers[NODE]).toBe(T0 + 60_000n * MS);
    expect(rig.platform.inspect(NODE)!.instantiated).toBe(false);
    expect(rig.d.nodeStates().get(NODE)!.evicted).toBe(true);
    const fired = await rig.timers(NODE, T0 + 60_000n * MS);
    expect(fired.ok).toBe(true);
    expect(rig.platform.inspect(NODE)!.starts).toBe(2);
    expect(log).toEqual(["alarm:getAlarm=null"]);
    expect(fired.events.map((e) => e.name)).toEqual(["instantiated", "alarm"]);
  });
});
