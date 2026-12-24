/**
 * The `mysqld` a host process owns: one unmodified server, started lazily on tmpfs, kept warm
 * across trials, and reset between them.
 *
 * A host process runs one trial at a time, so it owns one server: one datadir copied from a pristine
 * cache, one Unix socket (never TCP), and one database per trial. The server is configured for a
 * small footprint and for the lock probe the proxy needs: a trimmed `performance_schema` that still
 * sees `data_locks` and `metadata_locks` waits, and timeouts raised past any wall clock the app
 * could wait through. Before it is used it self-checks that both kinds of wait are visible, because
 * too few P_S thread instances silently drop them.
 *
 * The trial database is a copy of a template the test builds once with its own migrations (the
 * `setup` callback). `resetDatabase` brings a trial database back to that template: dirty tables
 * (plus their FK cascade closure) are truncated and re-seeded, or the whole database is rebuilt
 * when the trial changed its table set. Auto-increment counters are restored exactly.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { connectMysql } from "./client.ts";

/** SQL sessions the owned server is administered through (the client is injected). */
export interface SqlSession {
  query(sql: string): Promise<{ readonly rows: ReadonlyArray<ReadonlyArray<string | null>> }>;
  close(): Promise<void> | void;
}

/** Opens a session against the owned server's Unix socket, optionally with a default database. */
export type SqlConnect = (database?: string) => Promise<SqlSession>;

/** What the setup callback is given: enough to connect with any client of the test's choosing. */
export interface MysqlSetupTarget {
  readonly socketPath: string;
  readonly user: string;
  /** The template database the callback builds the app's schema in. */
  readonly database: string;
}

export interface MysqlServerOptions {
  /**
   * Opens sessions against the server's socket. Default: `client.ts`'s minimal client, logging in
   * as the server's user with an empty password over the Unix socket. Tests may pass mysql2 over
   * `socketPath` instead.
   */
  readonly connect?: SqlConnect;
  /** Builds the template database once per server (the app's migrations). */
  readonly setup?: (target: MysqlSetupTarget) => Promise<void>;
  /** Path to `mysqld`; defaults to `TEAR_MYSQLD`, then `mysqld` on `PATH`. */
  readonly binary?: string;
  /** Where the pristine cache and this process's datadir live; defaults to tmpfs when present. */
  readonly root?: string;
  /** Template database name (default `tear_template`). */
  readonly template?: string;
  /**
   * The account the app and `setup` log in as (default `root`, which has no password). The server
   * administers itself as the bootstrap `root` account, and creates this one before `setup` runs.
   */
  readonly user?: string;
  /** Extra `mysqld` arguments, appended last (tests use this to plant settings). */
  readonly mysqldArgs?: readonly string[];
  /**
   * Opt-in cross-process template cache key: a string the caller derives from what `setup` builds
   * (a migrations hash, say). The first host process to need this key runs `setup`, stops
   * `mysqld` cleanly and saves the datadir, template database included; concurrent and later host
   * processes with the same key copy that datadir instead of running `setup` again. Change the key
   * when the migrations change. Default: no cache, every host process runs `setup`.
   */
  readonly templateKey?: string;
}

const DEFAULT_TEMPLATE = "tear_template";
/** The bootstrap account `--initialize-insecure` creates; the server administers itself as it. */
const ADMIN_USER = "root";
const DEFAULT_USER = ADMIN_USER;
const SELF_CHECK_DATABASE = "tear_selfcheck";
const SELF_CHECK_WAIT_MS = 3_000;
const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 30_000;
/**
 * How long a cache lock may be held before it is stale. Below the 120 s first-open deadline
 * (`TEAR_OPEN_TIMEOUT_MS`), so a waiter is never killed by its own open deadline first.
 */
const LOCK_TIMEOUT_MS = 100_000;
/** How many finished template entries the cross-process cache keeps. */
const TEMPLATE_CACHE_ENTRIES = 3;
/** A finished cache entry's directory name: mysqld version and the key's digest. */
const TEMPLATE_ENTRY = /^v\d+(?:-\d+)+-[0-9a-f]{24}$/;
/** How long a finished trial's upstream sessions may take to end before close fails loudly. */
const RETIRE_TIMEOUT_MS = 5_000;
/** Unix socket paths are at most 107 bytes on Linux (104 on macOS); leave room for the name. */
const SOCKET_PATH_LIMIT = 100;

/** Exclusive phases of the server's lifecycle, each holding only its own state. */
type Lifecycle =
  | { readonly phase: "idle" }
  | { readonly phase: "starting"; readonly done: Promise<RunningServer> }
  | { readonly phase: "running"; readonly running: RunningServer }
  | { readonly phase: "stopping"; readonly done: Promise<void> }
  | { readonly phase: "stopped" };

interface RunningServer {
  readonly binary: string;
  readonly version: string;
  readonly directory: string;
  readonly socketPath: string;
  readonly pid: number;
  readonly snapshot: TemplateSnapshot;
}

/** The template's schema and data shape, captured once after the setup callback ran. */
interface TemplateSnapshot {
  readonly database: string;
  readonly tables: readonly string[];
  readonly views: readonly string[];
  /** Every relation in the template: name → `BASE TABLE` or `VIEW`. */
  readonly types: ReadonlyMap<string, string>;
  readonly triggers: readonly string[];
  readonly createTable: ReadonlyMap<string, string>;
  readonly createView: ReadonlyMap<string, string>;
  readonly createTrigger: ReadonlyMap<string, string>;
  /** The insertable columns of each base table, in table order. */
  readonly columns: ReadonlyMap<string, readonly string[]>;
  /** Auto-increment tables whose template next value is not `max + 1` (a counter gap). */
  readonly autoIncrement: ReadonlyMap<string, number>;
  /** Parent table → child tables whose rows an `ON DELETE`/`ON UPDATE` action changes without a counted write. */
  readonly cascade: ReadonlyMap<string, readonly string[]>;
}

interface ResolvedMysqld {
  readonly binary: string;
  readonly version: string;
  readonly basedir: string;
  readonly lcMessagesDir: string;
}

/** The cross-process template cache: one cleanly stopped datadir per mysqld version and key. */
interface TemplateCache {
  readonly mysqld: string;
  readonly directory: string;
  readonly lock: string;
}

interface CachedTemplate {
  readonly dataDirectory: string;
  readonly snapshot: TemplateSnapshot;
}

/**
 * One owned `mysqld`. `start()` is idempotent and lazy; `stop()` ends the server and removes this
 * process's datadir. The process also stops the server on exit (or on SIGINT/SIGTERM, after a clean
 * shutdown), so a crashed or interrupted host leaves no `mysqld` behind.
 */
export class MysqlServer {
  private readonly options: MysqlServerOptions;
  private lifecycle: Lifecycle = { phase: "idle" };
  private address: { readonly socketPath: string; readonly user: string } | null = null;
  private handlers: { readonly exit: () => void; readonly signal: (signal: NodeJS.Signals) => void } | null = null;
  /** This process's run directory and the mysqld in it, for the exit and signal handlers. */
  private run: { readonly directory: string; pid: number | null } | null = null;

  constructor(options: MysqlServerOptions) {
    this.options = options;
  }

  /** The socket the server listens on; throws before `start()`. */
  get socketPath(): string {
    if (this.address === null) throw new Error("MySQL server is not running: call start() first");
    return this.address.socketPath;
  }

  /** The account sessions log in as. */
  get user(): string {
    return this.options.user ?? DEFAULT_USER;
  }

  /** The template database the setup callback builds. */
  get templateDatabase(): string {
    return this.options.template ?? DEFAULT_TEMPLATE;
  }

  /** The server's process id while running. */
  get pid(): number | undefined {
    return this.lifecycle.phase === "running" ? this.lifecycle.running.pid : undefined;
  }

  /** The `mysqld` version, once known. */
  get version(): string | undefined {
    return this.lifecycle.phase === "running" ? this.lifecycle.running.version : undefined;
  }

  /**
   * Starts the owned server, or returns once the one already starting or running is up. The first
   * call in a process resolves the binary, initializes (or copies) the pristine datadir, starts
   * `mysqld`, self-checks the lock probe, and runs `setup` to build the template.
   */
  async start(): Promise<void> {
    const state = this.lifecycle;
    if (state.phase === "running") return;
    if (state.phase === "starting") {
      await state.done;
      return;
    }
    if (state.phase === "stopping") {
      await state.done;
      throw new Error("MySQL server is stopping; create a new MysqlServer instead of restarting this one");
    }
    if (state.phase === "stopped") {
      throw new Error("MySQL server was stopped; create a new MysqlServer instead of restarting this one");
    }

    const done = this.launch();
    this.lifecycle = { phase: "starting", done };
    try {
      const running = await done;
      this.lifecycle = { phase: "running", running };
    } catch (error) {
      this.address = null;
      this.lifecycle = { phase: "stopped" };
      throw error;
    }
  }

  /** Ends the server and removes this process's datadir. Idempotent. */
  async stop(): Promise<void> {
    const state = this.lifecycle;
    if (state.phase === "stopped") return;
    if (state.phase === "idle") {
      this.lifecycle = { phase: "stopped" };
      return;
    }
    if (state.phase === "starting") {
      try {
        await state.done;
      } catch {
        return;
      }
    }
    const started = this.lifecycle;
    if (started.phase === "stopping") {
      await started.done;
      return;
    }
    if (started.phase !== "running") return;

    const done = this.shutdown(started.running);
    this.lifecycle = { phase: "stopping", done };
    await done;
    this.lifecycle = { phase: "stopped" };
  }

  /** Opens an administrative session (the proxy's ungated connection for seeding and observing). */
  async connect(database?: string): Promise<SqlSession> {
    const address = this.address;
    if (address === null) throw new Error("MySQL server is not running: call start() first");
    const factory =
      this.options.connect ??
      ((name?: string) => connectMysql({ socketPath: address.socketPath, user: address.user, database: name }));
    return factory(database);
  }

  /**
   * Creates `'<name>'@'localhost'` with no password and every privilege. The proxy logs in upstream
   * with an empty password, so an app's account must exist here.
   */
  async ensureUser(name: string): Promise<void> {
    const session = await this.connect();
    try {
      await session.query("CREATE USER IF NOT EXISTS " + quoteString(name) + "@'localhost' IDENTIFIED BY ''");
      await session.query("GRANT ALL PRIVILEGES ON *.* TO " + quoteString(name) + "@'localhost' WITH GRANT OPTION");
    } finally {
      await session.close();
    }
  }

  /**
   * Makes database `name` equal to the template: the first time, or after the trial changed the
   * table set, every table, view, trigger and row is recreated; otherwise only the tables the trial
   * wrote (and everything an FK cascade from them could have changed) are truncated and re-seeded.
   * Auto-increment counters return to the template's next value, and other connections to the
   * database are closed first.
   */
  async resetDatabase(name: string): Promise<void> {
    const running = this.requireRunning();
    if (name === running.snapshot.database) throw new Error("resetDatabase: the template database cannot be reset");

    const admin = await this.connect();
    try {
      await this.quiesce(admin, name);
      const current = await tableSet(admin, name);
      const triggers = current === null ? null : await triggerNames(admin, name);
      const rebuild =
        current === null ||
        !sameTableSet(current, running.snapshot.types) ||
        triggers === null ||
        !sameList(triggers, running.snapshot.triggers);

      if (rebuild) {
        await admin.query("DROP DATABASE IF EXISTS " + ident(name));
        await admin.query("CREATE DATABASE " + ident(name));
      }

      const session = await this.connect(name);
      try {
        if (rebuild) await rebuildDatabase(session, running.snapshot, name);
        else await resetDirtyTables(session, running.snapshot, name);
      } finally {
        await session.close();
      }
      await admin.query("TRUNCATE TABLE performance_schema.table_io_waits_summary_by_table");
    } finally {
      await admin.close();
    }
  }

  private requireRunning(): RunningServer {
    const state = this.lifecycle;
    if (state.phase !== "running") throw new Error("MySQL server is not running: call start() first");
    return state.running;
  }

  private async launch(): Promise<RunningServer> {
    const resolved = resolveMysqld(this.options.binary);
    const base = path.join(this.options.root ?? tmpfsRoot(), "tear-mysql-" + currentUid());
    ensurePrivateRoot(base);
    await sweepStaleRuns(base);

    const directory = path.join(base, "run-" + process.pid.toString(36) + "-" + randomTag());
    const datadir = path.join(directory, "data");
    const socketPath = path.join(directory, "s");
    const logPath = path.join(directory, "err.log");
    if (byteLength(socketPath) > SOCKET_PATH_LIMIT) {
      throw new Error(
        "MySQL server: the socket path is too long for a Unix socket (" +
          socketPath +
          "); set the root option to a shorter directory",
      );
    }

    const cache = this.options.templateKey === undefined ? null : templateCache(resolved, base, this.options.templateKey);
    if (cache !== null) mkdirSync(path.dirname(cache.directory), { recursive: true, mode: 0o700 });
    let cached = cache === null ? null : readTemplateCache(cache);
    let releaseLock: (() => void) | null = null;
    if (cache !== null && cached === null) {
      // Only the process that builds the template holds the lock; the others wait here and then
      // copy a datadir whose setup already ran.
      releaseLock = await acquireCacheLock(cache.lock);
      cached = readTemplateCache(cache);
    }

    try {
      const pristine = cached === null ? await ensurePristine(resolved, base) : null;
      mkdirSync(directory, { mode: 0o700 });
      // The run directory exists now: from this point an exit or signal must remove it, even if
      // launch fails or the process exits before it finishes.
      this.run = { directory, pid: null };
      this.installHandlers();
      const copy = await runCommand(["cp", "-a", cached?.dataDirectory ?? pristine!, datadir], childEnv());
      if (copy.code !== 0) {
        rmSync(directory, { recursive: true, force: true });
        throw new Error("MySQL server: copying the datadir failed: " + copy.output.slice(-2000));
      }

      let child = spawnMysqld(resolved, datadir, directory, this.options.mysqldArgs ?? []);
      this.run.pid = child.pid;
      this.address = { socketPath, user: ADMIN_USER };

      try {
        await this.waitReady(socketPath, child.pid, logPath, child);
        await this.selfCheck();
        let snapshot: TemplateSnapshot;
        if (cached !== null) {
          snapshot = cached.snapshot;
        } else {
          snapshot = await this.prepareTemplate(socketPath);
          if (cache !== null) {
            // Only a cleanly stopped server may become the template. Close its other sessions
            // first, then require exit code 0 without a SIGKILL: a killed server can publish a
            // datadir it was still writing.
            await this.closeOtherSessions();
            const clean = await stopChildCleanly(child);
            this.run.pid = null;
            if (!clean) {
              throw new Error(
                "MySQL server: mysqld did not exit cleanly after setup; refusing to save an unclean " +
                  "template at " +
                  cache.directory,
              );
            }
            await saveTemplateCache(cache, datadir, snapshot);
            pruneTemplateCache(path.dirname(cache.directory));
            // Waiters may copy the saved datadir while this process starts its own server again.
            releaseLock?.();
            releaseLock = null;
            child = spawnMysqld(resolved, datadir, directory, this.options.mysqldArgs ?? []);
            this.run.pid = child.pid;
            await this.waitReady(socketPath, child.pid, logPath, child);
          }
        }
        return {
          binary: resolved.binary,
          version: resolved.version,
          directory,
          socketPath,
          pid: child.pid,
          snapshot,
        };
      } catch (error) {
        this.address = null;
        // A template build stops its server before saving the cache: the reaped child's pid is not
        // ours to signal any more, since the kernel may have given it to another process. A live
        // child is stopped, and the handlers stay installed until that stop and the removal finish,
        // so a host process that exits meanwhile still cleans up (see shutdown()).
        const livePid = this.run?.pid ?? null;
        try {
          if (livePid !== null) await stopChild(livePid);
        } finally {
          rmSync(directory, { recursive: true, force: true });
          this.run = null;
          this.removeHandlers();
        }
        throw error;
      }
    } catch (error) {
      // A failure before mysqld was spawned (the copy, or spawn itself): nothing is left to stop,
      // and the handlers must not outlive a launch that will never run a server.
      this.removeHandlers();
      this.run = null;
      rmSync(directory, { recursive: true, force: true });
      throw error;
    } finally {
      releaseLock?.();
    }
  }

  private async waitReady(
    socketPath: string,
    pid: number,
    logPath: string,
    child: Bun.Subprocess<"ignore", "ignore", "ignore">,
  ): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      if (!isAlive(pid) || child.exitCode !== null) {
        throw new Error("MySQL server: mysqld exited during startup\n" + logTail(logPath));
      }
      if (existsSync(socketPath)) {
        try {
          const session = await this.connect();
          try {
            await session.query("SELECT 1");
          } finally {
            await session.close();
          }
          return;
        } catch {
          // The socket exists before the server accepts authentication; keep trying.
        }
      }
      if (Date.now() > deadline) {
        throw new Error(
          "MySQL server: mysqld did not accept connections within " +
            START_TIMEOUT_MS / 1000 +
            " s (socket " +
            socketPath +
            "). If it failed to load shared libraries, set LD_LIBRARY_PATH to the tarball's lib directory.\n" +
            logTail(logPath),
        );
      }
      await delay(20);
    }
  }

  /**
   * Proves the lock probe will work on this server: P_S capacity for the connections a trial opens,
   * a row wait in `data_locks`, and a metadata wait in `metadata_locks`.
   */
  private async selfCheck(): Promise<void> {
    const admin = await this.connect();
    try {
      await this.checkThreadInstances(admin);
      await admin.query("DROP DATABASE IF EXISTS " + ident(SELF_CHECK_DATABASE));
      await admin.query("CREATE DATABASE " + ident(SELF_CHECK_DATABASE));
      await admin.query(
        "CREATE TABLE " + ident(SELF_CHECK_DATABASE) + "." + ident("row_lock") + " (id INT PRIMARY KEY) ENGINE=InnoDB",
      );
      await admin.query("INSERT INTO " + ident(SELF_CHECK_DATABASE) + "." + ident("row_lock") + " VALUES (1)");
      await admin.query(
        "CREATE TABLE " + ident(SELF_CHECK_DATABASE) + "." + ident("mdl_lock") + " (id INT PRIMARY KEY) ENGINE=InnoDB",
      );

      await this.checkWait(
        admin,
        "a row lock",
        [
          "START TRANSACTION",
          "SELECT id FROM " + ident(SELF_CHECK_DATABASE) + "." + ident("row_lock") + " WHERE id = 1 FOR UPDATE",
        ],
        "SELECT id FROM " + ident(SELF_CHECK_DATABASE) + "." + ident("row_lock") + " WHERE id = 1 FOR UPDATE",
        "SELECT COUNT(*) FROM performance_schema.data_locks WHERE OBJECT_SCHEMA = " +
          quoteString(SELF_CHECK_DATABASE) +
          " AND OBJECT_NAME = " +
          quoteString("row_lock") +
          " AND LOCK_STATUS = 'WAITING'",
      );
      await this.checkWait(
        admin,
        "a metadata lock",
        [
          "START TRANSACTION",
          "SELECT id FROM " + ident(SELF_CHECK_DATABASE) + "." + ident("mdl_lock") + " LIMIT 1",
        ],
        "ALTER TABLE " + ident(SELF_CHECK_DATABASE) + "." + ident("mdl_lock") + " ADD COLUMN extra INT",
        "SELECT COUNT(*) FROM performance_schema.metadata_locks WHERE OBJECT_SCHEMA = " +
          quoteString(SELF_CHECK_DATABASE) +
          " AND LOCK_STATUS = 'PENDING'",
      );
    } finally {
      await admin.query("DROP DATABASE IF EXISTS " + ident(SELF_CHECK_DATABASE)).catch(() => {});
      await admin.close();
    }
  }

  /** `performance_schema_max_thread_instances` must cover the trial's connections, or waits silently vanish. */
  private async checkThreadInstances(admin: SqlSession): Promise<void> {
    const result = await admin.query(
      "SELECT @@performance_schema, @@performance_schema_max_thread_instances, " +
        "(SELECT COUNT(*) FROM performance_schema.threads), @@max_connections",
    );
    const row = result.rows[0];
    const enabled = Number(row?.[0] ?? 0);
    const instances = Number(row?.[1] ?? 0);
    const threads = Number(row?.[2] ?? 0);
    const connections = Number(row?.[3] ?? 0);
    if (enabled !== 1) throw new Error(selfCheckFailure("performance_schema is off"));
    // -1 lets MySQL size the table itself; an explicit value must hold every thread a trial can add.
    if (instances >= 0 && instances < threads + connections) {
      throw new Error(
        selfCheckFailure(
          "performance_schema_max_thread_instances=" +
            instances +
            " cannot hold " +
            threads +
            " threads plus up to " +
            connections +
            " trial connections",
        ),
      );
    }
  }

  /** Runs `holderSql` in one session, `waiterSql` in another, and asserts `probeSql` counts a wait. */
  private async checkWait(
    admin: SqlSession,
    what: string,
    holderSql: readonly string[],
    waiterSql: string,
    probeSql: string,
  ): Promise<void> {
    const holder = await this.connect();
    const waiter = await this.connect();
    const waiterId = await connectionId(waiter);
    let blocked: Promise<unknown> | null = null;
    try {
      for (const sql of holderSql) await holder.query(sql);
      blocked = waiter.query(waiterSql);
      const deadline = Date.now() + SELF_CHECK_WAIT_MS;
      let seen = false;
      while (Date.now() <= deadline) {
        const probe = await admin.query(probeSql);
        if (Number(probe.rows[0]?.[0] ?? 0) > 0) {
          seen = true;
          break;
        }
        await delay(5);
      }
      if (!seen) throw new Error(selfCheckFailure(what + " was not visible in performance_schema"));
    } finally {
      await holder.query("COMMIT").catch(() => {});
      if (blocked !== null) {
        const settled = await Promise.race([
          blocked.then(
            () => true,
            () => true,
          ),
          delay(3_000).then(() => false),
        ]);
        if (!settled) {
          await admin.query("KILL " + waiterId).catch(() => {});
          await blocked.catch(() => {});
        }
      }
      await holder.close();
      await waiter.close();
    }
  }

  /** Creates the template database and runs the setup callback in it, then captures its shape. */
  private async prepareTemplate(socketPath: string): Promise<TemplateSnapshot> {
    const database = this.templateDatabase;
    const admin = await this.connect();
    try {
      await admin.query("DROP DATABASE IF EXISTS " + ident(database));
      await admin.query("CREATE DATABASE " + ident(database));
    } finally {
      await admin.close();
    }

    if (this.options.setup !== undefined) {
      // setup logs in as the app's account, so it must exist before setup runs.
      if (this.user !== ADMIN_USER) await this.ensureUser(this.user);
      await this.options.setup({ socketPath, user: this.user, database });
    }

    const session = await this.connect();
    try {
      const snapshot = await captureTemplate(session, database);
      await session.query("TRUNCATE TABLE performance_schema.table_io_waits_summary_by_table");
      return snapshot;
    } finally {
      await session.close();
    }
  }

  /**
   * Ends the upstream sessions a finished trial opened, and returns only once the server no longer
   * lists them: the next trial must not see a leftover transaction, lock or lock wait. Closing
   * their sockets is not enough (a thread in a lock wait can outlive its socket), so each is
   * killed by its connection id and then `performance_schema.threads`, the row locks it waits on
   * and the metadata locks it waits on are polled until none of them names it.
   */
  async retireSessions(sessions: readonly number[]): Promise<void> {
    if (sessions.length === 0) return;
    const ids = sessions.join(", ");
    const admin = await this.connect();
    try {
      for (const id of sessions) {
        try {
          await admin.query("KILL " + id);
        } catch (error) {
          if (!isNoSuchThread(error)) throw error;
        }
      }
      const deadline = Date.now() + RETIRE_TIMEOUT_MS;
      for (;;) {
        const counts = await admin.query(
          "SELECT (SELECT COUNT(*) FROM performance_schema.threads WHERE PROCESSLIST_ID IN (" +
            ids +
            ")), (SELECT COUNT(*) FROM performance_schema.data_locks l JOIN performance_schema.threads t " +
            "ON t.THREAD_ID = l.THREAD_ID WHERE l.LOCK_STATUS = 'WAITING' AND t.PROCESSLIST_ID IN (" +
            ids +
            ")), (SELECT COUNT(*) FROM performance_schema.metadata_locks m JOIN performance_schema.threads t " +
            "ON t.THREAD_ID = m.OWNER_THREAD_ID WHERE m.LOCK_STATUS = 'PENDING' AND t.PROCESSLIST_ID IN (" +
            ids +
            "))",
        );
        const row = counts.rows[0] ?? [];
        const threads = Number(row[0] ?? 0);
        const rowWaits = Number(row[1] ?? 0);
        const metadataWaits = Number(row[2] ?? 0);
        if (threads === 0 && rowWaits === 0 && metadataWaits === 0) return;
        if (Date.now() > deadline) {
          throw new Error(
            "MySQL server: sessions " +
              ids +
              " did not end within " +
              RETIRE_TIMEOUT_MS / 1000 +
              " s (threads " +
              threads +
              ", row waits " +
              rowWaits +
              ", metadata waits " +
              metadataWaits +
              ")",
          );
        }
        await delay(2);
      }
    } finally {
      await admin.close();
    }
  }

  /** Closes every connection to `database` but the caller's, so locks and open transactions don't block the reset. */
  private async quiesce(session: SqlSession, database: string): Promise<void> {
    const self = await connectionId(session);
    const others = async (): Promise<number[]> => {
      const rows = await session.query(
        "SELECT ID FROM information_schema.PROCESSLIST WHERE DB = " +
          quoteString(database) +
          " AND ID <> " +
          self,
      );
      return rows.rows.map((row) => Number(row[0])).filter((id) => Number.isFinite(id));
    };
    for (const id of await others()) {
      try {
        await session.query("KILL " + id);
      } catch (error) {
        if (!isNoSuchThread(error)) throw error;
      }
    }
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if ((await others()).length === 0) return;
      await delay(10);
    }
  }

  private async shutdown(running: RunningServer): Promise<void> {
    try {
      await this.closeOtherSessions();
    } catch {
      // The server may already be gone; stopping it below is still the right move.
    }
    this.address = null;
    try {
      await endProcess(running.directory, running.pid);
    } finally {
      // The handlers stay installed until the server is really stopped: an exit or signal while
      // `endProcess` runs must still be able to clean up.
      this.run = null;
      this.removeHandlers();
    }
  }

  /** Kills every session but the one that makes the call, so a stopping server has nothing open. */
  private async closeOtherSessions(): Promise<void> {
    const session = await this.connect();
    try {
      const self = await connectionId(session);
      const rows = await session.query("SELECT ID FROM information_schema.PROCESSLIST WHERE ID <> " + self);
      for (const row of rows.rows) {
        const id = Number(row[0]);
        if (Number.isFinite(id)) await session.query("KILL " + id).catch(() => {});
      }
    } finally {
      await session.close();
    }
  }

  private installHandlers(): void {
    const exit = (): void => {
      // `process.exit()` runs no `async` work, so this must be synchronous: kill the exact pid
      // and remove the datadir before the process is gone. The pid is null while launch has not
      // started mysqld yet (or while the template is saved): the directory is still ours.
      const run = this.run;
      if (run === null) return;
      if (run.pid !== null) {
        try {
          process.kill(run.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      try {
        rmSync(run.directory, { recursive: true, force: true });
      } catch {
        // Nothing more can be done on the way out.
      }
    };
    const signal = (signal: NodeJS.Signals): void => {
      void (async () => {
        try {
          await this.stop();
        } finally {
          process.kill(process.pid, signal);
        }
      })();
    };
    (exit as unknown as Record<symbol, true>)[Symbol.for("@tear/host/listener")] = true;
    (signal as unknown as Record<symbol, true>)[Symbol.for("@tear/host/listener")] = true;
    process.once("exit", exit);
    process.once("SIGINT", signal);
    process.once("SIGTERM", signal);
    this.handlers = { exit, signal };
  }

  private removeHandlers(): void {
    const handlers = this.handlers;
    if (handlers === null) return;
    process.off("exit", handlers.exit);
    process.off("SIGINT", handlers.signal);
    process.off("SIGTERM", handlers.signal);
    this.handlers = null;
  }
}

/** Resolves `TEAR_MYSQLD`, then `mysqld` on `PATH`, and refuses anything older than 8.4.3. */
export function resolveMysqld(explicit?: string): ResolvedMysqld {
  const configured = explicit ?? process.env["TEAR_MYSQLD"] ?? "";
  let binary: string | null;
  if (configured.length > 0) {
    binary = path.resolve(configured);
    if (!isExecutable(binary)) {
      throw new Error(
        "TEAR_MYSQLD points at " +
          configured +
          ", which is not an executable file. Point it at a MySQL 8.4.3 or newer mysqld.",
      );
    }
  } else {
    binary = Bun.which("mysqld");
    if (binary === null) {
      throw new Error(
        "no mysqld found: set TEAR_MYSQLD to a MySQL 8.4.3 or newer mysqld, or put one on PATH. " +
          "Oracle publishes one as the Linux - Generic (glibc 2.28) minimal 8.4 tarball " +
          "(set TEAR_MYSQLD=<dir>/bin/mysqld and LD_LIBRARY_PATH=<dir>/lib); " +
          "or copy /usr/sbin/mysqld and share/ from the mysql:8.4 image.",
      );
    }
  }

  // A symlinked binary (Homebrew's /opt/homebrew/bin/mysqld, say) resolves to its real location
  // before the basedir is derived from it.
  binary = realpathSync(binary);
  const versionOutput = mysqldVersion(binary);
  const version = assertMysqldVersion(versionOutput, binary);
  const basedir = path.dirname(path.dirname(binary));
  const lcMessagesDir = findLcMessagesDir(basedir);
  if (lcMessagesDir === null) {
    throw new Error(
      "MySQL server: no error-message directory found next to " +
        binary +
        " (looked in " +
        path.join(basedir, "share", "mysql-8.4") +
        ", " +
        path.join(basedir, "share", "mysql") +
        " and " +
        path.join(basedir, "share") +
        ")",
    );
  }
  return { binary, version, basedir, lcMessagesDir };
}

/** Reads the version out of `mysqld --version` output and refuses anything before 8.4.3. */
export function assertMysqldVersion(output: string, binary: string): string {
  if (/mariadb/i.test(output)) {
    throw new Error(binary + " is MariaDB; tear's MySQL host needs MySQL 8.4.3 or newer");
  }
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(output);
  if (match === null) throw new Error("could not read a version from " + binary + " --version: " + output.trim());
  const version = match[1] + "." + match[2] + "." + match[3];
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  const minimum = [8, 4, 3];
  const supported =
    parts[0]! > minimum[0]! ||
    (parts[0] === minimum[0] && (parts[1]! > minimum[1]! || (parts[1] === minimum[1] && parts[2]! >= minimum[2]!)));
  if (!supported) {
    throw new Error(
      binary +
        " is version " +
        version +
        "; tear needs mysqld 8.4.3 or newer (before 8.4.3 performance_schema.data_lock_waits takes a global mutex and is O(N^3), so the lock probe would stall the server). " +
        "Get an 8.4 server: Oracle's Linux - Generic (glibc 2.28) minimal tarball, or /usr/sbin/mysqld from the mysql:8.4 image.",
    );
  }
  return version;
}

function mysqldVersion(binary: string): string {
  const result = Bun.spawnSync({ cmd: [binary, "--version"], env: childEnv() });
  const output = result.stdout.toString() + result.stderr.toString();
  if (result.exitCode !== 0) {
    throw new Error(
      "MySQL server: " +
        binary +
        " --version failed (exit " +
        result.exitCode +
        ")" +
        (output.trim().length > 0 ? ": " + output.trim() : ""),
    );
  }
  return output;
}

function findLcMessagesDir(basedir: string): string | null {
  for (const share of ["share/mysql-8.4", "share/mysql", "share"]) {
    const candidate = path.join(basedir, share);
    if (existsSync(path.join(candidate, "english", "errmsg.sys"))) return candidate;
  }
  return null;
}

/** The cache entry for a key: mysqld version + the caller's key, hashed to one directory name. */
function templateCache(resolved: ResolvedMysqld, base: string, key: string): TemplateCache {
  const digest = createHash("sha256").update(resolved.version + "\0" + key).digest("hex").slice(0, 24);
  const directory = path.join(base, "templates", "v" + resolved.version.replaceAll(".", "-") + "-" + digest);
  return { mysqld: resolved.version, directory, lock: directory + ".lock" };
}

/** Reads a finished cache entry; a missing marker or an unreadable snapshot is a miss. */
function readTemplateCache(cache: TemplateCache): CachedTemplate | null {
  try {
    if (!existsSync(path.join(cache.directory, "ready"))) return null;
    const file = JSON.parse(readFileSync(path.join(cache.directory, "snapshot.json"), "utf8")) as {
      readonly version?: unknown;
      readonly mysqld?: unknown;
      readonly snapshot?: unknown;
    };
    if (file.version !== 1 || file.mysqld !== cache.mysqld) return null;
    const dataDirectory = path.join(cache.directory, "data");
    if (!existsSync(path.join(dataDirectory, "mysql"))) return null;
    return { dataDirectory, snapshot: deserializeSnapshot(file.snapshot) };
  } catch {
    return null;
  }
}

/** Saves a stopped server's datadir and the snapshot captured from it, atomically under the lock. */
async function saveTemplateCache(cache: TemplateCache, datadir: string, snapshot: TemplateSnapshot): Promise<void> {
  // Under the lock, a staging directory for this key can only be a previous crash's.
  const name = path.basename(cache.directory) + ".tmp-";
  for (const entry of readdirSync(path.dirname(cache.directory))) {
    if (entry.startsWith(name)) rmSync(path.join(path.dirname(cache.directory), entry), { recursive: true, force: true });
  }
  const staging = cache.directory + ".tmp-" + process.pid.toString(36) + "-" + randomTag();
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { mode: 0o700 });
  try {
    const copy = await runCommand(["cp", "-a", datadir, path.join(staging, "data")], childEnv());
    if (copy.code !== 0) {
      throw new Error("MySQL server: copying the template datadir failed: " + copy.output.slice(-2000));
    }
    writeFileSync(
      path.join(staging, "snapshot.json"),
      JSON.stringify({ version: 1, mysqld: cache.mysqld, snapshot: serializeSnapshot(snapshot) }),
    );
    writeFileSync(path.join(staging, "ready"), "");
    rmSync(cache.directory, { recursive: true, force: true });
    renameSync(staging, cache.directory);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

type SnapshotJson = {
  readonly database: string;
  readonly tables: readonly string[];
  readonly views: readonly string[];
  readonly types: ReadonlyArray<readonly [string, string]>;
  readonly triggers: readonly string[];
  readonly createTable: ReadonlyArray<readonly [string, string]>;
  readonly createView: ReadonlyArray<readonly [string, string]>;
  readonly createTrigger: ReadonlyArray<readonly [string, string]>;
  readonly columns: ReadonlyArray<readonly [string, readonly string[]]>;
  readonly autoIncrement: ReadonlyArray<readonly [string, number]>;
  readonly cascade: ReadonlyArray<readonly [string, readonly string[]]>;
};

function serializeSnapshot(snapshot: TemplateSnapshot): SnapshotJson {
  return {
    database: snapshot.database,
    tables: snapshot.tables,
    views: snapshot.views,
    types: [...snapshot.types],
    triggers: snapshot.triggers,
    createTable: [...snapshot.createTable],
    createView: [...snapshot.createView],
    createTrigger: [...snapshot.createTrigger],
    columns: [...snapshot.columns],
    autoIncrement: [...snapshot.autoIncrement],
    cascade: [...snapshot.cascade],
  };
}

function deserializeSnapshot(value: unknown): TemplateSnapshot {
  const raw = value as SnapshotJson;
  if (raw === null || typeof raw !== "object" || typeof raw.database !== "string") {
    throw new Error("MySQL server: the template cache snapshot is malformed");
  }
  return {
    database: raw.database,
    tables: raw.tables,
    views: raw.views,
    types: new Map(raw.types),
    triggers: raw.triggers,
    createTable: new Map(raw.createTable),
    createView: new Map(raw.createView),
    createTrigger: new Map(raw.createTrigger),
    columns: new Map(raw.columns),
    autoIncrement: new Map(raw.autoIncrement),
    cascade: new Map(raw.cascade),
  };
}

/** The file inside a lock directory that names the process holding it. */
const LOCK_PID = "pid";

/**
 * Takes an exclusive cache lock, recording the holder's pid inside it. The lock is staged empty
 * with a pid and renamed into place, so a waiter never sees a lock without its holder. A lock
 * whose holder is dead is stale at once (a killed builder must not wedge retries); one older than
 * the timeout is stale too (a reused pid). The wait stays below the first-open deadline.
 */
export async function acquireCacheLock(lock: string): Promise<() => void> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    if (takeCacheLock(lock)) return () => rmSync(lock, { recursive: true, force: true });
    const stalePid = staleLockHolder(lock);
    if (stalePid !== null) {
      // Rename the stale lock away before removing it: a lock another waiter took in the meantime
      // is never the one deleted.
      breakCacheLock(lock, stalePid);
      continue;
    }
    if (Date.now() > deadline) {
      const holder = readPidFile(path.join(lock, LOCK_PID));
      throw new Error(
        "MySQL server: timed out after " +
          LOCK_TIMEOUT_MS / 1000 +
          " s waiting for the cache lock at " +
          lock +
          (holder === null ? "" : " (held by pid " + holder + ")"),
      );
    }
    await delay(50);
  }
}

/** Takes the lock if it is free: a staged directory with its pid, renamed into an empty target. */
function takeCacheLock(lock: string): boolean {
  const staging = lock + ".take-" + process.pid.toString(36) + "-" + randomTag();
  try {
    mkdirSync(staging, { mode: 0o700 });
    writeFileSync(path.join(staging, LOCK_PID), String(process.pid));
    // rename replaces only an empty directory, so a lock another process took (it always has a
    // pid file) is never replaced; an empty leftover from an older tear is.
    renameSync(staging, lock);
    return true;
  } catch {
    rmSync(staging, { recursive: true, force: true });
    return false;
  }
}

/** The pid of a stale lock's holder, or null while the lock is absent or still live. */
function staleLockHolder(lock: string): number | null {
  let age: number;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return null; // The holder released it; the next take decides.
  }
  const holder = readPidFile(path.join(lock, LOCK_PID));
  if (holder !== null && !isAlive(holder)) return holder;
  if (age > LOCK_TIMEOUT_MS) return holder ?? -1;
  return null;
}

/**
 * Breaks a stale lock by renaming it away first, then removing it. If the renamed lock turns out to
 * belong to a process that took it after the staleness check, it is put back untouched.
 */
function breakCacheLock(lock: string, stalePid: number): void {
  const moved = lock + ".stale-" + randomTag();
  try {
    renameSync(lock, moved);
  } catch {
    return; // Another waiter broke it already, or it vanished.
  }
  const holder = readPidFile(path.join(moved, LOCK_PID));
  if (stalePid !== -1 && holder !== null && holder !== stalePid) {
    try {
      renameSync(moved, lock);
    } catch {
      // A newer lock exists where it belongs; that one is not ours to remove.
      rmSync(moved, { recursive: true, force: true });
    }
    return;
  }
  rmSync(moved, { recursive: true, force: true });
}

/**
 * Keeps the most recent `keep` finished template entries under `templatesDir`, by mtime. An entry
 * another builder currently holds the lock for is left alone. Returns the names removed.
 */
export function pruneTemplateCache(templatesDir: string, keep = TEMPLATE_CACHE_ENTRIES): string[] {
  let entries: string[];
  try {
    entries = readdirSync(templatesDir);
  } catch {
    return [];
  }
  const finished: Array<{ name: string; directory: string; mtime: number }> = [];
  for (const name of entries) {
    if (!TEMPLATE_ENTRY.test(name)) continue;
    const directory = path.join(templatesDir, name);
    if (!existsSync(path.join(directory, "ready"))) continue;
    try {
      finished.push({ name, directory, mtime: statSync(directory).mtimeMs });
    } catch {
      // It vanished under us; nothing to prune.
    }
  }
  finished.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  const removed: string[] = [];
  for (const entry of finished.slice(keep)) {
    const lock = entry.directory + ".lock";
    if (existsSync(lock) && staleLockHolder(lock) === null) continue;
    rmSync(entry.directory, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

function spawnMysqld(
  resolved: ResolvedMysqld,
  datadir: string,
  directory: string,
  extra: readonly string[],
): Bun.Subprocess<"ignore", "ignore", "ignore"> {
  return Bun.spawn({
    cmd: [resolved.binary, ...serverArgs(resolved, datadir, directory, extra)],
    env: childEnv(),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
}

/** The datadir template, initialized once per mysqld version under an exclusive lock. */
async function ensurePristine(resolved: ResolvedMysqld, base: string): Promise<string> {
  const pristine = path.join(base, "pristine-" + resolved.version);
  const ready = (): boolean => existsSync(path.join(pristine, "mysql"));
  if (ready()) return pristine;

  const release = await acquireCacheLock(pristine + ".lock");
  try {
    if (ready()) return pristine;
    const staging = pristine + ".tmp-" + process.pid.toString(36) + "-" + randomTag();
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    const result = await runCommand(
      [
        resolved.binary,
        "--no-defaults",
        "--initialize-insecure",
        "--basedir=" + resolved.basedir,
        "--datadir=" + staging,
        "--lc-messages-dir=" + resolved.lcMessagesDir,
        ...(isRoot() ? ["--user=" + os.userInfo().username] : []),
      ],
      childEnv(),
    );
    if (result.code !== 0) {
      rmSync(staging, { recursive: true, force: true });
      throw new Error("MySQL server: mysqld --initialize-insecure failed:\n" + result.output.slice(-4000));
    }
    try {
      renameSync(staging, pristine);
    } catch {
      // Another process won the race after a stale lock; its datadir is as good as ours.
      rmSync(staging, { recursive: true, force: true });
      if (!ready()) throw new Error("MySQL server: initializing the pristine datadir failed at " + pristine);
    }
    return pristine;
  } finally {
    release();
  }
}

function serverArgs(
  resolved: ResolvedMysqld,
  datadir: string,
  directory: string,
  extra: readonly string[],
): string[] {
  const args = [
    "--no-defaults",
    "--basedir=" + resolved.basedir,
    "--datadir=" + datadir,
    "--socket=" + path.join(directory, "s"),
    "--skip-networking",
    "--pid-file=" + path.join(directory, "pid"),
    "--log-error=" + path.join(directory, "err.log"),
    "--lc-messages-dir=" + resolved.lcMessagesDir,
    // NULL, not "": an empty value disables the restriction and lets LOAD_FILE and INTO OUTFILE
    // touch any file the server user can; NULL refuses file import and export outright.
    "--secure-file-priv=NULL",
    "--mysqlx=OFF",
    "--skip-log-bin",
    "--innodb_flush_log_at_trx_commit=0",
    "--innodb_doublewrite=OFF",
    "--innodb_flush_method=nosync",
    "--innodb_use_native_aio=OFF",
    "--innodb_buffer_pool_size=32M",
    "--innodb_log_buffer_size=8M",
    // 32M is tight: under a chatty app the redo writer stalls every statement behind a log file
    // switch ("Redo log writer is waiting for a new redo log file"), and a SELECT can sit for tens of
    // seconds. 128M costs ~96 MiB more tmpfs per server and removes the stall.
    "--innodb_redo_log_capacity=128M",
    "--innodb_stats_auto_recalc=OFF",
    "--innodb_adaptive_hash_index=OFF",
    "--event_scheduler=OFF",
    "--sysdate-is-now",
    "--skip-name-resolve",
    "--innodb_lock_wait_timeout=1073741824",
    "--lock_wait_timeout=31536000",
    "--max_connections=48",
    "--table_open_cache=256",
    "--performance_schema=ON",
    "--performance_schema_max_digest_length=1024",
    "--performance_schema_max_sql_text_length=1024",
    "--performance_schema_digests_size=0",
    "--performance_schema_accounts_size=0",
    "--performance_schema_hosts_size=0",
    "--performance_schema_users_size=0",
    "--performance_schema_session_connect_attrs_size=0",
    "--performance_schema_events_statements_history_size=1",
    "--performance_schema_events_transactions_history_size=1",
    "--performance_schema_events_waits_history_size=1",
    "--performance_schema_events_stages_history_size=1",
    "--performance_schema_events_statements_history_long_size=0",
    "--performance_schema_events_transactions_history_long_size=0",
    "--performance_schema_events_waits_history_long_size=0",
    "--performance_schema_events_stages_history_long_size=0",
    "--performance-schema-consumer-events-stages-current=OFF",
    "--performance-schema-consumer-events-stages-history=OFF",
    "--performance-schema-consumer-events-stages-history-long=OFF",
    "--performance-schema-consumer-events-statements-current=OFF",
    "--performance-schema-consumer-events-statements-history=OFF",
    "--performance-schema-consumer-events-statements-history-long=OFF",
    "--performance-schema-consumer-events-transactions-current=OFF",
    "--performance-schema-consumer-events-transactions-history=OFF",
    "--performance-schema-consumer-events-transactions-history-long=OFF",
    "--performance-schema-consumer-events-waits-current=OFF",
    "--performance-schema-consumer-events-waits-history=OFF",
    "--performance-schema-consumer-events-waits-history-long=OFF",
    "--performance-schema-consumer-statements-digest=OFF",
    "--performance-schema-consumer-thread-instrumentation=OFF",
    // Correctness, not a memory knob: below the server's real thread count P_S silently drops MDL waits.
    "--performance_schema_max_thread_instances=96",
  ];
  if (isRoot()) args.push("--user=" + os.userInfo().username);
  args.push(...extra);
  return args;
}

async function captureTemplate(session: SqlSession, database: string): Promise<TemplateSnapshot> {
  const types = new Map<string, string>();
  const listed = await session.query("SHOW FULL TABLES FROM " + ident(database));
  for (const row of listed.rows) {
    if (row[0] === null || row[1] === null) continue;
    types.set(row[0], row[1]);
  }
  const tables = [...types.entries()]
    .filter(([, type]) => type === "BASE TABLE")
    .map(([name]) => name)
    .sort();
  const views = [...types.entries()]
    .filter(([, type]) => type === "VIEW")
    .map(([name]) => name)
    .sort();
  const triggers = await triggerNames(session, database);

  const createTable = new Map<string, string>();
  const columns = new Map<string, readonly string[]>();
  const autoIncrementOption = new Map<string, number>();
  for (const table of tables) {
    const shown = await session.query("SHOW CREATE TABLE " + ident(database) + "." + ident(table));
    const statement = createStatement(shown, "table", table);
    createTable.set(table, stripAutoIncrement(statement));
    const option = /\sAUTO_INCREMENT=(\d+)/i.exec(statement);
    if (option !== null) autoIncrementOption.set(table, Number(option[1]));
    const listedColumns = await session.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = " +
        quoteString(database) +
        " AND TABLE_NAME = " +
        quoteString(table) +
        " AND GENERATION_EXPRESSION = '' ORDER BY ORDINAL_POSITION",
    );
    const names = listedColumns.rows.map((row) => row[0]).filter((name): name is string => name !== null);
    columns.set(table, names);
  }

  const createView = new Map<string, string>();
  for (const view of views) {
    const shown = await session.query("SHOW CREATE VIEW " + ident(database) + "." + ident(view));
    createView.set(view, createStatement(shown, "view", view));
  }

  const createTrigger = new Map<string, string>();
  for (const trigger of triggers) {
    const shown = await session.query("SHOW CREATE TRIGGER " + ident(database) + "." + ident(trigger));
    createTrigger.set(trigger, createStatement(shown, "trigger", trigger));
  }

  const cascade = new Map<string, string[]>();
  const constraints = await session.query(
    "SELECT TABLE_NAME, REFERENCED_TABLE_NAME, DELETE_RULE, UPDATE_RULE FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = " +
      quoteString(database),
  );
  for (const row of constraints.rows) {
    const child = row[0];
    const parent = row[1];
    if (child === null || parent === null) continue;
    if (!mutatesChild(row[2] ?? null) && !mutatesChild(row[3] ?? null)) continue;
    const children = cascade.get(parent) ?? [];
    children.push(child);
    cascade.set(parent, children);
  }

  const autoIncrement = await captureAutoIncrement(session, database, autoIncrementOption);
  return { database, tables, views, types, triggers, createTable, createView, createTrigger, columns, autoIncrement, cascade };
}

/**
 * The template's next auto-increment value per table, read from the table's own AUTO_INCREMENT
 * option (SHOW CREATE TABLE) and only for a counter that is not max + 1. A probe INSERT would tell
 * the same, but it fires the template's AFTER INSERT triggers, and a trigger writing to a
 * non-transactional table survives the rollback.
 */
async function captureAutoIncrement(
  session: SqlSession,
  database: string,
  option: ReadonlyMap<string, number>,
): Promise<Map<string, number>> {
  const overrides = new Map<string, number>();
  const found = await session.query(
    "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = " +
      quoteString(database) +
      " AND EXTRA LIKE '%auto_increment%'",
  );
  for (const row of found.rows) {
    const table = row[0];
    const column = row[1];
    if (table === null || column === null) continue;
    const next = option.get(table);
    if (next === undefined) continue;
    const maxRow = await session.query(
      "SELECT COALESCE(MAX(" + ident(column) + "), 0) FROM " + ident(database) + "." + ident(table),
    );
    if (next !== Number(maxRow.rows[0]?.[0] ?? 0) + 1) overrides.set(table, next);
  }
  return overrides;
}

/** Recreates the template's schema and rows in a freshly created database. */
async function rebuildDatabase(session: SqlSession, snapshot: TemplateSnapshot, database: string): Promise<void> {
  await session.query("SET SESSION foreign_key_checks = 0");
  for (const table of snapshot.tables) {
    await session.query(snapshot.createTable.get(table)!);
  }
  let pending = [...snapshot.views];
  while (pending.length > 0) {
    const failed: Array<{ readonly view: string; readonly error: unknown }> = [];
    for (const view of pending) {
      try {
        await session.query(retarget(snapshot.createView.get(view)!, snapshot.database, database));
      } catch (error) {
        failed.push({ view, error });
      }
    }
    if (failed.length === pending.length) {
      throw new Error("MySQL reset: could not recreate view " + failed[0]!.view + ": " + messageOf(failed[0]!.error));
    }
    pending = failed.map((entry) => entry.view);
  }
  // Copy rows before creating triggers: an INSERT trigger must not fire for template rows.
  for (const table of snapshot.tables) {
    await copyRows(session, snapshot, database, table);
  }
  for (const trigger of snapshot.triggers) {
    await session.query(retarget(snapshot.createTrigger.get(trigger)!, snapshot.database, database));
  }
  await session.query("SET SESSION foreign_key_checks = 1");
  for (const table of snapshot.tables) {
    const next = snapshot.autoIncrement.get(table);
    if (next !== undefined) await session.query("ALTER TABLE " + ident(table) + " AUTO_INCREMENT = " + next);
  }
}

/**
 * Truncates the tables the trial wrote to, plus everything an `ON DELETE`/`ON UPDATE` cascade could
 * have changed without a write of its own, and copies their template rows back.
 */
async function resetDirtyTables(session: SqlSession, snapshot: TemplateSnapshot, database: string): Promise<void> {
  const dirtyRows = await session.query(
    "SELECT OBJECT_NAME FROM performance_schema.table_io_waits_summary_by_table WHERE OBJECT_SCHEMA = " +
      quoteString(database) +
      " AND COUNT_WRITE > 0",
  );
  const dirty = new Set<string>();
  for (const row of dirtyRows.rows) {
    const table = row[0];
    if (table !== null && snapshot.types.get(table) === "BASE TABLE") dirty.add(table);
  }
  const affected = cascadeClosure(dirty, snapshot.cascade);
  if (affected.size === 0) return;

  const tables = [...affected].sort();
  // Re-seeding must not fire INSERT triggers (they would write extra rows); the snapshot recreates them.
  for (const trigger of snapshot.triggers) await session.query("DROP TRIGGER IF EXISTS " + ident(trigger));
  await session.query("SET SESSION foreign_key_checks = 0");
  try {
    for (const table of tables) await session.query("TRUNCATE TABLE " + ident(table));
    for (const table of tables) await copyRows(session, snapshot, database, table);
  } finally {
    await session.query("SET SESSION foreign_key_checks = 1").catch(() => {});
  }
  for (const trigger of snapshot.triggers) {
    await session.query(retarget(snapshot.createTrigger.get(trigger)!, snapshot.database, database));
  }
  for (const table of tables) {
    const next = snapshot.autoIncrement.get(table);
    if (next !== undefined) await session.query("ALTER TABLE " + ident(table) + " AUTO_INCREMENT = " + next);
  }
}

/** Whether a referential action changes child rows inside InnoDB without counting a write on them. */
function mutatesChild(rule: string | null): boolean {
  return rule === "CASCADE" || rule === "SET NULL" || rule === "SET DEFAULT";
}

/** Every table reachable from `dirty` along those edges (their writes are not counted by P_S). */
function cascadeClosure(dirty: ReadonlySet<string>, cascade: ReadonlyMap<string, readonly string[]>): Set<string> {
  const affected = new Set(dirty);
  const queue = [...dirty];
  while (queue.length > 0) {
    const table = queue.pop()!;
    for (const child of cascade.get(table) ?? []) {
      if (affected.has(child)) continue;
      affected.add(child);
      queue.push(child);
    }
  }
  return affected;
}

async function copyRows(
  session: SqlSession,
  snapshot: TemplateSnapshot,
  database: string,
  table: string,
): Promise<void> {
  const columns = snapshot.columns.get(table);
  if (columns === undefined || columns.length === 0) return;
  const list = columns.map(ident).join(", ");
  await session.query(
    "INSERT INTO " +
      ident(database) +
      "." +
      ident(table) +
      " (" +
      list +
      ") SELECT " +
      list +
      " FROM " +
      ident(snapshot.database) +
      "." +
      ident(table),
  );
}

async function triggerNames(session: SqlSession, database: string): Promise<string[]> {
  const rows = await session.query(
    "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = " + quoteString(database),
  );
  return rows.rows
    .map((row) => row[0])
    .filter((name): name is string => name !== null)
    .sort();
}

async function tableSet(session: SqlSession, database: string): Promise<Map<string, string> | null> {
  try {
    const rows = await session.query("SHOW FULL TABLES FROM " + ident(database));
    const types = new Map<string, string>();
    for (const row of rows.rows) {
      if (row[0] === null || row[1] === null) continue;
      types.set(row[0], row[1]);
    }
    return types;
  } catch (error) {
    if (isUnknownDatabase(error)) return null;
    throw error;
  }
}

function sameTableSet(current: ReadonlyMap<string, string>, template: ReadonlyMap<string, string>): boolean {
  if (current.size !== template.size) return false;
  for (const [name, type] of template) {
    if (current.get(name) !== type) return false;
  }
  return true;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return false;
  return true;
}

/** The `CREATE` statement out of a `SHOW CREATE ...` row, whose column order differs by object. */
function createStatement(
  rows: { readonly rows: ReadonlyArray<ReadonlyArray<string | null>> },
  kind: string,
  name: string,
): string {
  for (const row of rows.rows) {
    for (const cell of row) if (cell !== null && /^CREATE\s/i.test(cell)) return cell;
  }
  throw new Error("MySQL reset: SHOW CREATE " + kind + " " + name + " returned no statement");
}

/** SHOW CREATE VIEW qualifies names with the template database; the copy must name its own. */
function retarget(statement: string, from: string, to: string): string {
  return statement.replaceAll(ident(from) + ".", ident(to) + ".");
}

/** The template's counter is restored explicitly; a copy's table option must not carry a stale value. */
function stripAutoIncrement(statement: string): string {
  return statement.replace(/\sAUTO_INCREMENT=\d+/gi, "");
}

async function connectionId(session: SqlSession): Promise<number> {
  const rows = await session.query("SELECT CONNECTION_ID()");
  return Number(rows.rows[0]?.[0] ?? 0);
}

async function endProcess(directory: string, pid: number): Promise<void> {
  await stopChild(pid);
  rmSync(directory, { recursive: true, force: true });
}

/** Stops one exact pid: SIGTERM, then SIGKILL. Keeps its directory (the template cache uses it). */
async function stopChild(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already gone.
  }
  if (!(await waitGone(pid, STOP_TIMEOUT_MS))) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    await waitGone(pid, 5_000);
  }
}

/**
 * Stops mysqld for the template cache and reports whether it exited cleanly: SIGTERM, a clean exit
 * code 0 and no SIGKILL. A server killed mid-write must never become the shared template.
 */
async function stopChildCleanly(child: Bun.Subprocess<"ignore", "ignore", "ignore">): Promise<boolean> {
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  const exited = await Promise.race([child.exited.then(() => true), delay(STOP_TIMEOUT_MS).then(() => false)]);
  if (!exited) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    await child.exited;
    return false;
  }
  return child.exitCode === 0;
}

async function waitGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await delay(20);
  }
  return !isAlive(pid);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes datadirs of host processes that died without stopping their server. A directory is only
 * removed once the server recorded in its pid file is confirmed gone or has been stopped here.
 */
async function sweepStaleRuns(base: string): Promise<void> {
  let entries: string[];
  try {
    entries = readdirSync(base);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith("run-")) continue;
    const directory = path.join(base, name);
    const hostPid = Number.parseInt(name.slice("run-".length).split("-")[0] ?? "", 36);
    if (Number.isFinite(hostPid) && hostPid !== process.pid && isAlive(hostPid)) continue;
    const serverPid = readPidFile(path.join(directory, "pid"));
    if (serverPid !== null && isAlive(serverPid)) {
      const command = commandLineOf(serverPid);
      if (command === null) continue; // Cannot tell whose process it is: leave the directory alone.
      if (command.includes(directory)) {
        try {
          process.kill(serverPid, "SIGTERM");
        } catch {
          // Race with its own exit.
        }
        if (!(await waitGone(serverPid, STOP_TIMEOUT_MS))) {
          try {
            process.kill(serverPid, "SIGKILL");
          } catch {
            // Race with its own exit.
          }
          if (!(await waitGone(serverPid, 5_000))) continue; // Still alive: never remove its datadir.
        }
      }
      // Otherwise the pid was reused: the server that wrote this pid file is already gone.
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

function readPidFile(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** A process's command line: `/proc` where it exists, otherwise `ps` (macOS). Null when unreadable. */
function commandLineOf(pid: number): string | null {
  try {
    return readFileSync("/proc/" + pid + "/cmdline", "utf8").replaceAll("\0", " ");
  } catch {
    // /proc is Linux-only.
  }
  const result = Bun.spawnSync({ cmd: ["ps", "-ww", "-p", String(pid), "-o", "command="] });
  if (result.exitCode !== 0) return null;
  const output = result.stdout.toString().trim();
  return output.length > 0 ? output : null;
}

/** The environment mysqld gets: no tear or preload variables, and LD_LIBRARY_PATH (the tarball needs it). */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key === "LD_LIBRARY_PATH") {
      env[key] = value;
      continue;
    }
    if (key.startsWith("LD_") || key.startsWith("DYLD_") || key.startsWith("TEAR_")) continue;
    env[key] = value;
  }
  return env;
}

async function runCommand(cmd: readonly string[], env: Record<string, string>): Promise<{ code: number; output: string }> {
  const child = Bun.spawn({ cmd: [...cmd], env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  return { code, output: stdout + stderr };
}

/**
 * Creates the tmpfs root 0700, or fixes an existing one's mode. Refuses a symlink, another user's
 * directory, or one that stays group/other-reachable: the socket inside leads to a passwordless
 * server under this process's uid.
 */
function ensurePrivateRoot(base: string): void {
  let stats;
  try {
    stats = lstatSync(base);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(base, { recursive: true, mode: 0o700 });
    stats = lstatSync(base);
  }
  if (stats.isSymbolicLink()) {
    throw new Error("MySQL server: " + base + " is a symbolic link; refusing to use a shared tmpfs root");
  }
  if (!stats.isDirectory()) {
    throw new Error("MySQL server: " + base + " exists but is not a directory");
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error(
      "MySQL server: " + base + " is owned by uid " + stats.uid + ", not this process's uid " + process.getuid(),
    );
  }
  if ((stats.mode & 0o077) !== 0) {
    // Our own root from an older tear (created 0755): tighten it rather than refuse, so an upgrade
    // doesn't strand every host on a directory the user has to find and delete.
    chmodSync(base, 0o700);
    if ((lstatSync(base).mode & 0o077) !== 0) {
      throw new Error("MySQL server: " + base + " is reachable by other users and could not be made private (0700)");
    }
  }
}

function tmpfsRoot(): string {
  return existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir();
}

function currentUid(): number | string {
  return typeof process.getuid === "function" ? process.getuid() : "user";
}

function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

function isExecutable(file: string): boolean {
  try {
    const stats = statSync(file);
    return stats.isFile() && (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function byteLength(value: string): number {
  return Buffer.byteLength(value);
}

function randomTag(): string {
  return Math.random().toString(36).slice(2, 8);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ident(name: string): string {
  return "`" + name.replaceAll("`", "``") + "`";
}

function quoteString(value: string): string {
  return "'" + value.replaceAll("\\", "\\\\").replaceAll("'", "''") + "'";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUnknownDatabase(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ER_BAD_DB_ERROR" || /unknown database/i.test(messageOf(error));
}

function isNoSuchThread(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ER_NO_SUCH_THREAD" || /unknown thread id/i.test(messageOf(error));
}

function logTail(file: string): string {
  try {
    const lines = readFileSync(file, "utf8").trim().split("\n");
    return lines.slice(-20).join("\n");
  } catch {
    return "(no error log at " + file + ")";
  }
}

function selfCheckFailure(detail: string): string {
  return (
    "MySQL self-check failed: " +
    detail +
    ". The lock probe needs performance_schema=ON, global_instrumentation=ON, and " +
    "performance_schema_max_thread_instances above the server's thread count (96 with max_connections=48); " +
    "too few thread instances silently drop metadata_locks and data_locks waits."
  );
}