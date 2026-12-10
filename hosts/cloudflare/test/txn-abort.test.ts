/**
 * Transactions serialized against the object's other fibers (review B3), and `ctx.abort(reason)`
 * with the reason as the caller's error (review B4).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, T0_MS, fixtureHost } from "./helpers.ts";

describe("B3 and B4: transactions and ctx.abort", () => {
  let rig: Rig;
  beforeEach(async () => {
    log.length = 0;
    rig = new Rig(fixtureHost());
    await rig.open();
  });
  afterEach(async () => {
    await rig.close();
  });
  const NODE = "do:Probe/t";

  /** B is suspended on its own fetch (gate open) when A opens a transaction that also fetches. */
  async function interleave(bPath: string) {
    rig.send(`/probe/t/${bPath}?tag=B`);
    await rig.run();
    rig.send("/probe/t/txn-fetch?tag=A");
    await rig.run();
    expect(log).toEqual(["B:enter", "A:txn-open"]);
    const [bCharge, aCharge] = rig.payments;
    // B's charge returns first: B resumes inside A's transaction window.
    rig.pay(bCharge!);
    const resumed = await rig.run();
    rig.pay(aCharge!);
    const finished = await rig.run();
    return [...resumed, ...finished];
  }

  test("a plain put from another fiber waits for the transaction, and survives its rollback", async () => {
    const replies = await interleave("fetch-then-put");
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(log).toEqual(["B:enter", "A:txn-open", "A:txn-abort", "B:put"]);
    const file = rig.platform.storageFile(NODE);
    expect(file.get("a")).toBeUndefined();
    expect(file.get("b")).toBe(2);
  });

  test("a second transaction from another fiber waits its turn instead of failing in SQLite", async () => {
    const replies = await interleave("fetch-then-txn");
    expect(replies.filter((r) => !r.ok).map((r) => !r.ok && r.error.message)).toEqual([]);
    expect(log).toEqual(["B:enter", "A:txn-open", "A:txn-abort", "B:txn-done"]);
    const file = rig.platform.storageFile(NODE);
    expect(file.get("a")).toBeUndefined();
    expect(file.get("c")).toBe(3);
  });

  test("ctx.abort(reason): the caller fails with the reason; memory goes; storage and the alarm stay", async () => {
    const warm = rig.send("/probe/t/mem");
    await rig.run();
    expect(JSON.parse(rig.response(warm)!.text)).toEqual({ mem: 1, persisted: null, alarm: null });
    const aborted = rig.send(`/probe/t/abort?at=${T0_MS + 3_600_000}`);
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    // The Worker's stub.fetch rejected with exactly the reason (workerd's message), so it answered 500 with it.
    expect(rig.response(aborted)).toEqual({ status: 500, text: "probe eviction" });
    expect(replies.flatMap((r) => r.out).filter((m) => m.kind === "reset")).toEqual([
      expect.objectContaining({ from: NODE, to: "worker", reason: "probe eviction" }),
    ]);
    expect(rig.platform.inspect(NODE)).toMatchObject({ instantiated: false, starts: 1 });
    expect(rig.host.runtime.quiet(NODE)).toEqual({ idle: true, nextTimerNs: null });
    expect(rig.platform.nextTimerNs(NODE)).toBe(T0 + 3_600_000n * MS);
    // The next request gets a fresh instance on the same storage.
    const after = rig.send("/probe/t/mem");
    await rig.run();
    expect(JSON.parse(rig.response(after)!.text)).toEqual({ mem: 1, persisted: 1, alarm: T0_MS + 3_600_000 });
    expect(rig.platform.inspect(NODE)!.starts).toBe(2);
  });
});
