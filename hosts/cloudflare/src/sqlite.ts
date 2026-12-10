/**
 * `bun:sqlite`, loaded when the first store opens rather than when the package is imported: a
 * system file that pairs a `cloudflare()` host with a `js({ engine: "node" })` one is imported
 * by the Node host's process too, where `bun:sqlite` doesn't exist.
 *
 * When Ring 1 (`libtear_det`) is present (`TEAR_SHM_PATH` + `TEAR_DET_LIB` / `LD_PRELOAD` /
 * `DYLD_INSERT_LIBRARIES`), every opened SQLite connection loads `sqlite3_tearsqlite_init` so C
 * SQLite `random()` and `randomblob(n)` read directly from `TEAR_SHM`'s active per-DO RNG slot,
 * while SQLite's clock functions (`CURRENT_TIMESTAMP`, `datetime('now')`, `unixepoch()`, DDL
 * defaults) read Ring 1's virtual clock natively with zero SQL rewriting.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { Database } from "bun:sqlite";
import { detLibPath } from "./shm.ts";

let Sqlite: typeof Database | undefined;
let customSqliteAttempted = false;

function ensureDarwinCustomSqlite(Ctor: typeof Database): void {
  if (customSqliteAttempted || process.platform !== "darwin") return;
  customSqliteAttempted = true;
  const candidates = [
    process.env["TEAR_SQLITE_LIB"],
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",
  ].filter((p): p is string => typeof p === "string" && p !== "" && existsSync(p));
  for (const lib of candidates) {
    try {
      Ctor.setCustomSQLite(lib);
      return;
    } catch {
      // Try next candidate or fall back to Apple SQLite.
    }
  }
}

function isAppleExtensionUnsupported(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /extension|loadExtension|not supported|SQLITE_ERROR/i.test(msg);
}

/** Opens the SQLite file at `path` (`new Database(path, options)`) and wires `sqlite3_tearsqlite_init` when Ring 1 is active. */
export function openDatabase(path: string, options: ConstructorParameters<typeof Database>[1]): Database {
  Sqlite ??= (createRequire(import.meta.url)("bun:sqlite") as typeof import("bun:sqlite")).Database;
  const detLib = detLibPath();
  if (detLib !== null) ensureDarwinCustomSqlite(Sqlite);
  const db = new Sqlite(path, options);
  if (detLib !== null) {
    try {
      db.loadExtension(detLib, "sqlite3_tearsqlite_init");
    } catch (err) {
      if (!(process.platform === "darwin" && isAppleExtensionUnsupported(err))) {
        db.close();
        throw err;
      }
    }
  }
  return db;
}

/**
 * Configures SQLite journal mode for `db`. Uses WAL outside Ring 1; under Ring 1 (`libtear_det`),
 * uses `delete` + `cache_spill = off` to avoid WAL-shm collisions when `libtear_det` virtualizes
 * `st_ino` to a constant.
 */
export function configureJournal(db: Database, fsync = false): void {
  if (detLibPath() !== null) {
    db.run("pragma journal_mode = delete");
    db.run("pragma cache_spill = off");
  } else {
    db.run("pragma journal_mode = wal");
  }
  if (!fsync) db.run("pragma synchronous = off");
}
