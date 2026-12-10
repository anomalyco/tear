/**
 * An alarm queued at a closed gate is still the stored alarm when it goes through: `deleteAlarm()`
 * behind the gate cancels it and `setAlarm(later)` moves it (it fires once, then). And storage
 * operations not awaited take effect before a later synchronous `sql.exec`, as on workerd's
 * SQLite connection.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, T0_MS, fixtureHost } from "./helpers.ts";

const FIDELITY = new URL("./fixtures/fidelity/wrangler.toml", import.meta.url);
const NODE = "do:Fid/a";

let rig: Rig;
beforeEach(async () => {
  log.length = 0;
  rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

/** Sets the alarm at +1 s, closes the gate across a fetch, then fires the alarm's turn behind it. */
async function queueBehindGate(then: string): Promise<void> {
  rig.send(`/fid/a/alarm-set?at=${T0_MS + 1000}`);
  await rig.run();
  rig.send(`/fid/a/bcw-alarm?${then}`);
  await rig.run();
  expect(rig.payments).toHaveLength(1);
  const turn = await rig.timers(NODE, T0 + 1000n * MS);
  expect(turn.ok).toBe(true);
  expect(rig.platform.inspect(NODE)!.queued).toEqual(["alarm do:Fid/*"]);
  rig.pay(rig.payments[0]!);
  expect((await rig.run()).every((r) => r.ok)).toBe(true);
}

describe("an alarm queued behind a closed gate", () => {
  test("deleteAlarm() cancels it", async () => {
    await queueBehindGate("then=delete");
    expect(log).toEqual(["bcw:done"]);
    expect(rig.platform.inspect(NODE)!.queued).toEqual([]);
    expect(rig.platform.nextTimerNs(NODE)).toBeNull();
    await rig.timers(NODE, T0 + 10_000n * MS);
    expect(log).toEqual(["bcw:done"]);
  });

  test("setAlarm(later) moves it: it fires once, at the later time", async () => {
    await queueBehindGate(`then=set&at=${T0_MS + 3000}`);
    expect(log).toEqual(["bcw:done"]);
    expect(rig.platform.nextTimerNs(NODE)).toBe(T0 + 3000n * MS);
    await rig.timers(NODE, T0 + 3000n * MS);
    expect(log).toEqual(["bcw:done", `alarm:${T0_MS + 3000}`]);
    await rig.timers(NODE, T0 + 10_000n * MS);
    expect(log).toEqual(["bcw:done", `alarm:${T0_MS + 3000}`]);
  });
});

describe("an alarm and a request queued behind a closed gate", () => {
  for (const then of ["then=delete", `then=set&at=${T0_MS + 3000}`]) {
    test(`the alarm the gate's holder ${then.startsWith("then=delete") ? "deleted" : "moved"} leaves no choice point`, async () => {
      rig.send(`/fid/a/alarm-set?at=${T0_MS + 1000}`);
      await rig.run();
      rig.send(`/fid/a/bcw-alarm?${then}`);
      await rig.run();
      await rig.timers(NODE, T0 + 1000n * MS);
      rig.send("/fid/a/enter");
      await rig.run();
      expect(rig.platform.inspect(NODE)!.queued).toEqual(["alarm do:Fid/*", "gate do:Fid/*: POST /enter"]);
      rig.pay(rig.payments[0]!);
      const turn = await rig.next();
      expect(turn.ok).toBe(true);
      await rig.run();
      expect(turn.decisions.platform.decisions).toEqual([]);
      expect(log).toEqual(["bcw:done", "R:enter"]);
    });
  }
});

describe("an alarm queued behind a closed gate, and a transaction that changes it then rolls back", () => {
  for (const [then, how] of [
    ["then=delete", "throw"],
    ["then=delete", "rollback"],
    [`then=set&at=${T0_MS + 3000}`, "throw"],
    [`then=set&at=${T0_MS + 3000}`, "rollback"],
  ] as const) {
    test(`still fires once when the gate opens (${then.split("&")[0]}, ${how})`, async () => {
      rig.send(`/fid/a/alarm-set?at=${T0_MS + 1000}`);
      await rig.run();
      rig.send(`/fid/a/bcw-txn-alarm?${then}&how=${how}`);
      await rig.run();
      await rig.timers(NODE, T0 + 1000n * MS);
      expect(rig.platform.inspect(NODE)!.queued).toEqual(["alarm do:Fid/*"]);
      rig.pay(rig.payments[0]!);
      expect((await rig.run()).every((r) => r.ok)).toBe(true);
      expect(log).toEqual(["bcw:done", `alarm:${T0_MS + 1000}`]);
      await rig.timers(NODE, T0 + 10_000n * MS);
      expect(log).toEqual(["bcw:done", `alarm:${T0_MS + 1000}`]);
    });
  }
});

describe("storage operations not awaited, then sql.exec", () => {
  test("deleteAll() clears the file before the next sql.exec runs", async () => {
    const c = rig.send("/fid/s/delete-all-then-sql");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ tables: ["keep_me"], k: null });
  });

  test("a sql.exec right after deleteAll() no longer sees the cleared table", async () => {
    const c = rig.send("/fid/s/put-then-sql");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ tableVisibleAfterDeleteAll: false });
  });
});
