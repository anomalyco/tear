/**
 * D1: prepare/bind/all/first/run/raw, batch (rolled back as a whole on an error), exec, and
 * workerd's result shapes and error messages.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type D1Database, D1Store } from "../src/d1.ts";
import { T0 } from "./helpers.ts";

let dir: string;
let store: D1Store;
let db: D1Database;
let ios: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tear-d1-"));
  store = new D1Store("DB", join(dir, "db.sqlite"), {});
  ios = [];
  db = store.database({
    node: "worker",
    nowNs: () => T0,
    io: (label, f) => {
      ios.push(label);
      return Promise.resolve().then(f);
    },
    choose: () => 0,
  });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("all, first, run, raw: results and metadata as workerd's", async () => {
  expect(await db.exec("create table t (id integer primary key, v text unique); insert into t (v) values ('a')\ninsert into t (v) values ('b')")).toEqual({ count: 2, duration: 0 });
  const ins = await db.prepare("insert into t (v) values (?)").bind("c").run();
  expect(ins).toMatchObject({ success: true, results: [], meta: { changes: 1, last_row_id: 3, changed_db: true, rows_written: 1, duration: 0 } });
  expect((await db.prepare("select * from t order by id").all()).results).toEqual([
    { id: 1, v: "a" },
    { id: 2, v: "b" },
    { id: 3, v: "c" },
  ]);
  expect(await db.prepare("select * from t where id = ?").bind(2).first<object>()).toEqual({ id: 2, v: "b" });
  expect(await db.prepare("select * from t where id = ?").bind(2).first<string>("v")).toBe("b");
  expect(await db.prepare("select * from t where id = 99").first()).toBeNull();
  expect(await db.prepare("select id, v from t where id = 1").raw({ columnNames: true })).toEqual([["id", "v"], [1, "a"]]);
  expect(await db.prepare("select ? as x").bind(true).first<number>("x")).toBe(1);
  expect(ios[0]).toBe("d1 DB: exec");
});

test("errors read as workerd's", async () => {
  await db.exec("create table t (id integer primary key, v text unique)");
  await db.prepare("insert into t (v) values ('a')").run();
  await expect(db.prepare("insert into t (v) values ('a')").run()).rejects.toThrow("D1_ERROR: UNIQUE constraint failed: t.v: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)");
  await expect(db.prepare("select * from t").first("nope")).rejects.toThrow("D1_COLUMN_NOTFOUND: Column not found (nope)");
  await expect(db.prepare("select ?").bind(undefined).all()).rejects.toThrow("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
});

const FK_ERROR = "D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)";

async function foreignKeySchema(): Promise<void> {
  await db.exec("create table users (id text primary key);\ncreate table orders (id text primary key, user_id text not null references users(id))");
  expect(await db.prepare("pragma foreign_keys").first<number>("foreign_keys")).toBe(1);
}

test("foreign key: an insert whose parent does not exist is rejected as D1 does", async () => {
  await foreignKeySchema();
  await expect(db.prepare("insert into orders (id, user_id) values ('o1', 'missing')").run()).rejects.toThrow(FK_ERROR);
});

test("foreign key: deleting a parent that a row references is rejected as D1 does", async () => {
  await foreignKeySchema();
  await db.prepare("insert into users (id) values ('u1')").run();
  await db.prepare("insert into orders (id, user_id) values ('o1', 'u1')").run();
  await expect(db.prepare("delete from users where id = 'u1'").run()).rejects.toThrow(FK_ERROR);
  expect(await db.prepare("select count(*) as n from users where id = 'u1'").first<number>("n")).toBe(1);
});

test("foreign key: a batch inserting a child before its parent is rejected as D1 does", async () => {
  await foreignKeySchema();
  await expect(
    db.batch([db.prepare("insert into orders (id, user_id) values ('o2', 'u2')"), db.prepare("insert into users (id) values ('u2')")]),
  ).rejects.toThrow(FK_ERROR);
  expect(await db.prepare("select count(*) as n from orders where id = 'o2'").first<number>("n")).toBe(0);
});

test("foreign key: a batch with defer_foreign_keys may insert a child before its parent", async () => {
  await foreignKeySchema();
  const results = await db.batch([
    db.prepare("pragma defer_foreign_keys = on"),
    db.prepare("insert into orders (id, user_id) values ('o2', 'u2')"),
    db.prepare("insert into users (id) values ('u2')"),
  ]);
  expect(results.map((r) => r.success)).toEqual([true, true, true]);
  expect(await db.prepare("select count(*) as n from orders where id = 'o2'").first<number>("n")).toBe(1);
});

test("foreign key: a batch with defer_foreign_keys and a missing parent is rejected at commit", async () => {
  await foreignKeySchema();
  await expect(
    db.batch([db.prepare("pragma defer_foreign_keys = on"), db.prepare("insert into orders (id, user_id) values ('o3', 'missing')")]),
  ).rejects.toThrow(FK_ERROR);
  expect(await db.prepare("select count(*) as n from orders where id = 'o3'").first<number>("n")).toBe(0);
});

test("exec runs one query per line, as workerd: a statement spanning lines fails naming its line", async () => {
  // workerd's D1 exec() sends each line as a query of its own, so a multi-line CREATE TABLE fails
  // in production (workers-sdk#9133); tear fails it the same way rather than pass what deploys broken.
  await expect(db.exec("CREATE TABLE users (\n  id INTEGER PRIMARY KEY,\n  name TEXT\n);")).rejects.toThrow(
    "D1_EXEC_ERROR: Error in line 1: CREATE TABLE users (: incomplete input: SQLITE_ERROR",
  );
  expect((await db.prepare("select count(*) as n from sqlite_master where name = 'users'").first<number>("n"))).toBe(0);
  // One statement per line (or several on a line) is a migration exec runs.
  const migration = ["CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);", "", "INSERT INTO users (name) VALUES ('a'); INSERT INTO users (name) VALUES ('b');", "CREATE INDEX users_name ON users (name);"].join("\n");
  expect(await db.exec(migration)).toEqual({ count: 3, duration: 0 });
  expect((await db.prepare("select name from users order by id").all()).results).toEqual([{ name: "a" }, { name: "b" }]);
  // A failing line is named by its number in the query as given, blank lines included.
  await expect(db.exec("INSERT INTO users (name) VALUES ('c');\n\nINSERT INTO nope VALUES (1);")).rejects.toThrow(
    "D1_EXEC_ERROR: Error in line 3: INSERT INTO nope VALUES (1);: no such table: nope: SQLITE_ERROR",
  );
});

test("a batch is one transaction: an error rolls every statement back", async () => {
  await db.exec("create table t (id integer primary key, v text unique)");
  await db.prepare("insert into t (v) values ('a')").run();
  await expect(db.batch([db.prepare("insert into t (v) values ('b')"), db.prepare("insert into t (v) values ('a')")])).rejects.toThrow(/UNIQUE/);
  expect((await db.prepare("select v from t order by v").all()).results).toEqual([{ v: "a" }]);
  const ok = await db.batch([db.prepare("insert into t (v) values (?)").bind("b"), db.prepare("select count(*) as n from t")]);
  expect(ok.map((r) => r.results)).toEqual([[], [{ n: 2 }]]);
});

test("T67/T16: withSession, dump, duplicate columns in raw(), own-property first(), rows_read, multi-stmt prepare reject, TZ-independent Date bind error", async () => {
  await db.exec("create table t (id integer primary key, v text)");
  await db.prepare("insert into t (v) values (?)").bind("a").run();
  await db.prepare("insert into t (v) values (?)").bind("b").run();

  // Duplicate column names in raw() preserve every positional column (not clobbered by object keys).
  expect(await db.prepare("select 1 as a, 2 as a").raw({ columnNames: true })).toEqual([
    ["a", "a"],
    [1, 2],
  ]);

  // first(column) checks own properties only (no prototype-chain leakage).
  await expect(db.prepare("select id from t").first("constructor")).rejects.toThrow("D1_COLUMN_NOTFOUND: Column not found (constructor)");
  await expect(db.prepare("select id from t").first("toString")).rejects.toThrow("D1_COLUMN_NOTFOUND: Column not found (toString)");

  // UPDATE/DELETE reports rows_read > 0 when scanning/modifying rows.
  const upd = await db.prepare("update t set v = ? where id = 1").bind("a2").run();
  expect(upd.meta.rows_written).toBe(1);
  expect(upd.meta.rows_read).toBeGreaterThanOrEqual(1);

  // prepare() rejects multiple statements.
  await expect(db.prepare("select 1; select 2").all()).rejects.toThrow(/D1_ERROR:.*single SQL statement/);

  // withSession() supports prepare, batch, and deterministic getBookmark().
  const session = db.withSession("first-primary");
  expect(session.getBookmark()).toBeNull();
  const sres = await session.prepare("select count(*) as n from t").first<number>("n");
  expect(sres).toBe(2);
  expect(session.getBookmark()).toMatch(/^00000000-\d{8}$/);
  const bres = await session.batch([session.prepare("insert into t (v) values (?)").bind("c")]);
  expect(bres[0]!.meta.changes).toBe(1);

  // dump() returns a valid SQLite database ArrayBuffer ("SQLite format 3\0").
  const buf = await db.dump();
  expect(buf).toBeInstanceOf(ArrayBuffer);
  expect(new TextDecoder().decode(new Uint8Array(buf).slice(0, 15))).toBe("SQLite format 3");

  // T16: D1_TYPE_ERROR for Date is TZ-independent (no Date.prototype.toString()).
  await expect(db.prepare("select ?").bind(new Date(0)).all()).rejects.toThrow(
    "D1_TYPE_ERROR: Type 'object' not supported for value '[object Date]'",
  );
});

test("BLOB bindings (Uint8Array, ArrayBuffer, DataView, Int16Array subview, number[], empty) round-trip as number[] across all query methods", async () => {
  await db.exec("create table blobs (id integer primary key, b blob)");

  const backing = new Uint8Array([9, 1, 2, 3, 9]);
  const u8Sub = backing.subarray(1, 4); // [1, 2, 3]

  const ab = new Uint8Array([10, 20, 30]).buffer;

  const dvBacking = new Uint8Array([99, 40, 50, 60, 99]);
  const dv = new DataView(dvBacking.buffer, 1, 3); // [40, 50, 60]

  const i16Backing = new Int16Array([0x0102, 0x0304, 0x0506, 0x0708]);
  const i16Sub = i16Backing.subarray(1, 3);
  const i16Expected = Array.from(new Uint8Array(i16Sub.buffer, i16Sub.byteOffset, i16Sub.byteLength));

  const byteArr = [0, 1, 127, 255];
  const emptyArr: number[] = [];
  const emptyU8 = new Uint8Array(0);

  await db.prepare("insert into blobs (id, b) values (1, ?)").bind(u8Sub).run();
  await db.prepare("insert into blobs (id, b) values (2, ?)").bind(ab).run();
  await db.prepare("insert into blobs (id, b) values (3, ?)").bind(dv).run();
  await db.prepare("insert into blobs (id, b) values (4, ?)").bind(i16Sub).run();
  await db.prepare("insert into blobs (id, b) values (5, ?)").bind(byteArr).run();
  await db.prepare("insert into blobs (id, b) values (6, ?)").bind(emptyArr).run();
  const retRun = await db.prepare("insert into blobs (id, b) values (7, ?) returning id, b").bind(emptyU8).run<{ id: number; b: number[] }>();

  // run() with RETURNING returns number[]
  expect(retRun.results).toEqual([{ id: 7, b: [] }]);
  expect(Array.isArray(retRun.results[0]!.b)).toBe(true);

  // all() returns number[] and JSON.stringify produces JSON arrays, not {"0":...}
  const all = await db.prepare("select id, b from blobs order by id").all<{ id: number; b: number[] }>();
  expect(all.results).toEqual([
    { id: 1, b: [1, 2, 3] },
    { id: 2, b: [10, 20, 30] },
    { id: 3, b: [40, 50, 60] },
    { id: 4, b: i16Expected },
    { id: 5, b: [0, 1, 127, 255] },
    { id: 6, b: [] },
    { id: 7, b: [] },
  ]);
  for (const row of all.results) {
    expect(Array.isArray(row.b)).toBe(true);
    expect(row.b instanceof Uint8Array).toBe(false);
  }
  expect(JSON.stringify(all.results[0])).toBe('{"id":1,"b":[1,2,3]}');

  // first() and first(column) return number[]
  const firstRow = await db.prepare("select id, b from blobs where id = 1").first<{ id: number; b: number[] }>();
  expect(firstRow).toEqual({ id: 1, b: [1, 2, 3] });
  expect(Array.isArray(firstRow!.b)).toBe(true);
  const firstCol = await db.prepare("select b from blobs where id = 5").first<number[]>("b");
  expect(firstCol).toEqual([0, 1, 127, 255]);
  expect(Array.isArray(firstCol)).toBe(true);

  // raw() and raw({ columnNames: true }) return number[]
  const rawRows = await db.prepare("select id, b from blobs where id in (1, 6) order by id").raw<[number, number[]]>();
  expect(rawRows).toEqual([
    [1, [1, 2, 3]],
    [6, []],
  ]);
  expect(Array.isArray(rawRows[0]![1])).toBe(true);
  expect(Array.isArray(rawRows[1]![1])).toBe(true);
  const rawWithCols = await db.prepare("select b from blobs where id = 1").raw({ columnNames: true });
  expect(rawWithCols).toEqual([["b"], [[1, 2, 3]]]);

  // batch() returns number[]
  const batched = await db.batch<{ b: number[] }>([
    db.prepare("select b from blobs where id = 1"),
    db.prepare("select b from blobs where id = 6"),
  ]);
  expect(batched.map((r) => r.results)).toEqual([[{ b: [1, 2, 3] }], [{ b: [] }]]);
  expect(Array.isArray(batched[0]!.results[0]!.b)).toBe(true);
  expect(Array.isArray(batched[1]!.results[0]!.b)).toBe(true);

  // SQL BLOB literals also read back as number[]
  expect(await db.prepare("select X'' as empty, X'deadbeef' as hex").first()).toEqual({
    empty: [],
    hex: [0xde, 0xad, 0xbe, 0xef],
  });

  // D1Store.query() observation interface continues to work undisturbed.
  const observed = store.query<{ id: number; b: Uint8Array }>("select id, b from blobs where id = ?", 1);
  expect(observed.length).toBe(1);
  expect(Array.from(observed[0]!.b)).toEqual([1, 2, 3]);
});

test("bind() snapshots ArrayBuffer, views, and number[] at bind time so later mutations do not affect execution", async () => {
  await db.exec("create table snap (id integer primary key, b blob)");

  const u8 = new Uint8Array([1, 2, 3]);
  const stmtU8 = db.prepare("insert into snap (id, b) values (1, ?)").bind(u8);
  u8.set([9, 9, 9]);

  const ab = new Uint8Array([4, 5, 6]).buffer;
  const stmtAb = db.prepare("insert into snap (id, b) values (2, ?)").bind(ab);
  new Uint8Array(ab).set([8, 8, 8]);

  const dvBuf = new Uint8Array([0, 7, 8, 9, 0]);
  const dv = new DataView(dvBuf.buffer, 1, 3);
  const stmtDv = db.prepare("insert into snap (id, b) values (3, ?)").bind(dv);
  dvBuf.fill(77);

  const arr = [10, 11, 12];
  const stmtArr = db.prepare("insert into snap (id, b) values (4, ?)").bind(arr);
  arr[0] = 99;
  arr.push(100);

  // Detached ArrayBuffer binds as empty BLOB, matching workerd/buffers.ts
  const detached = new Uint8Array([1, 2, 3]).buffer;
  structuredClone(detached, { transfer: [detached] });
  const stmtDetached = db.prepare("insert into snap (id, b) values (5, ?)").bind(detached);

  const sab = new SharedArrayBuffer(3);
  new Uint8Array(sab).set([21, 22, 23]);
  const stmtSab = db.prepare("insert into snap (id, b) values (6, ?)").bind(sab);
  new Uint8Array(sab).fill(0);

  await db.batch([stmtU8, stmtAb, stmtDv, stmtArr, stmtDetached, stmtSab]);
  const rows = (await db.prepare("select id, b from snap order by id").all<{ id: number; b: number[] }>()).results;
  expect(rows).toEqual([
    { id: 1, b: [1, 2, 3] },
    { id: 2, b: [4, 5, 6] },
    { id: 3, b: [7, 8, 9] },
    { id: 4, b: [10, 11, 12] },
    { id: 5, b: [] },
    { id: 6, b: [21, 22, 23] },
  ]);
});

test("bind() rejects bigint and invalid/sparse byte arrays with D1_TYPE_ERROR (including in batch)", async () => {
  await db.exec("create table t (id integer primary key, v text)");

  await expect(db.prepare("select ?").bind(1n).all()).rejects.toThrow("D1_TYPE_ERROR: Type 'bigint' not supported for value '1'");
  await expect(db.prepare("select ?").bind(0n).first()).rejects.toThrow("D1_TYPE_ERROR: Type 'bigint' not supported for value '0'");

  // Out-of-range, non-integer, NaN, non-number, and sparse arrays all reject with D1_TYPE_ERROR
  const sparse = [1, , 3];
  const badArrays: unknown[] = [[1.5], [256], [-1], [Number.NaN], [Number.POSITIVE_INFINITY], ["a"], [undefined], sparse];
  for (const bad of badArrays) {
    await expect(db.prepare("select ?").bind(bad).all()).rejects.toThrow("D1_TYPE_ERROR: Type 'object' not supported for value '[object Array]'");
  }

  // A bad binding inside batch() rejects with D1_TYPE_ERROR and leaves the database untouched
  await expect(
    db.batch([db.prepare("insert into t (v) values ('should-not-commit')"), db.prepare("select ?").bind(1n)]),
  ).rejects.toThrow("D1_TYPE_ERROR: Type 'bigint' not supported for value '1'");
  expect(await db.prepare("select count(*) as n from t").first<number>("n")).toBe(0);
});

test("re-binding a statement after a bad bind() recovers and preserves withSession() bookmarks", async () => {
  await db.exec("create table t (id integer primary key, v text)");

  // The failing statement itself keeps rejecting, while re-binding it returns a valid statement
  const bad = db.prepare("select ? as v").bind(1n);
  await expect(bad.all()).rejects.toThrow("D1_TYPE_ERROR: Type 'bigint' not supported for value '1'");
  expect((await bad.bind([0xde, 0xad]).all<{ v: number[] }>()).results).toEqual([{ v: [0xde, 0xad] }]);
  await expect(bad.all()).rejects.toThrow("D1_TYPE_ERROR: Type 'bigint' not supported for value '1'");

  // Re-binding a failing session statement keeps the session's onRun bookmark callback intact
  const session = db.withSession("first-primary");
  expect(session.getBookmark()).toBeNull();
  const badSession = session.prepare("insert into t (v) values (?)").bind(1n);
  await expect(badSession.run()).rejects.toThrow("D1_TYPE_ERROR: Type 'bigint' not supported for value '1'");
  expect(session.getBookmark()).toBeNull();

  const recovered = await badSession.bind("recovered").run();
  expect(recovered.meta.changes).toBe(1);
  expect(session.getBookmark()).toBe("00000000-00000001");
  expect(await db.prepare("select v from t").first<string>("v")).toBe("recovered");
});
