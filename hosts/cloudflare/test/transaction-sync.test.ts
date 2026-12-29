/** `ctx.storage.transactionSync`: each outcome is what workerd gives for the same closure. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Rig, fixtureHost } from "./helpers.ts";

const FIDELITY = new URL("./fixtures/fidelity/wrangler.toml", import.meta.url);

let rig: Rig;
beforeEach(async () => {
  rig = new Rig(fixtureHost({ wrangler: FIDELITY }));
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

describe("transactionSync", () => {
  for (const [name, expected] of [
    ["commit", { result: 7, rows: "a", k: null }],
    ["throw", { result: "undo", rows: "", k: null }],
    ["inner-throws", { result: null, rows: "ac", k: null }],
    ["outer-throws", { result: "undo", rows: "", k: null }],
    ["async", { result: "undo", rows: "ab", k: null }],
    ["put-inside", { result: "undo", rows: "", k: null }],
    ["put-before", { result: "undo", rows: "", k: 1 }],
    ["in-transaction", { result: null, rows: "ac", k: null }],
    ["transaction-throws", { result: "undo", rows: "", k: null }],
    ["put-after-transaction", { result: null, rows: "a", k: null }],
    ["constraint", { result: "UNIQUE constraint failed: s.k: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)", rows: "", k: null }],
    ["no-closure", { result: "Failed to execute 'transactionSync' on 'DurableObjectStorage': parameter 1 is not of type 'function'.", rows: "", k: null }],
  ] as const) {
    test(name, async () => {
      const c = rig.send(`/fid/x/txn-sync?case=${name}`);
      expect((await rig.run()).every((r) => r.ok)).toBe(true);
      expect(JSON.parse(rig.response(c)!.text)).toEqual(expected);
    });
  }

  test("ctx.abort() inside it undoes its writes, and the next request gets a working object", async () => {
    rig.send("/fid/x/txn-sync-abort");
    await rig.run();
    const c = rig.send("/fid/x/txn-sync-rows");
    await rig.run();
    expect(rig.response(c)).toEqual({ status: 200, text: "[]" });
  });
});
