/** Storage files: alarms re-armed on reopen, WAL for read-only observation. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ALARM_TABLE, DoStore, StorageFile, detLibPath, storagePath } from "../src/index.ts";
import { GatedStorage } from "../src/state.ts";

describe("storage files", () => {
  test("reopening a file (a restarted host) re-arms an alarm that fired but never finished", () => {
    const path = join(mkdtempSync(join(tmpdir(), "tear-cf-")), "x.sqlite");
    const a = new DoStore(path);
    a.setAlarm(5n);
    a.markRunning();
    expect(a.pendingAlarmNs()).toBeNull();
    a.close();
    const b = new DoStore(path);
    expect(b.pendingAlarmNs()).toBe(5n);
    b.close();
  });

  test("the file is in WAL mode, so read-only observation sees committed data while a write is open", () => {
    const path = join(mkdtempSync(join(tmpdir(), "tear-cf-")), "y.sqlite");
    const store = new DoStore(path);
    expect(store.db.query<{ journal_mode: string }, []>("pragma journal_mode").get()!.journal_mode).toBe(detLibPath() !== null ? "delete" : "wal");
    store.put("k", 1);
    store.db.run("begin");
    store.put("k", 2);
    expect(new StorageFile(path).get("k")).toBe(1);
    store.db.run("commit");
    expect(new StorageFile(path).get("k")).toBe(2);
    store.close();
  });

  test("list({ prefix }) with a non-BMP prefix (an emoji) finds its keys, live and read-only", () => {
    const path = join(mkdtempSync(join(tmpdir(), "tear-cf-")), "emoji.sqlite");
    const store = new DoStore(path);
    for (const k of ["🎉:a", "🎉:b", "🎉x", "🎊:c", "a", "🔑/a", "🔑/b"]) store.put(k, k.length);
    expect([...store.list({ prefix: "🎉:" }).keys()]).toEqual(["🎉:a", "🎉:b"]);
    expect([...store.list({ prefix: "🔑/" }).keys()]).toEqual(["🔑/a", "🔑/b"]);
    expect([...store.list({ prefix: "🎉" }).keys()]).toEqual(["🎉:a", "🎉:b", "🎉x"]);
    expect([...store.list({ prefix: "é🎉" }).keys()]).toEqual([]);
    expect([...new StorageFile(path).list({ prefix: "🎉:" }).keys()]).toEqual(["🎉:a", "🎉:b"]);
    store.close();
  });

  test("storagePath: one file per name, the same on every call, that any file system can hold", () => {
    const file = (name: string) => basename(storagePath("/data", "Counter", name));
    expect(file("Room")).toBe(file("Room"));
    const names = ["Room", "room", "a b", "a_b", "é", "e\u0301", "\ufffd", "", "..", "房".repeat(20), "x".repeat(100_000)];
    const files = names.map(file);
    // Distinct even after folding case, as APFS and NTFS do.
    expect(new Set(files.map((f) => f.toLowerCase())).size).toBe(names.length);
    for (const f of files) {
      expect(f).toMatch(/^[0-9a-f]{32}\+[A-Za-z0-9._-]{0,64}\.sqlite$/);
      expect(Buffer.byteLength(f)).toBeLessThanOrEqual(255);
    }
    // A lone surrogate is refused, as it was when the file was named `encodeURIComponent(name)`.
    expect(() => file("\ud800")).toThrow(URIError);
    // Windows reserves CON, NUL, COM1, … even with an extension: the hash comes first.
    for (const name of ["CON.txt", "NUL.foo", "COM1.x"]) expect(file(name)).toMatch(/^[0-9a-f]{32}\+/);
    // Older versions named the file `encodeURIComponent(name).sqlite`: an object whose name is
    // another's new file name (`<hash>-Room` was one, before `+`) still gets a file of its own.
    const room = file("Room");
    const legacy = room.slice(0, -".sqlite".length);
    expect(`${encodeURIComponent(legacy)}.sqlite`).not.toBe(room);
  });

  test("storagePath: a class gets a directory of its own, that any file system can hold, and its objects' files", () => {
    const dir = (className: string) => basename(dirname(storagePath("/data", className, "x")));
    const long = "C".repeat(300);
    // Distinct even after folding case, as APFS and NTFS do; bounded however long the class name.
    expect(dir("Room").toLowerCase()).not.toBe(dir("room").toLowerCase());
    for (const d of [dir("Room"), dir(long)]) {
      expect(d).toMatch(/^[0-9a-f]{32}\+[A-Za-z0-9._-]{0,64}$/);
      expect(Buffer.byteLength(d)).toBeLessThanOrEqual(255);
    }
    // The class is in the file's hash too: one object name in two classes is two files, even side by side.
    expect(basename(storagePath("/data", "Room", "x"))).not.toBe(basename(storagePath("/data", "Other", "x")));
    // A 300-character class name opens like any other.
    const store = new DoStore(storagePath(mkdtempSync(join(tmpdir(), "tear-cf-")), long, "x"));
    store.close();
  });
});

test("ctx.storage has only its public members, so no property an app sets on it can replace tear's own", () => {
  const storage = new GatedStorage({} as never, 0);
  expect([storage, GatedStorage.prototype].flatMap((o) => Reflect.ownKeys(o)).sort()).toEqual([
    "constructor", "delete", "deleteAlarm", "deleteAll", "get", "getAlarm", "kv", "list", "put", "rollback",
    "setAlarm", "sql", "sync", "transaction", "transactionSync",
  ]);
});

test("ctx.storage.sql works through a Proxy of the storage, and is the same object each time", () => {
  const store = new DoStore(join(mkdtempSync(join(tmpdir(), "tear-cf-")), "proxy.sqlite"));
  const storage = new GatedStorage({ store, generation: 0, ops: [] } as never, 0);
  const proxy = new Proxy(storage, {});
  expect(proxy.sql.exec("select 1 as n").toArray()).toEqual([{ n: 1 }]);
  expect(proxy.sql.databaseSize).toBe(store.databaseSize());
  expect(proxy.sql).toBe(storage.sql);
  store.close();
});

test("an alarm table from before the backoff columns keeps its retry count and backoff", () => {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-alarm-"));
  try {
    const path = join(dir, "old.sqlite");
    const old = new Database(path, { create: true });
    old.run(`create table ${ALARM_TABLE} (id integer primary key check (id = 1), alarm_ns text not null, running integer not null default 0, retries integer not null default 0)`);
    old.run(`insert into ${ALARM_TABLE} values (1, '5', 0, 2)`);
    old.close();
    const store = new DoStore(path);
    store.markRunning();
    expect(store.failAlarm(0n)).toBe(8_000_000_000n);
    expect(store.alarm()).toEqual({ alarmNs: 8_000_000_000n, running: false, retries: 3 });
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
