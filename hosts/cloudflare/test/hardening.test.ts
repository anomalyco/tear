/**
 * Storage hardening: a put not awaited completes before a transaction begins (so a rollback
 * doesn't undo it), a restarted host finds its objects' alarms again, and a throwing `alarm()`
 * is retried with workerd's backoff.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ALARM_FIRST_BACKOFF_MS, ALARM_MAX_RETRIES } from "../src/storage.ts";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, T0_MS, fixtureHost } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

for (const coalesce of [true, false]) {
  test(`a put issued before a transaction isn't part of it: the rollback keeps it (coalesce: ${coalesce})`, async () => {
    log.length = 0;
    rig = new Rig(fixtureHost({ coalesce }));
    await rig.open();
    const c = rig.send("/probe/p/put-then-txn");
    await rig.run();
    expect(log).toEqual(["txn-threw"]);
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ pre: 1, in: null });
  });
}

describe("as workerd's SQLite-backed objects (caught by the platform model)", () => {
  test("sql.exec errors carry SQLite's result codes; deleteAll drops the object's SQL tables too", async () => {
    log.length = 0;
    rig = new Rig(fixtureHost());
    await rig.open();
    const c = rig.send("/counter/z/delete-all");
    await rig.run();
    expect(log).toEqual(["UNIQUE constraint failed: t.k: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)"]);
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ n: null, sql: "no such table: t: SQLITE_ERROR" });
  });

  test("setAlarm needs an alarm() handler", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const c = rig.send("/counter/z/set-alarm");
    await rig.run();
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ error: "Your Durable Object class must have an alarm() handler in order to call setAlarm()" });
  });
});

describe("restart", () => {
  test("open({ restart: true }) finds every object with a file, and its pending alarm, again", async () => {
    log.length = 0;
    rig = new Rig(fixtureHost());
    await rig.open();
    rig.send(`/probe/r1/alarm-set?at=${T0_MS + 60_000}`);
    rig.send("/counter/r2/x");
    await rig.run();
    const dataDir = rig.dataDir;
    await rig.close();

    rig = new Rig(fixtureHost());
    rig.T = T0 + 1000n * MS;
    const reopened = await rig.open(1n, dataDir, true);
    expect(reopened.nodes.map((n) => n.name).sort()).toEqual(["do:Counter/r2", "do:Probe/r1"]);
    expect(reopened.timers["do:Probe/r1"]).toBe(T0 + 60_000n * MS);
    await rig.timers("do:Probe/r1", T0 + 60_000n * MS);
    expect(log).toEqual(["alarm:getAlarm=null"]);
    // The object keeps its id: the Worker's stub reaches the same node and file.
    const c = rig.send("/counter/r2/x");
    await rig.run();
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ n: 2 });
  });
});

describe("alarm retries", () => {
  test("a throwing alarm() fires again after 2 s, 4 s, …, told it's a retry", async () => {
    log.length = 0;
    rig = new Rig(fixtureHost());
    await rig.open();
    const NODE = "do:Probe/f";
    rig.send(`/probe/f/alarm-fail?at=${T0_MS + 1000}&times=2`);
    await rig.run();
    let at = T0 + 1000n * MS;
    await rig.timers(NODE, at);
    expect(rig.platform.nextTimerNs(NODE)).toBe(at + BigInt(ALARM_FIRST_BACKOFF_MS) * MS);
    at += BigInt(ALARM_FIRST_BACKOFF_MS) * MS;
    await rig.timers(NODE, at);
    expect(rig.platform.nextTimerNs(NODE)).toBe(at + 2n * BigInt(ALARM_FIRST_BACKOFF_MS) * MS);
    at += 2n * BigInt(ALARM_FIRST_BACKOFF_MS) * MS;
    await rig.timers(NODE, at);
    expect(log).toEqual(["alarm:getAlarm=null", "alarm:getAlarm=null:retry=1", "alarm:getAlarm=null:retry=2"]);
    expect(rig.platform.nextTimerNs(NODE)).toBeNull();
    const failed = rig.replies.flatMap((r) => r.events).filter((e) => e.name === "alarm.failed");
    expect(failed).toHaveLength(2);
  });

  test("after the last retry the alarm is dropped", async () => {
    log.length = 0;
    rig = new Rig(fixtureHost());
    await rig.open();
    const NODE = "do:Probe/g";
    rig.send(`/probe/g/alarm-fail?at=${T0_MS + 1000}&times=100`);
    await rig.run();
    for (let i = 0; i <= ALARM_MAX_RETRIES; i++) {
      const at = rig.platform.nextTimerNs(NODE);
      expect(at).not.toBeNull();
      await rig.timers(NODE, at!);
    }
    expect(log).toHaveLength(ALARM_MAX_RETRIES + 1);
    expect(rig.platform.nextTimerNs(NODE)).toBeNull();
  });

  test("R3: encodeStructured and default DO observe() never emit a raw '__proto__' JSON key", async () => {
    const { encodeStructured, decodeStructured } = await import("../src/codec.ts");
    const withProto = JSON.parse('{"__proto__":{"x":1},"y":2}');
    const encoded = encodeStructured(withProto);
    const json = JSON.stringify(encoded);
    expect(json).not.toContain('"__proto__":');
    const decoded = decodeStructured(JSON.parse(json)) as Record<string, unknown>;
    expect(Object.hasOwn(decoded, "__proto__")).toBe(true);
    expect((decoded as Record<string, { x: number }>)["__proto__"]).toEqual({ x: 1 });
    expect(decoded["y"]).toBe(2);
    expect(({} as { x?: number }).x).toBeUndefined();

    // Also check nested __proto__ keys inside an object.
    const nested = { outer: JSON.parse('{"__proto__":{"a":9},"b":3}') };
    const nestedJson = JSON.stringify(encodeStructured(nested));
    expect(nestedJson).not.toContain('"__proto__":');
    const decodedNested = decodeStructured(JSON.parse(nestedJson)) as { outer: Record<string, unknown> };
    expect(Object.hasOwn(decodedNested.outer, "__proto__")).toBe(true);
    expect(decodedNested.outer["b"]).toBe(3);

    // Real platform.observe(NODE): injective escaping for both "__proto__" and "\0__proto__" keys,
    // plus a value containing an own "__proto__" key.
    const { serializeStructured } = await import("../src/codec.ts");
    const { Database } = await import("bun:sqlite");
    const { join } = await import("node:path");
    const { readdirSync } = await import("node:fs");
    rig = new Rig(fixtureHost());
    await rig.open();
    const NODE = "do:Probe/proto-obs";
    rig.send("/probe/proto-obs/x");
    await rig.run();
    const doFiles = readdirSync(rig.dataDir, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".sqlite") && f.includes("proto-obs"));
    expect(doFiles.length).toBeGreaterThan(0);
    const db = new Database(join(rig.dataDir, doFiles[0]!));
    try {
      const insert = db.query("insert into _tear_kv (key, value) values (?, ?) on conflict(key) do update set value = excluded.value");
      insert.run("__proto__", serializeStructured(JSON.parse('{"__proto__":{"x":1},"y":2}')));
      insert.run("\0__proto__", serializeStructured("null-prefixed"));
    } finally {
      db.close();
    }
    const observed = (await rig.platform.observe(NODE)) as { kv: Record<string, unknown> };
    const obsJson = JSON.stringify(observed);
    expect(obsJson).not.toContain('"__proto__":');
    expect(Object.hasOwn(observed.kv, "\0__proto__")).toBe(true);
    expect(Object.hasOwn(observed.kv, "\0\0__proto__")).toBe(true);
    expect(observed.kv["\0\0__proto__"]).toBe("null-prefixed");
    expect(decodeStructured(observed.kv["\0__proto__"])).toEqual(JSON.parse('{"__proto__":{"x":1},"y":2}'));
  });
});
