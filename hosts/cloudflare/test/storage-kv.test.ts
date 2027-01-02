/** `ctx.storage.kv`: each case's outcome is what workerd gives for the same code. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CloudflareOptions } from "../src/index.ts";
import { Rig, fixtureHost } from "./helpers.ts";

const FIDELITY = new URL("./fixtures/fidelity/", import.meta.url);
const INVALIDATED = "Error: kv.list() iterator was invalidated because a new call to kv.list() was started. Only one kv.list() iterator can exist at a time.";

let dir: string;
let rig: Rig;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tear-cf-kv-"));
});
afterEach(async () => {
  await rig.close();
  rmSync(dir, { recursive: true, force: true });
});

async function open(options: Partial<CloudflareOptions> = {}): Promise<void> {
  rig = new Rig(fixtureHost({ wrangler: new URL("wrangler.toml", FIDELITY), ...options }));
  await rig.open();
}

async function request(path: string): Promise<string | undefined> {
  const c = rig.send(path);
  await rig.run();
  return rig.response(c)?.text;
}

describe("what an app sees", () => {
  for (const [name, expected] of [
    ["property", { value: true, writable: true, enumerable: true, configurable: true }],
    ["values", [5, 2, true, true, false]],
    ["put undefined", ["u", true]],
    ["undefined key", ["u", "u"]],
    ["put an object", "TypeError: Failed to execute 'put' on 'SyncKvStorage': parameter 2 is not of type 'Value'."],
    ["put nothing", "TypeError: Failed to execute 'put' on 'SyncKvStorage': parameter 1 is not of type 'string'."],
    // workerd's message is "Illegal invocation".
    ["detached method", expect.stringMatching(/^TypeError: /)],
    ["list", ["abcd", "b", "bc", "cd", "ab", "dc", "cb", ""]],
    ["list limit 0", "TypeError: List limit must be positive."],
    ["list limit over 32 bits", "TypeError: Value out of range. Must be between -2147483648 and 2147483647 (inclusive)."],
    ["list iterator", [false, true, true]],
    ["list limit Infinity", "TypeError: List limit must be positive."],
    ["list start and startAfter", "TypeError: list() cannot be called with both start and startAfter values."],
    ["write while listing", "aa,bnew,dd,enew"],
    ["write after list", [["a", "a"], ["b", "b"]]],
    ["break, then the rest", "bcd"],
    ["list while listing", INVALIDATED],
    ["storage.list limit 0", "TypeError: List limit must be positive."],
    ["storage.list limit -1", "TypeError: List limit must be positive."],
    ["storage.list limit over 32 bits", "TypeError: Value out of range. Must be between -2147483648 and 2147483647 (inclusive)."],
    ["storage.list limit Infinity", "TypeError: List limit must be positive."],
    ["storage.list start and startAfter", "TypeError: list() cannot be called with both start and startAfter values."],
    ["storage.list limit 2", "ab"],
    ["storage.list while listing", INVALIDATED],
    ["order", ["put", "put", "last", null, null, true]],
    ["transactionSync", ["a", "b"]],
    ["transaction", ["a", "b", "before", "undo undone undefined"]],
  ] as const) {
    test(name, async () => {
      await open();
      expect(JSON.parse((await request(`/fid/x/kv?case=${encodeURIComponent(name)}`))!)).toEqual(expected);
    });
  }
});

describe("output sent after a write", () => {
  test("waits until the write is confirmed, and is lost with it in a crash before that", async () => {
    await open();
    await request("/fid/x/kv-then-notify?crash=now");
    expect(rig.payments).toEqual([]);
    expect(rig.platform.storageFile("do:Fid/x").get("saved")).toBeUndefined();
    // After a `sync()`, a crash loses neither.
    await request("/fid/x/kv-then-notify?crash=synced");
    expect(rig.payments.map((m) => m.kind)).toEqual(["request", "reset"]);
    expect(rig.platform.storageFile("do:Fid/x").get("saved")).toBe(2);
    expect(await request("/fid/x/kv-then-notify")).toBe("ok");
    expect(rig.platform.storageFile("do:Fid/x").get("saved")).toBe(3);
  });

  for (const op of ["put", "get", "setAlarm", "none"]) {
    test(`is lost in a crash with every write not confirmed (${op})`, async () => {
      await open();
      await request(`/fid/x/kv-among-others?op=${op}`);
      expect(rig.payments).toEqual([]);
      const file = rig.platform.storageFile("do:Fid/x");
      expect([...file.list().keys(), file.alarm()]).toEqual([null]);
    });
  }

  for (const op of ["await put", "await sync"]) {
    test(`is kept with its writes in a crash after ${op}, though kv ran it early`, async () => {
      await open({ coalesce: false });
      await request(`/fid/x/kv-among-others?op=${op.replace(" ", "+")}`);
      expect(rig.payments.map((m) => m.kind)).toEqual(["request", "reset"]);
      expect([...rig.platform.storageFile("do:Fid/x").list().keys()]).toEqual(["a", "b"]);
    });
  }

  test("is an output-gate violation in that crash with the gate off", async () => {
    await open({ outputGate: false });
    rig.send("/fid/x/kv-then-notify?crash=now");
    expect((await rig.run()).at(-1)).toMatchObject({ ok: false, error: { kind: "defect", message: expect.stringContaining("output-gate violation: do:Fid/x sent a request") } });
  });
});

test("a class declared without SQLite storage, then renamed, has workerd's error for kv", async () => {
  const wrangler = join(dir, "wrangler.json");
  const bindings = ["Fid", "Bare"].map((c) => ({ name: c.toUpperCase(), class_name: c }));
  const migrations = [{ new_classes: ["Old", "Bare", "Over"] }, { deleted_classes: ["Bare"], new_sqlite_classes: ["New", "Newer"] }, { renamed_classes: [{ from: "New", to: "Bare" }, { from: "Newer", to: "Over" }] }, { renamed_classes: [{ from: "Old", to: "Fid" }] }];
  writeFileSync(wrangler, JSON.stringify({ main: new URL("worker.ts", FIDELITY).pathname, durable_objects: { bindings }, migrations }));
  await open({ wrangler });
  expect(rig.platform.wrangler.legacyClasses).toEqual(["Fid"]);
  for (const call of ["put", "list"]) {
    const c = rig.send(`/fid/x/kv-bad-argument?call=${call}`);
    await rig.run();
    expect(rig.response(c)).toMatchObject({ status: 500, text: expect.stringContaining("The storage.kv (synchronous KV) API is only available for SQLite-backed Durable Objects, but this object's namespace is not declared to use SQLite.") });
  }
});
