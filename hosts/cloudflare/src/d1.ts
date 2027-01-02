/**
 * D1 databases (`d1_databases`): `prepare(sql).bind(…).all() / first() / run() / raw()`,
 * `batch()`, `exec()`, `withSession()` and `dump()` over `bun:sqlite` in
 * `${dataDir}/d1/<binding>.sqlite`, with SQLite's clock and random functions driven natively by
 * Ring 1 (`libtear_det` + `sqlite3_tearsqlite_init`). Results, metadata and errors are shaped as
 * Miniflare's (`D1_ERROR: <message>: SQLITE_<CODE>`).
 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { copyBufferBytes } from "./buffers.ts";
import { configureJournal, openDatabase } from "./sqlite.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { BindingContext } from "./kv.ts";
import { type SqlEnv, splitStatements } from "./sql.ts";
import { runSql, sqliteError } from "./storage.ts";

export interface D1Meta {
  readonly served_by: string;
  readonly duration: number;
  readonly changes: number;
  readonly last_row_id: number;
  readonly changed_db: boolean;
  readonly size_after: number;
  readonly rows_read: number;
  readonly rows_written: number;
}

export interface D1Result<T = Record<string, unknown>> {
  readonly success: true;
  readonly meta: D1Meta;
  readonly results: T[];
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(column?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]>;
}

export interface D1DatabaseSession {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  getBookmark(): string | null;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(query: string): Promise<{ count: number; duration: number }>;
  withSession(constraintOrBookmark?: string): D1DatabaseSession;
  dump(): Promise<ArrayBuffer>;
}

/** A bound statement's text and values. */
const STATEMENT = Symbol("tear-d1-statement");
const STATEMENT_ERROR = Symbol("tear-d1-statement-error");
interface Bound {
  readonly sql: string;
  readonly params: SQLQueryBindings[];
}

function d1Error(err: unknown): Error {
  const e = sqliteError(err, "D1_ERROR: ");
  return e instanceof Error ? e : new Error(String(e));
}

function formatBadValue(v: unknown): string {
  // Never call Date.prototype.toString() (TZ-dependent, T16): use Object.prototype.toString for objects.
  if (typeof v === "object" && v !== null) return Object.prototype.toString.call(v);
  return String(v);
}

function copyByteArray(v: readonly unknown[]): Uint8Array | null {
  const vals: number[] = [];
  for (let i = 0; i < v.length; i++) {
    if (!Object.hasOwn(v, i)) return null;
    const b = v[i];
    if (typeof b !== "number" || !Number.isInteger(b) || b < 0 || b >= 256) return null;
    vals.push(b);
  }
  return new Uint8Array(vals);
}

function param(v: unknown): SQLQueryBindings {
  if (v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" || typeof v === "string") return v;
  if (Array.isArray(v)) {
    const bytes = copyByteArray(v);
    if (bytes !== null) return bytes;
  }
  const bytes = copyBufferBytes(v);
  if (bytes !== null) return bytes;
  throw new Error(`D1_TYPE_ERROR: Type '${typeof v === "object" ? "object" : typeof v}' not supported for value '${formatBadValue(v)}'`);
}

function normalizeCell(cell: unknown): unknown {
  if (cell instanceof Uint8Array) return Array.from(cell);
  if (cell instanceof ArrayBuffer) return Array.from(new Uint8Array(cell));
  return cell;
}

/** One database's file, shared by every node of the host. */
export class D1Store {
  readonly db: Database;

  readonly binding: string;
  readonly path: string;
  readonly sqlEnv: SqlEnv;
  readonly servedBy: string;
  private bookmarkSeq = 0;

  constructor(
    binding: string,
    path: string,
    sqlEnv: SqlEnv = {},
    fsync = false,
    servedBy = `miniflare.db`,
  ) {
    this.binding = binding;
    this.path = path;
    this.sqlEnv = sqlEnv;
    this.servedBy = servedBy;
    mkdirSync(dirname(path), { recursive: true });
    this.db = openDatabase(path, { create: true });
    configureJournal(this.db, fsync);
    // D1 enforces foreign keys on every query and migration (only defer_foreign_keys can postpone a check).
    this.db.run("pragma foreign_keys = on");
  }

  close(): void {
    this.db.close();
  }

  private meta(rowsRead: number, written: number, lastRowId: number): D1Meta {
    const size = this.db.query<{ n: number }, []>("select page_count * page_size as n from pragma_page_count(), pragma_page_size()").get()!.n;
    return {
      served_by: this.servedBy,
      duration: 0,
      changes: written,
      last_row_id: lastRowId,
      changed_db: written > 0,
      size_after: size,
      rows_read: rowsRead,
      rows_written: written,
    };
  }

  private execOne<T>(b: Bound): { result: D1Result<T>; rawRows: unknown[][]; columnNames: string[] } {
    if (splitStatements(b.sql).length > 1) {
      throw new Error("D1_ERROR: prepare() only supports a single SQL statement; use exec() for multiple statements: SQLITE_ERROR");
    }
    let run;
    try {
      run = runSql<T>(this.db, this.sqlEnv, b.sql, b.params);
    } catch (err) {
      throw d1Error(err);
    }
    if (run.rowsWritten > 0) this.bookmarkSeq += 1;
    const rawRows = run.rawRows.map((row) => row.map(normalizeCell));
    const rows = rawRows.map((rowVals) => {
      const obj: Record<string, unknown> = {};
      for (let c = 0; c < run.columnNames.length; c++) {
        const col = run.columnNames[c]!;
        if (col === "__proto__") Object.defineProperty(obj, col, { value: rowVals[c], writable: true, enumerable: true, configurable: true });
        else obj[col] = rowVals[c];
      }
      return obj as T;
    });
    return {
      result: { success: true, meta: this.meta(run.rowsRead, run.rowsWritten, run.lastRowId), results: rows },
      rawRows,
      columnNames: run.columnNames,
    };
  }

  /** The database as `node` sees it (`env[binding]`). */
  database(ctx: BindingContext): D1Database {
    const store = this;
    const label = (op: string) => `d1 ${this.binding}: ${op}`;
    const bindValues = (sql: string, values: unknown[], onRun?: () => void): D1PreparedStatement => {
      let params: SQLQueryBindings[];
      try {
        params = values.map(param);
      } catch (err) {
        // workerd reports bad bindings when the statement runs, not at bind.
        return failing(sql, err, onRun);
      }
      return statement({ sql, params }, onRun);
    };
    const statement = (bound: Bound, onRun?: () => void): D1PreparedStatement & { [STATEMENT]: Bound } => ({
      [STATEMENT]: bound,
      bind: (...values) => bindValues(bound.sql, values, onRun),
      first: (column) =>
        ctx.io(label("first"), () => {
          const { result } = store.execOne<Record<string, unknown>>(bound);
          onRun?.();
          const row = result.results[0];
          if (row === undefined) return null;
          if (column === undefined) return row as never;
          if (!Object.hasOwn(row, column)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
          return row[column] as never;
        }),
      all: <T>() =>
        ctx.io(label("all"), () => {
          const { result } = store.execOne<T>(bound);
          onRun?.();
          return result;
        }),
      run: <T>() =>
        ctx.io(label("run"), () => {
          const { result } = store.execOne<T>(bound);
          onRun?.();
          return result;
        }),
      raw: <T>(options?: { columnNames?: boolean }) =>
        ctx.io(label("raw"), () => {
          const { rawRows, columnNames } = store.execOne<Record<string, unknown>>(bound);
          onRun?.();
          return (options?.columnNames === true ? [columnNames, ...rawRows] : rawRows) as T[];
        }),
    });
    const failing = (sql: string, err: unknown, onRun?: () => void): D1PreparedStatement & { [STATEMENT_ERROR]: unknown } => {
      const reject = () => ctx.io(label("bind"), () => Promise.reject(err));
      return {
        [STATEMENT_ERROR]: err,
        bind: (...values) => bindValues(sql, values, onRun),
        first: reject as never,
        all: reject as never,
        run: reject as never,
        raw: reject as never,
      };
    };
    const runBatch = <T>(statements: D1PreparedStatement[], onRun?: () => void): Promise<D1Result<T>[]> =>
      ctx.io(label("batch"), () => {
        const bounds = statements.map((s) => {
          if (typeof s === "object" && s !== null && STATEMENT_ERROR in s) {
            throw (s as { [STATEMENT_ERROR]: unknown })[STATEMENT_ERROR];
          }
          const b = typeof s === "object" && s !== null ? (s as { [STATEMENT]?: Bound })[STATEMENT] : undefined;
          if (b === undefined) throw new TypeError("D1 batch() takes statements made by this database's prepare()");
          return b;
        });
        const db = store.db;
        db.run("begin");
        try {
          const out = bounds.map((b) => store.execOne<T>(b).result);
          db.run("commit");
          onRun?.();
          return out;
        } catch (err) {
          if (db.inTransaction) db.run("rollback");
          throw d1Error(err);
        }
      });

    return {
      prepare: (query) => statement({ sql: query, params: [] }),
      batch: <T>(statements: D1PreparedStatement[]) => runBatch<T>(statements),
      exec: (query) =>
        ctx.io(label("exec"), () => {
          // D1 runs one query per line (a line may hold several statements): as in workerd, a
          // statement spanning lines fails, on its first line, and the error names that line.
          const lines = query.trim().split("\n");
          let count = 0;
          for (const [i, line] of lines.entries()) {
            if (splitStatements(line).length === 0) continue;
            try {
              const r = runSql(store.db, store.sqlEnv, line);
              if (r.rowsWritten > 0) store.bookmarkSeq += 1;
            } catch (err) {
              const e = sqliteError(err);
              const detail = e instanceof Error ? e.message : String(e);
              throw new Error(`D1_EXEC_ERROR: Error in line ${i + 1}: ${line}: ${detail}`, { cause: e });
            }
            count++;
          }
          return { count, duration: 0 };
        }),
      withSession: (constraintOrBookmark?: string): D1DatabaseSession => {
        let bookmark: string | null =
          constraintOrBookmark !== undefined && constraintOrBookmark !== "first-primary" && constraintOrBookmark !== "first-unconstrained"
            ? constraintOrBookmark
            : null;
        const bump = () => {
          bookmark = `00000000-${String(store.bookmarkSeq).padStart(8, "0")}`;
        };
        return {
          prepare: (query) => statement({ sql: query, params: [] }, bump),
          batch: <T>(statements: D1PreparedStatement[]) => runBatch<T>(statements, bump),
          getBookmark: () => bookmark,
        };
      },
      dump: () =>
        ctx.io(label("dump"), () => {
          const bytes = store.db.serialize();
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        }),
    };
  }

  /** A query on the file for `observe` (read-only use; runs on the platform's connection). */
  query<Row = Record<string, unknown>>(sql: string, ...params: SQLQueryBindings[]): Row[] {
    return this.db.query<Row, SQLQueryBindings[]>(sql).all(...params);
  }
}
