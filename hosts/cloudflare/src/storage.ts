/**
 * A Durable Object's storage: one `bun:sqlite` file per object, under the trial's `dataDir` at
 * `do/<hash>+<Class>/<hash>+<name>.sqlite` ({@link storagePath}). The platform owns it, not the
 * object: eviction drops the object's memory and keeps this file, its key-value pairs, its own SQL
 * tables and its alarm.
 *
 * {@link DoStore} is the synchronous store the platform keeps open; the object sees it through the
 * asynchronous storage API in `state.ts`, which suspends at the input gate. {@link StorageFile}
 * opens the file read-only, for `observe`, without touching the object at all.
 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { configureJournal, openDatabase } from "./sqlite.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { deserializeStructured, serializeStructured } from "./codec.ts";
import { type SqlEnv, splitStatements, tokenize } from "./sql.ts";

/** Tables the platform keeps in every object's file. */
export const KV_TABLE = "_tear_kv";
export const ALARM_TABLE = "_tear_alarm";
/** The object's id, name and node name (`object`), so a restarted host finds the object again from its file. */
export const META_TABLE = "_tear_meta";
/** Hibernatable WebSockets the object accepted: their connection, peer, tags, attachment and url. */
export const WS_TABLE = "_tear_ws";

/** workerd retries a throwing `alarm()` with exponential backoff from 2 s, at most 6 times. */
export const ALARM_MAX_RETRIES = 6;
export const ALARM_FIRST_BACKOFF_MS = 2000;
/** How often the backoff doubles at most. Only failures before `alarm()` started, which have no limit, reach it. */
const ALARM_MAX_DOUBLINGS = 9;

/** The result of one SQL script on a connection: the last statement's rows. */
export interface SqlRun<Row = Record<string, unknown>> {
  readonly rows: Row[];
  readonly rawRows: unknown[][];
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly lastRowId: number;
}

/**
 * A SQLite error as workerd reports it: the message, then the result code and the extended one
 * (`UNIQUE constraint failed: t.k: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)`).
 */
export function sqliteError(err: unknown, prefix = ""): unknown {
  if (!(err instanceof Error) || (err as { name?: string }).name !== "SQLiteError") return err;
  const code = (err as { code?: string }).code ?? "SQLITE_ERROR";
  const primary = code.split("_").slice(0, 2).join("_");
  const extended = primary === code ? "" : ` (extended: ${code})`;
  return new Error(`${prefix}${err.message}: ${primary}${extended}`, { cause: err });
}

/**
 * Runs `query` on `db` with zero SQL rewriting: SQLite's clock and random functions read Ring 1
 * (`libtear_det` + `sqlite3_tearsqlite_init`) using the active `TEAR_SHM` slot. Runs one
 * statement with `bindings`, or a script of several with none.
 */
export function runSql<Row = Record<string, unknown>>(db: Database, env: SqlEnv, query: string, bindings: readonly SQLQueryBindings[] = [], onStatement?: (statement: string) => void): SqlRun<Row> {
  const exec = (): SqlRun<Row> => {
    const statements = splitStatements(query);
    if (statements.length === 0) throw new Error("SQL statement is empty");
    if (statements.length > 1 && bindings.length > 0) throw new Error("a statement with bindings must be the only one in the query");
    const changes = () => db.query<{ n: number; id: number }, []>("select total_changes() as n, last_insert_rowid() as id").get()!;
    const before = changes().n;
    let rows: Row[] = [];
    let rawRows: unknown[][] = [];
    let columnNames: string[] = [];
    let lastText = "";
    for (const [i, text] of statements.entries()) {
      onStatement?.(text);
      const stmt = db.prepare<Row, SQLQueryBindings[]>(text);
      try {
        if (i === statements.length - 1) {
          lastText = text;
          const vals = stmt.values(...(bindings as SQLQueryBindings[])) as unknown[][] | null;
          columnNames = stmt.columnNames;
          rawRows = vals ?? [];
          rows = rawRows.map((rowVals) => {
            const obj: Record<string, unknown> = {};
            for (let c = 0; c < columnNames.length; c++) {
              const col = columnNames[c]!;
              if (col === "__proto__") Object.defineProperty(obj, col, { value: rowVals[c], writable: true, enumerable: true, configurable: true });
              else obj[col] = rowVals[c];
            }
            return obj as Row;
          });
        } else {
          stmt.run();
        }
      } finally {
        stmt.finalize();
      }
    }
    const after = changes();
    const rowsWritten = after.n - before;
    let rowsRead = rawRows.length;
    if (rowsRead === 0 && rowsWritten > 0) {
      const words = tokenize(lastText)
        .filter((t) => t.kind === "word")
        .map((t) => t.text.toLowerCase());
      if (words.some((w) => w === "update" || w === "delete" || w === "replace" || w === "select")) {
        rowsRead = rowsWritten;
      }
    }
    return { rows, rawRows, columnNames, rowsRead, rowsWritten, lastRowId: after.id };
  };
  return env.withSlot !== undefined ? env.withSlot(exec) : exec();
}

/**
 * A path segment for a name that's case-sensitive and unbounded, on file systems that may be neither
 * (APFS and NTFS fold case; a file name is at most 255 bytes): a hash of `key` (128 bits of SHA-256),
 * then a readable copy of the name's first 64 safe characters, at most 97 bytes. The same key always
 * gets the same segment, on any file system, and two keys don't share one. The hash goes first: a
 * name like `CON.txt` would otherwise start a file name Windows reserves. `+` never appears in the
 * names older versions wrote (`encodeURIComponent(name)`), so an old file can't be taken for a new one.
 */
function pathSegment(key: string, name: string): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return `${hash}+${name.slice(0, 64).replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

/** The directory of a Durable Object class's files in `dataDir`. */
export function storageDir(dataDir: string, className: string): string {
  // encodeURIComponent is one-to-one, and throws on a lone surrogate, as the old path did.
  return join(dataDir, "do", pathSegment(encodeURIComponent(className), className));
}

/** Where a Durable Object's file lives in `dataDir`. Its hash covers the class too, so it names one object of one class. */
export function storagePath(dataDir: string, className: string, name: string): string {
  // encodeURIComponent escapes `/`, so the key is one-to-one in the class and the name.
  const key = `${encodeURIComponent(className)}/${encodeURIComponent(name)}`;
  return join(storageDir(dataDir, className), `${pathSegment(key, name)}.sqlite`);
}

/** The pending alarm row: its time, whether it fired and its handler hasn't finished, and its retries. */
export interface AlarmRow {
  readonly alarmNs: bigint;
  readonly running: boolean;
  /** Failed runs so far (0 on the first run). */
  readonly retries: number;
}

/** A hibernatable WebSocket an object accepted, as its file keeps it. */
export interface SocketRow {
  readonly conn: string;
  readonly peer: string;
  readonly tags: string[];
  /** The serialized attachment (JSON), or null. */
  readonly attachment: string | null;
  readonly url: string | null;
  readonly protocol: string | null;
}

/** Key-value values are stored with structured-clone fidelity (`codec.ts`). */
export function encodeValue(value: unknown): string {
  if (value === undefined) throw new TypeError("storage can't hold undefined");
  return serializeStructured(value);
}

export interface ListOptions {
  readonly prefix?: string;
  readonly start?: string;
  /** Cloudflare alias for `start`. */
  readonly startKey?: string;
  readonly startAfter?: string;
  readonly end?: string;
  /** Cloudflare alias for `end`. */
  readonly endKey?: string;
  readonly reverse?: boolean;
  readonly limit?: number;
}

/**
 * Reads each option once, wherever it's defined (a prototype or a getter too), and nothing else:
 * `startKey` and `endKey` only when `start` and `end` aren't set.
 */
export function copyListOptions(o: ListOptions): { [K in Exclude<keyof ListOptions, "startKey" | "endKey">]-?: ListOptions[K] } {
  return {
    start: o.start ?? o.startKey,
    startAfter: o.startAfter,
    end: o.end ?? o.endKey,
    prefix: o.prefix,
    reverse: o.reverse,
    limit: o.limit,
  };
}

/** The platform's synchronous handle on one object's file. */
export class DoStore {
  readonly db: Database;

  readonly path: string;
  /** Slot context for the object's own SQL (`sql.exec`). */
  readonly sqlEnv: SqlEnv;
  /** Whether the object made a table with foreign keys. It stays so, even if the table goes. */
  foreignKeys: boolean;

  constructor(
    path: string,
    sqlEnv: SqlEnv = {},
    fsync = false,
  ) {
    this.path = path;
    this.sqlEnv = sqlEnv;
    mkdirSync(dirname(path), { recursive: true });
    this.db = openDatabase(path, { create: true });
    configureJournal(this.db, fsync);
    this.enforceForeignKeys();
    this.foreignKeys = this.hasForeignKeys();
    // One transaction for the platform's tables: one write, not four.
    this.db.transaction(() => {
      this.db.run(`create table if not exists ${KV_TABLE} (key text primary key, value text not null)`);
      this.db.run(
        `create table if not exists ${ALARM_TABLE} (id integer primary key check (id = 1), alarm_ns text not null, running integer not null default 0, retries integer not null default 0, backoff integer not null default 0, counted integer not null default 0)`,
      );
      this.db.run(`create table if not exists ${META_TABLE} (key text primary key, value text not null)`);
      this.db.run(`create table if not exists ${WS_TABLE} (conn text primary key, peer text not null, tags text not null, attachment text, url text, protocol text)`);
    })();
    // Migrate older _tear_ws tables that lacked url or protocol columns.
    const wsCols = this.db.query<{ name: string }, []>(`pragma table_info(${WS_TABLE})`).all();
    if (!wsCols.some((c) => c.name === "url")) {
      this.db.run(`alter table ${WS_TABLE} add column url text`);
    }
    if (!wsCols.some((c) => c.name === "protocol")) {
      this.db.run(`alter table ${WS_TABLE} add column protocol text`);
    }
    // Migrate older _tear_alarm tables: every failure they recorded counted as a retry.
    if (!this.db.query<{ name: string }, []>(`pragma table_info(${ALARM_TABLE})`).all().some((c) => c.name === "backoff")) {
      this.db.run(`alter table ${ALARM_TABLE} add column backoff integer not null default 0`);
      this.db.run(`alter table ${ALARM_TABLE} add column counted integer not null default 0`);
      this.db.run(`update ${ALARM_TABLE} set backoff = retries, counted = retries > 0`);
    }
    // Opening the file again (a restarted host): an alarm that fired but never finished fires again.
    this.retryAlarm();
  }

  /** Size of the object's SQLite database in bytes (`ctx.storage.sql.databaseSize`). */
  databaseSize(): number {
    return this.db.query<{ n: number }, []>("select page_count * page_size as n from pragma_page_count(), pragma_page_size()").get()!.n;
  }

  hasForeignKeys(): boolean {
    return this.db.query("select 1 from sqlite_master m, pragma_foreign_key_list(m.name) where m.type = 'table' limit 1").get() !== null;
  }

  /** As workerd does for each new connection. The app can turn them off for its own. */
  enforceForeignKeys(): void {
    this.db.run("pragma foreign_keys = on");
  }

  /** The object's own SQL (`ctx.storage.sql.exec`), deterministic, one statement or a script. `onStatement` is called with each before it runs. */
  exec<Row = Record<string, unknown>>(query: string, bindings: readonly SQLQueryBindings[], onStatement?: (statement: string) => void): SqlRun<Row> {
    try {
      return runSql<Row>(this.db, this.sqlEnv, query, bindings, onStatement);
    } catch (err) {
      throw sqliteError(err);
    }
  }

  meta(key: string): string | null {
    return this.db.query<{ value: string }, [string]>(`select value from ${META_TABLE} where key = ?`).get(key)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.query(`insert into ${META_TABLE} (key, value) values (?, ?) on conflict(key) do update set value = excluded.value`).run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.query(`delete from ${META_TABLE} where key = ?`).run(key);
  }

  sockets(): SocketRow[] {
    return this.db
      .query<{ conn: string; peer: string; tags: string; attachment: string | null; url: string | null; protocol: string | null }, []>(
        `select conn, peer, tags, attachment, url, protocol from ${WS_TABLE} order by rowid`,
      )
      .all()
      .map((r) => ({ conn: r.conn, peer: r.peer, tags: JSON.parse(r.tags) as string[], attachment: r.attachment, url: r.url, protocol: r.protocol }));
  }

  addSocket(conn: string, peer: string, tags: readonly string[], url: string | null = null, protocol: string | null = null): void {
    this.db
      .query(`insert or replace into ${WS_TABLE} (conn, peer, tags, attachment, url, protocol) values (?, ?, ?, null, ?, ?)`)
      .run(conn, peer, JSON.stringify(tags), url, protocol);
  }

  setAttachment(conn: string, attachment: string | null): void {
    this.db.query(`update ${WS_TABLE} set attachment = ? where conn = ?`).run(attachment, conn);
  }

  removeSocket(conn: string): void {
    this.db.query(`delete from ${WS_TABLE} where conn = ?`).run(conn);
  }

  /** A restarted host's connections are gone: so are the sockets it had accepted. */
  clearSockets(): void {
    this.db.run(`delete from ${WS_TABLE}`);
  }

  get(key: string): unknown {
    const row = this.db.query<{ value: string }, [string]>(`select value from ${KV_TABLE} where key = ?`).get(key);
    return row === null ? undefined : deserializeStructured(row.value);
  }

  put(key: string, value: unknown): void {
    this.putEncoded(key, encodeValue(value));
  }

  /** Stores a value {@link encodeValue} already encoded. */
  putEncoded(key: string, encoded: string): void {
    this.db.query(`insert into ${KV_TABLE} (key, value) values (?, ?) on conflict(key) do update set value = excluded.value`).run(key, encoded);
  }

  delete(key: string): boolean {
    return this.db.query(`delete from ${KV_TABLE} where key = ?`).run(key).changes > 0;
  }

  /**
   * Deletes all of the object's data, as a SQLite-backed object's `deleteAll()` does: its
   * key-value pairs, its alarm, and its own SQL tables (with their indexes, views and triggers).
   */
  deleteAll(): void {
    // So that tables can go in any order, until the transaction this runs in ends.
    this.db.run("pragma defer_foreign_keys = on");
    this.db.run(`delete from ${KV_TABLE}`);
    this.db.run(`delete from ${ALARM_TABLE}`);
    const own = this.db
      .query<{ type: string; name: string }, []>("select type, name from sqlite_master where name not like 'sqlite_%' and name not like '_tear_%' and type in ('table', 'view')")
      .all();
    for (const o of own) this.db.run(`drop ${o.type} if exists "${o.name.replaceAll('"', '""')}"`);
  }

  list(opts: ListOptions = {}): Map<string, unknown> {
    return listKv(this.db, opts);
  }

  alarm(): AlarmRow | null {
    return readAlarm(this.db);
  }

  /** Sets (or replaces) the one pending alarm. A pending alarm is never running. */
  setAlarm(alarmNs: bigint): void {
    this.db
      .query(
        `insert into ${ALARM_TABLE} (id, alarm_ns, running, retries) values (1, ?, 0, 0) on conflict(id) do update set alarm_ns = excluded.alarm_ns, running = 0, retries = 0, backoff = 0, counted = 0`,
      )
      .run(alarmNs.toString());
  }

  /**
   * A fired alarm failed: unless its handler set a new alarm, it fires again after workerd's
   * backoff (2 s, 4 s, … from `nowNs`). `counted` when the handler had started: that's a retry, at
   * most {@link ALARM_MAX_RETRIES} times, then it's dropped, and the first one after failures that
   * didn't count starts the backoff over. Returns the retry's time, or null.
   */
  failAlarm(nowNs: bigint, counted = true): bigint | null {
    const row = this.alarm();
    if (row === null || !row.running) return null;
    if (row.retries >= ALARM_MAX_RETRIES) {
      this.finishAlarm();
      return null;
    }
    const last = this.db.query<{ backoff: number; counted: number }, []>(`select backoff, counted from ${ALARM_TABLE} where id = 1`).get()!;
    const backoff = counted && last.counted === 0 ? 0 : Math.min(last.backoff, ALARM_MAX_DOUBLINGS);
    const at = nowNs + BigInt(ALARM_FIRST_BACKOFF_MS * 2 ** backoff) * 1_000_000n;
    this.db
      .query(`update ${ALARM_TABLE} set alarm_ns = ?, running = 0, retries = retries + ?, backoff = ?, counted = ? where running = 1`)
      .run(at.toString(), Number(counted), backoff + 1, Number(counted));
    return at;
  }

  deleteAlarm(): void {
    this.db.run(`delete from ${ALARM_TABLE}`);
  }

  /** The alarm fired: it stays stored (so eviction retries it) but no longer counts as pending. */
  markRunning(): void {
    this.db.run(`update ${ALARM_TABLE} set running = 1`);
  }

  /** The handler of a fired alarm finished: the alarm is gone, unless the handler set a new one. */
  finishAlarm(): void {
    this.db.run(`delete from ${ALARM_TABLE} where running = 1`);
  }

  /** An evicted object's fired alarm fires again: it's pending once more. */
  retryAlarm(): void {
    this.db.run(`update ${ALARM_TABLE} set running = 0`);
  }

  /** The pending alarm's time (not one that fired and is running). */
  pendingAlarmNs(): bigint | null {
    const row = this.alarm();
    return row === null || row.running ? null : row.alarmNs;
  }

  close(): void {
    this.db.close();
  }
}

function readAlarm(db: Database): AlarmRow | null {
  const row = db.query<{ alarm_ns: string; running: number; retries: number }, []>(`select alarm_ns, running, retries from ${ALARM_TABLE} where id = 1`).get();
  return row === null ? null : { alarmNs: BigInt(row.alarm_ns), running: row.running !== 0, retries: row.retries };
}

function listKv(db: Database, opts: ListOptions): Map<string, unknown> {
  const where: string[] = [];
  const args: string[] = [];
  if (opts.prefix !== undefined) {
    // SQLite's substr counts characters (code points), not UTF-16 units.
    where.push("substr(key, 1, ?) = ?");
    args.push(String([...opts.prefix].length), opts.prefix);
  }
  const start = opts.start ?? opts.startKey;
  if (start !== undefined) {
    where.push("key >= ?");
    args.push(start);
  }
  if (opts.startAfter !== undefined) {
    where.push("key > ?");
    args.push(opts.startAfter);
  }
  const end = opts.end ?? opts.endKey;
  if (end !== undefined) {
    where.push("key < ?");
    args.push(end);
  }
  const sql =
    `select key, value from ${KV_TABLE}` +
    (where.length > 0 ? ` where ${where.join(" and ")}` : "") +
    ` order by key ${opts.reverse === true ? "desc" : "asc"}` +
    (opts.limit !== undefined ? ` limit ${Math.max(0, Math.floor(opts.limit))}` : "");
  const rows = db.query<{ key: string; value: string }, string[]>(sql).all(...args);
  return new Map(rows.map((r) => [r.key, deserializeStructured(r.value)]));
}

/**
 * A Durable Object's file opened read-only, for `observe`: reading it never instantiates, wakes or
 * otherwise touches the object, evicted or not. Each read opens and closes the file.
 */
export class StorageFile {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  /** Whether the object ever stored anything (its file exists). */
  get exists(): boolean {
    return existsSync(this.path);
  }

  private read<T>(fallback: T, f: (db: Database) => T): T {
    if (!this.exists) return fallback;
    const db = openDatabase(this.path, { readonly: true });
    try {
      return f(db);
    } finally {
      db.close();
    }
  }

  /** A query over the object's own SQL tables (or the platform's), as a tagged template. */
  sql<Row = Record<string, unknown>>(strings: TemplateStringsArray, ...values: SQLQueryBindings[]): Row[] {
    const text = strings.reduce((acc, s, n) => acc + (n > 0 ? "?" : "") + s, "");
    return this.read<Row[]>([], (db) => db.query<Row, SQLQueryBindings[]>(text).all(...values));
  }

  get(key: string): unknown {
    return this.read<unknown>(undefined, (db) => {
      const row = db.query<{ value: string }, [string]>(`select value from ${KV_TABLE} where key = ?`).get(key);
      return row === null ? undefined : deserializeStructured(row.value);
    });
  }

  list(opts: ListOptions = {}): Map<string, unknown> {
    return this.read(new Map<string, unknown>(), (db) => listKv(db, opts));
  }

  /** The stored alarm (pending or running), or null. */
  alarm(): AlarmRow | null {
    return this.read<AlarmRow | null>(null, readAlarm);
  }
}
