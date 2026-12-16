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
