/**
 * The input gate: asynchronous storage operations suspend and keep it closed,
 * `blockConcurrencyWhile` holds it across an outbound `fetch`, and an outbound `fetch` outside
 * it opens the gate so a queued request interleaves (the orders workerd shows, spike S4).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { log } from "./fixtures/log.ts";
import { Rig, fixtureHost } from "./helpers.ts";

let rig: Rig;
beforeEach(async () => {
  log.length = 0;
  rig = new Rig(fixtureHost());
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

const PROBE = "do:Probe/g";

describe("async storage", () => {
  test("a storage operation never resolves synchronously", async () => {
    const c = rig.send("/probe/g/sync-check?tag=A");
    await rig.run();
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ syncSettled: false, settled: true });
  });

  test("transactions see their own writes, and a throw rolls every write back", async () => {
    const c = rig.send("/probe/g/txn");
    await rig.run();
    expect(log).toEqual(["txn-sees:1", "txn-threw"]);
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ t: 1, u: null });
  });

  test("ctx.storage.sql.exec runs the object's own SQL, synchronously, in its file", async () => {
    const c = rig.send("/probe/g/sql?tag=A1");
    await rig.run();
    expect(JSON.parse(rig.response(c)!.text)).toEqual([{ seat: "A1", user: "alice" }]);
    expect(rig.platform.storageFile(PROBE).sql`select user from seats where seat = ${"A1"}`).toEqual([{ user: "alice" }]);
  });
});

describe("the input gate", () => {
  test("blockConcurrencyWhile holds the gate across an outbound fetch: [A:enter, A:exit, B:enter]", async () => {
    rig.send("/probe/g/bcw-fetch?tag=A");
    await rig.run();
    expect(rig.payments).toHaveLength(1);
    rig.send("/probe/g/enter?tag=B");
    await rig.run();
    // B waits at the gate; the object is quiet (it waits on payments), not stuck.
    expect(log).toEqual(["A:enter"]);
    expect(rig.platform.inspect(PROBE)!.queued).toEqual(["gate do:Probe/*: POST /enter"]);
    expect(rig.platform.inspect(PROBE)!.gate.blocks).toBe(1);
    rig.pay(rig.payments[0]!);
    await rig.run();
    expect(log).toEqual(["A:enter", "A:exit", "B:enter"]);
    expect(rig.platform.inspect(PROBE)!.queued).toEqual([]);
  });

  test("an outbound fetch outside blockConcurrencyWhile opens the gate: [A:enter, B:enter, A:fetched]", async () => {
    rig.send("/probe/g/fetch?tag=A");
    await rig.run();
    rig.send("/probe/g/enter?tag=B");
    await rig.run();
    expect(log).toEqual(["A:enter", "B:enter"]);
    rig.pay(rig.payments[0]!);
    await rig.run();
    expect(log).toEqual(["A:enter", "B:enter", "A:fetched"]);
  });

  test("storage operations keep the gate closed: a queued request waits until A reaches its fetch", async () => {
    // C holds the gate while A and B queue behind it.
    rig.send("/probe/g/bcw-fetch?tag=C");
    await rig.run();
    rig.send("/probe/g/storage?tag=A");
    rig.send("/probe/g/enter?tag=B");
    await rig.run();
    expect(rig.platform.inspect(PROBE)!.queued).toEqual(["gate do:Probe/*: POST /storage", "gate do:Probe/*: POST /enter"]);
    rig.pay(rig.payments[0]!);
    const [reopened] = await rig.run();
    // B only got in once A's get and put completed and A suspended on its fetch (the gate opened).
    expect(log).toEqual(["C:enter", "C:exit", "A:enter", "A:got", "A:put", "B:enter"]);
    // The gate reopened on two queued events: a platform choice point (the default: oldest first).
    expect(reopened!.decisions.platform.decisions).toEqual([{ pick: 0, runnable: ["2", "3"] }]);
    expect(reopened!.decisions.platform.labels).toEqual({ "2": "gate do:Probe/*: POST /storage", "3": "gate do:Probe/*: POST /enter" });
    rig.pay(rig.payments[0]!);
    await rig.run();
    expect(log.at(-1)).toBe("A:done");
    expect(rig.platform.storageFile(PROBE).get("x")).toBe(1);
  });
});
