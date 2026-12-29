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

describe("an alarm queued behind a closed gate, and a transactionSync that changes it", () => {
  const at = T0_MS + 1000;
  const later = T0_MS + 3000;
  for (const [then, how, fired] of [
    ["then=delete", "throw", at],
    [`then=set&at=${later}`, "throw", at],
    ["then=delete", "commit", null],
    [`then=set&at=${later}`, "commit", later],
  ] as const) {
    test(`${fired === null ? "never fires" : `fires once, at ${fired === at ? "its own" : "the new"} time`} (${then.split("&")[0]}, ${how})`, async () => {
      rig.send(`/fid/a/alarm-set?at=${at}`);
      await rig.run();
      rig.send(`/fid/a/bcw-sync-alarm?${then}&how=${how}`);
      await rig.run();
      await rig.timers(NODE, T0 + 1000n * MS);
      expect(rig.platform.inspect(NODE)!.queued).toEqual(["alarm do:Fid/*"]);
      rig.pay(rig.payments[0]!);
      expect((await rig.run()).every((r) => r.ok)).toBe(true);
      await rig.timers(NODE, T0 + 3000n * MS);
      await rig.timers(NODE, T0 + 10_000n * MS);
      expect(log).toEqual(fired === null ? ["bcw:done"] : ["bcw:done", `alarm:${fired}`]);
    });
  }
});

// Checked against workerd: undoing either transaction keeps the alarm, else the change stands.
describe("a queued alarm, and a transaction inside a transaction() that changes it", () => {
  const at = T0_MS + 1000;
  const later = T0_MS + 3000;
  for (const inner of ["transactionSync", "transaction"])
    for (const innerEnds of ["commit", "throw"])
      for (const outerEnds of ["commit", "throw", "rollback"])
        test(`${inner} (${innerEnds}) in transaction() (${outerEnds})`, async () => {
          const undone = innerEnds === "throw" || outerEnds !== "commit";
          for (const due of ["before", "during", ...(inner === "transaction" ? ["inside"] : [])])
            for (const via of ["txn", "storage"])
              for (const then of ["delete", "set"]) {
                await rig.close();
                log.length = 0;
                rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
                await rig.open();
                rig.send(`/fid/a/alarm-set?at=${at}`);
                await rig.run();
                const c = { due, via, then, inner, innerEnds, outerEnds };
                rig.send(`/fid/a/bcw-nested-alarm?${new URLSearchParams({ ...c, at: String(later) })}`);
                await rig.run();
                await rig.timers(NODE, T0 + 1000n * MS);
                expect(rig.platform.inspect(NODE)!.queued).toEqual(["alarm do:Fid/*"]);
                rig.pay(rig.payments[0]!);
                expect((await rig.run()).every((r) => r.ok)).toBe(true);
                // What is due now fires now, not at some later time.
                const next = rig.platform.nextTimerNs(NODE);
                if (next !== null && next <= T0 + 1000n * MS) await rig.timers(NODE, T0 + 1000n * MS);
                await rig.timers(NODE, T0 + 3000n * MS);
                await rig.timers(NODE, T0 + 10_000n * MS);
                const fired = undone ? [`alarm:${at}`] : then === "set" ? [`alarm:${later}`] : [];
                expect({ ...c, log: [...log] }).toEqual({ ...c, log: ["bcw:done", ...fired] });
              }
        });

  // Checked against workerd: the time a transaction() moves the alarm to can come due before it ends.
  for (const via of ["txn", "sync", "nested"])
    for (const [when, to] of [["already past", T0_MS + 500], ["just the same", at], ["that comes due meanwhile", T0_MS + 2000], ["still to come", later]] as const)
      for (const ends of ["commit", "throw"])
        test(`moved through ${via} to a time ${when}, in a transaction() that then waits (${ends})`, async () => {
          rig.send(`/fid/a/alarm-set?at=${at}`);
          await rig.run();
          rig.send(`/fid/a/bcw-moved-alarm?${new URLSearchParams({ via, at: String(to), ends })}`);
          await rig.run();
          await rig.timers(NODE, T0 + 1000n * MS);
          expect(rig.platform.inspect(NODE)!.queued).toEqual(["alarm do:Fid/*"]);
          rig.pay(rig.payments[0]!);
          await rig.run();
          await rig.timers(NODE, T0 + 2000n * MS);
          expect(rig.platform.inspect(NODE)!.queued).toEqual(["alarm do:Fid/*"]);
          // One waits already, so none is offered as due now: the switch would fire it forever.
          const offered = rig.platform.nextTimerNs(NODE);
          expect(offered === null || offered > T0 + 2000n * MS).toBe(true);
          rig.pay(rig.payments[0]!);
          expect((await rig.run()).every((r) => r.ok)).toBe(true);
          const next = rig.platform.nextTimerNs(NODE);
          if (next !== null) await rig.timers(NODE, next > T0 + 2000n * MS ? next : T0 + 2000n * MS);
          await rig.timers(NODE, T0 + 10_000n * MS);
          // Once: at its new time, or as soon as the gate opens if that has passed (or was undone).
          expect(log).toEqual([`getAlarm:${to}`, "bcw:done", `alarm:${ends === "commit" && to === later ? later : T0_MS + 2000}`]);
        });

  for (const via of ["sync", "nested"])
    test(`getAlarm() still gives its time after ${via} moved it and threw`, async () => {
      rig.send(`/fid/a/alarm-set?at=${at}`);
      await rig.run();
      rig.send(`/fid/a/bcw-moved-alarm?${new URLSearchParams({ via, at: String(later), undo: "1" })}`);
      await rig.run();
      await rig.timers(NODE, T0 + 1000n * MS);
      rig.pay(rig.payments[0]!);
      await rig.run();
      rig.pay(rig.payments[0]!);
      await rig.run();
      expect(log).toEqual([`getAlarm:${at}`, "bcw:done", `alarm:${at}`]);
    });

  test("one that comes due inside an inner transaction() that throws keeps its place in the queue", async () => {
    rig.send(`/fid/a/alarm-set?at=${at}`);
    await rig.run();
    rig.send("/fid/a/bcw-nested-alarm?due=inside&inner=transaction&then=nothing&innerEnds=throw&outerEnds=commit");
    await rig.run();
    await rig.timers(NODE, T0 + 1000n * MS);
    rig.send("/fid/a/enter");
    await rig.run();
    rig.pay(rig.payments[0]!);
    const queued = ["alarm do:Fid/*", "gate do:Fid/*: POST /enter"];
    expect(rig.platform.inspect(NODE)!.queued).toEqual(queued);
    const turn = await rig.next();
    expect(turn.decisions.platform.decisions).toHaveLength(1);
    await rig.run();
    expect(log.slice().sort()).toEqual([`alarm:${at}`, "R:enter", "bcw:done"].sort());
  });
});

// Checked against workerd: an alarm set in a transaction() can only fire once that commits.
describe("an alarm whose running handler moves it in a transaction() that waits past the new time", () => {
  const at = T0_MS + 1000;
  for (const [when, to] of [["a later one", T0_MS + 2000], ["the same one", at], ["an earlier one", T0_MS + 500]] as const)
    for (const ends of ["commit", "throw", "rollback", "inner throws"])
      test(`to ${when} (${ends})`, async () => {
        rig.send(`/fid/a/alarm-moves-itself?${new URLSearchParams({ at: String(at), to: String(to), ends })}`);
        await rig.run();
        await rig.timers(NODE, T0 + 1000n * MS);
        expect(log).toEqual([`alarm:${at}`]);
        await rig.timers(NODE, T0 + 2000n * MS);
        rig.pay(rig.payments[0]!);
        expect((await rig.run()).every((r) => r.ok)).toBe(true);
        await rig.timers(NODE, T0 + 2000n * MS);
        await rig.timers(NODE, T0 + 10_000n * MS);
        const inside = ends === "inner throws" ? null : to;
        const after = ends === "commit" ? to : null;
        expect(log).toEqual([`alarm:${at}`, `getAlarm:${inside}`, `getAlarm:${after}`, ...(ends === "commit" ? [`alarm:${T0_MS + 2000}`] : [])]);
      });
});

// Checked against workerd.
describe("an alarm whose running handler sets the next one, which waits at the gate by the time it ends", () => {
  for (const ends of ["return", "throw"])
    test(`the next one fires once (${ends})`, async () => {
      rig.send(`/fid/a/alarm-sets-next?${new URLSearchParams({ at: String(T0_MS + 1000), to: String(T0_MS + 2000), ends })}`);
      await rig.run();
      await rig.timers(NODE, T0 + 1000n * MS);
      await rig.timers(NODE, T0 + 2000n * MS);
      rig.pay(rig.payments[0]!);
      await rig.run();
      await rig.timers(NODE, T0 + 2000n * MS);
      await rig.timers(NODE, T0 + 20_000n * MS);
      expect(log).toEqual([`alarm:${T0_MS + 1000}`, `alarm:${T0_MS + 2000}`]);
    });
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
