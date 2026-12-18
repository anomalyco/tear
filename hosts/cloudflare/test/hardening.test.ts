/**
 * Storage hardening: a put not awaited completes before a transaction begins (so a rollback
 * doesn't undo it), a restarted host finds its objects' alarms again, and a throwing `alarm()`
 * is retried with workerd's backoff.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflare } from "../src/platform.ts";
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

  test("a restarted host finds objects whose names differ only in case or are long, each with its own storage, in the same order", async () => {
    // 28 CJK characters: 252 bytes once percent-encoded, past what a file name can hold.
    const long = "房".repeat(28);
    const names = ["Room", "room", long, "a", "a!", "a b"];
    const url = (name: string) => `/counter/x/incr?json-name=${encodeURIComponent(JSON.stringify(name))}`;
    rig = new Rig(fixtureHost());
    await rig.open();
    for (const [i, name] of names.entries()) {
      for (let n = 0; n <= i; n++) rig.send(url(name));
    }
    await rig.run();
    const paths = names.map((name) => rig!.platform.storageFile(`do:Counter/${name}`).path);
    const dataDir = rig.dataDir;
    await rig.close();

    rig = new Rig(fixtureHost());
    const reopened = await rig.open(1n, dataDir, true);
    // The order a restart always reported: that of the old file names, `encodeURIComponent(name).sqlite`.
    expect(reopened.nodes.map((n) => n.name)).toEqual([long, "Room", "a!", "a b", "a", "room"].map((name) => `do:Counter/${name}`));
    // The same name is the same file, and the object's count goes on from where it was.
    expect(names.map((name) => rig!.platform.storageFile(`do:Counter/${name}`).path)).toEqual(paths);
    const cs = names.map((name) => rig!.send(url(name)));
    await rig.run();
    expect(cs.map((c) => JSON.parse(rig!.response(c)!.text))).toEqual([{ n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }, { n: 6 }, { n: 7 }]);
  });
});

describe("classes", () => {
  test("classes that differ only in case, or have a long name, each keep their own objects, across a restart too", async () => {
    // Three classes: `Room`, `room` and a 300-character name, each with one object named "x".
    const long = `L${"o".repeat(299)}`;
    const dir = mkdtempSync(join(tmpdir(), "tear-cf-classes-"));
    writeFileSync(
      join(dir, "worker.ts"),
      `class Counter {
        state: any;
        constructor(state: any) { this.state = state; }
        async fetch() {
          const n = ((await this.state.storage.get("n")) ?? 0) + 1;
          await this.state.storage.put("n", n);
          return Response.json({ n });
        }
      }
      export class Room extends Counter {}
      export class room extends Counter {}
      export class ${long} extends Counter {}
      export default {
        async fetch(req: Request, env: any) {
          const ns = env[new URL(req.url).pathname.slice(1)];
          return ns.get(ns.idFromName("x")).fetch("http://do/");
        },
      };`,
    );
    const bindings = [
      ["UPPER", "Room"],
      ["LOWER", "room"],
      ["LONG", long],
    ];
    writeFileSync(
      join(dir, "wrangler.toml"),
      `main = "./worker.ts"\n${bindings.map(([name, cls]) => `[[durable_objects.bindings]]\nname = "${name}"\nclass_name = "${cls}"\n`).join("")}`,
    );
    const nodes = ["do:Room/x", "do:room/x", `do:${long}/x`];
    const counts = async (times: number[]) => {
      const cs = bindings.flatMap(([name], i) => Array.from({ length: times[i]! }, () => rig!.send(`/${name}`)));
      await rig!.run();
      return cs.map((c) => rig!.response(c)!.text);
    };

    rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.toml") }));
    await rig.open();
    expect(await counts([1, 2, 3])).toEqual(['{"n":1}', '{"n":1}', '{"n":2}', '{"n":1}', '{"n":2}', '{"n":3}']);
    expect(rig.nodes).toEqual(nodes);
    const dataDir = rig.dataDir;
    await rig.close();

    // A restart finds each class's object in its own directory, and only there.
    rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.toml") }));
    const reopened = await rig.open(1n, dataDir, true);
    expect(reopened.nodes.map((n) => n.name)).toEqual(nodes);
    expect(await counts([1, 1, 1])).toEqual(['{"n":2}', '{"n":3}', '{"n":4}']);
  });
});

describe("object metadata", () => {
  test("a new object's own SQL sees only the platform's two writes for its id and name", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const c = rig.send("/probe/fresh/sql-changes", "GET");
    await rig.run();
    expect(JSON.parse(rig.response(c)!.text)).toEqual({ n: 2, id: 2 });
  });

  test("an object first reached through idFromString keeps its name across a restart", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    rig.send("/counter/hexed/incr?by-hex");
    await rig.run();
    expect(rig.nodes).toEqual(["do:Counter/hexed"]);
    const dataDir = rig.dataDir;
    await rig.close();

    rig = new Rig(fixtureHost());
    const reopened = await rig.open(1n, dataDir, true);
    expect(reopened.nodes.map((n) => n.name)).toEqual(["do:Counter/hexed"]);
    const c = rig.send("/counter/hexed/incr");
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
