/**
 * The output gate across `storage.transaction()`, as workerd's `ExplicitTxn::commitImpl`: writes
 * inside the transaction take no output-gate id of their own, so a fetch it awaits while open
 * leaves at once (no deadlock, whether it then commits or rolls back); a transaction that wrote
 * commits as one more storage write once its closure returns, so output sent after it waits for
 * the commit and is lost with it on a crash. Operations it didn't await are part of it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { log } from "./fixtures/log.ts";
import { Rig, fixtureHost } from "./helpers.ts";

const FIDELITY = new URL("./fixtures/fidelity/wrangler.toml", import.meta.url);

let rig: Rig;
beforeEach(() => {
  log.length = 0;
});
afterEach(async () => {
  await rig.close();
});

const failure = (replies: { ok: boolean }[]) => {
  const failed = replies.find((r) => !r.ok) as { ok: false; error: { kind: string; message: string } } | undefined;
  return failed?.error;
};

describe("a fetch awaited inside an open transaction after a write", () => {
  for (const [how, a, logged] of [
    ["commit", 1, ["txn:fetched:ok"]],
    ["throw", null, ["txn:fetched:ok", "txn:tx-rolled-back"]],
    ["rollback", null, ["txn:fetched:ok"]],
  ] as const) {
    test(`leaves at once and the transaction ends (${how})`, async () => {
      rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
      await rig.open();
      const c = rig.send(`/fid/f/txn-fetch?how=${how}`);
      expect((await rig.run()).every((r) => r.ok)).toBe(true);
      expect(rig.payments).toEqual([expect.objectContaining({ from: "do:Fid/f", to: "payments", kind: "request", url: "http://payments.tear.test/charge" })]);
      rig.pay(rig.payments[0]!);
      expect((await rig.run()).every((r) => r.ok)).toBe(true);
      expect(log).toEqual([...logged]);
      expect(JSON.parse(rig.response(c)!.text)).toEqual({ a });
    });
  }

  test("with the gate off, it's no output-gate violation when the transaction rolls back", async () => {
    rig = new Rig(fixtureHost({ wrangler: FIDELITY, outputGate: false }));
    await rig.open();
    rig.send("/fid/f/txn-fetch?how=throw");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    rig.pay(rig.payments[0]!);
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
  });
});

describe("output sent once a transaction that wrote returned", () => {
  test("waits for the commit, then leaves", async () => {
    rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
    await rig.open();
    const c = rig.send("/fid/n/txn-then-notify");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    expect(rig.payments).toEqual([expect.objectContaining({ from: "do:Fid/n", kind: "request", url: "http://payments.tear.test/notify" })]);
    expect(rig.response(c)!.text).toBe("ok");
    expect(rig.platform.storageFile("do:Fid/n").get("saved")).toBe(true);
  });

  test("is dropped with the commit when the object crashes before it's confirmed", async () => {
    rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
    await rig.open();
    const c = rig.send("/fid/n/txn-then-notify?crash=1");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    expect(rig.payments).toEqual([]);
    expect(rig.response(c)!.status).toBe(500);
    expect(rig.platform.storageFile("do:Fid/n").get("saved")).toBeUndefined();
  });

  test("with the gate off, a crash before the commit is an output-gate violation", async () => {
    rig = new Rig(fixtureHost({ wrangler: FIDELITY, outputGate: false }));
    await rig.open();
    rig.send("/fid/n/txn-then-notify?crash=1");
    expect(failure(await rig.run())).toMatchObject({ kind: "defect", message: expect.stringContaining("output-gate violation: do:Fid/n sent a request") });
  });

  test("with the gate off, a commit that's confirmed is no violation", async () => {
    rig = new Rig(fixtureHost({ wrangler: FIDELITY, outputGate: false }));
    await rig.open();
    rig.send("/fid/n/txn-then-notify");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    expect(rig.payments).toHaveLength(1);
  });
});

describe("a transaction that only changes the schema", () => {
  test("commits as a write: output sent after it is dropped with it on a crash", async () => {
    rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
    await rig.open();
    rig.send("/fid/d/txn-ddl-then-notify?crash=1");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    expect(rig.payments).toEqual([]);
    expect(rig.platform.storageFile("do:Fid/d").sql`select name from sqlite_master where name = 'ddl_t'`).toEqual([]);
  });

  test("output sent after it leaves once it commits", async () => {
    rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
    await rig.open();
    rig.send("/fid/d/txn-ddl-then-notify");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    expect(rig.payments).toHaveLength(1);
    expect(rig.platform.storageFile("do:Fid/d").sql`select name from sqlite_master where name = 'ddl_t'`).toEqual([{ name: "ddl_t" }]);
  });
});

describe("a put not awaited inside a transaction", () => {
  for (const [how, expected, logged] of [
    ["commit", { u: 1, afterRollback: null }, []],
    ["throw", { u: null, afterRollback: null }, ["txn:tx-rolled-back"]],
    ["rollback", { u: null, afterRollback: "Cannot perform storage operation on rolled back transaction" }, []],
  ] as const) {
    test(`is part of it (${how})`, async () => {
      rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
      await rig.open();
      const c = rig.send(`/fid/u/txn-unawaited?how=${how}`);
      expect((await rig.run()).every((r) => r.ok)).toBe(true);
      expect(JSON.parse(rig.response(c)!.text)).toEqual(expected);
      expect(log).toEqual([...logged]);
      expect(rig.platform.storageFile("do:Fid/u").get("u")).toBe(expected.u ?? undefined);
    });
  }
});

describe("a crash just before a transaction begins, or in blockConcurrencyWhile", () => {
  for (const where of ["transaction", "nested", "blockConcurrencyWhile"]) {
    test(`leaves the next instance's transactions working (${where})`, async () => {
      rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
      await rig.open();
      const crashed = rig.send(`/fid/n/abort-first?in=${where}`);
      await rig.run();
      expect(rig.response(crashed)!.status).toBe(500);
      const c = rig.send("/fid/n/txn-then-notify");
      await rig.run();
      expect(rig.response(c)).toEqual({ status: 200, text: "ok" });
      expect(rig.platform.storageFile("do:Fid/n").get("a")).toBeUndefined();
    });
  }
});
