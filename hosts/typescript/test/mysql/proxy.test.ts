import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import type { Connection, Pool, RowDataPacket } from "mysql2/promise";
import { DbGates } from "../../src/db/gates.ts";
import { COM, SERVER_STATUS } from "../../src/db/mysql/protocol.ts";
import { mysqlServer, type MysqlHost, type MysqlTrial, type MysqlTrialTarget } from "../../src/db/mysql/host.ts";
import { openWire, readResponse, statementExecute, statementFetch } from "./wire.ts";

/*
 * The wire-protocol proxy against a real, unmodified mysqld: an unmodified mysql2 client (and
 * drizzle on top of it) talks to `trial.url` while the gates order its statements. Every test
 * that exercises the scheduling half names the planted bug it catches.
 *
 * The whole file runs only when TEAR_MYSQLD points at a MySQL 8.4.3+ mysqld (set LD_LIBRARY_PATH
 * for the Oracle tarball); otherwise it is skipped.
 */

const MYSQLD = process.env["TEAR_MYSQLD"];
const describeMysql = MYSQLD === undefined || MYSQLD.length === 0 ? describe.skip : describe;

let host: MysqlHost;

/** The app's schema, built once by the host's setup callback and copied into every trial. */
async function migrate({ url }: MysqlTrialTarget): Promise<void> {
  const connection = await mysql.createConnection(url);
  try {
    await connection.query(
      "CREATE TABLE items (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64) NOT NULL, " +
        "data VARBINARY(64) NULL, big LONGBLOB NULL) ENGINE=InnoDB",
    );
    await connection.query("INSERT INTO items (name, data) VALUES ('seed', NULL), ('two', NULL)");
    await connection.query("CREATE TABLE accounts (id INT NOT NULL PRIMARY KEY, balance INT NOT NULL) ENGINE=InnoDB");
    await connection.query("INSERT INTO accounts (id, balance) VALUES (1, 100), (2, 100)");
  } finally {
    await connection.end();
  }
}

/** Connects to a trial's gated URL, with mysql2 options of the test's choosing. */
function connect(trial: MysqlTrial, options: Record<string, unknown> = {}): Promise<Connection> {
  const url = new URL(trial.url);
  return mysql.createConnection({
    host: url.hostname,
    port: Number(url.port),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    ...options,
  });
}

function poolOf(trial: MysqlTrial): Pool {
  return mysql.createPool(trial.url);
}

/** Settles the gates until idle, tolerating the io outcome while a test's own wait is on purpose. */
async function settle(gates: DbGates): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const result = await gates.settle();
    if (result.settled) {
      expect(result.reason).toBe("idle");
      return;
    }
    if (result.reason !== "io") throw new Error("the gates stopped: " + result.reason);
    if (Date.now() > deadline) throw new Error("the gates did not settle: " + JSON.stringify(result));
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Runs app work under one default-order step and settles it. */
async function drive(gates: DbGates, work: () => Promise<void>): Promise<void> {
  gates.begin(undefined);
  const promise = work();
  promise.catch(() => {});
  await settle(gates);
  await promise;
}

/** Waits until the server reports a row-lock wait (the statement is really blocked). */
async function waits(trial: MysqlTrial): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const result = await trial.query("SELECT COUNT(*) FROM performance_schema.data_lock_waits");
    if (Number(result.rows[0]?.[0] ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error("no lock wait became visible");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describeMysql("the MySQL proxy host", () => {
  beforeAll(async () => {
    host = mysqlServer({ setup: migrate });
    // Start the owned server once for the whole file (the first trial runs the setup callback).
    const trial = await host.trial();
    await trial.close();
  }, 180_000);

  afterAll(async () => {
    await host.close();
  }, 60_000);

  test("mysql2 query, execute and statement reuse relay unchanged", async () => {
    // Catches: done() at the first response packet (the relay would meet its own reply as an
    // orphan and drop the connection), and COM_STMT_EXECUTE treated as housekeeping (a prepared
    // execute would never be a db choice point, so no db.release names it).
    const trial = await host.trial();
    const connection = await connect(trial);
    try {
      await drive(trial.gates, async () => {
        const [rows] = await connection.query<RowDataPacket[]>("SELECT 1 + 1 AS x, ? AS p", ["seven"]);
        expect(rows[0]!.x).toBe(2);
        expect(rows[0]!.p).toBe("seven");
        for (let n = 0; n < 5; n++) {
          const [result] = await connection.execute("SELECT ? AS n", [n]);
          expect((result as RowDataPacket[])[0]!.n).toBe(n);
        }
      });
      const events = trial.gates.takeEvents();
      expect(events.some((event) => event.name === "db.release" && event.data.sql === "SELECT ? AS n")).toBe(true);
    } finally {
      await connection.end();
      await trial.close();
    }
  }, 30_000);

  test("both listeners require the generated password, and a wrong one gets 1045", async () => {
    // Catches: a listener that accepts any password (the endpoint previously let any local user in
    // as root). The password is generated per host process and carried in trial.url/adminUrl.
    const trial = await host.trial();
    const url = new URL(trial.url);
    expect(decodeURIComponent(url.password).length).toBeGreaterThanOrEqual(16);

    const admin = await mysql.createConnection(trial.adminUrl);
    try {
      const [rows] = await admin.query<RowDataPacket[]>("SELECT 1 AS one");
      expect(rows[0]!.one).toBe(1);
    } finally {
      await admin.end();
    }

    await expect(connect(trial, { password: "wrong password" })).rejects.toMatchObject({
      errno: 1045,
      code: "ER_ACCESS_DENIED_ERROR",
      sqlState: "28000",
    });
    await expect(connect(trial, { password: undefined })).rejects.toMatchObject({ errno: 1045 });
    const good = await connect(trial);
    expect(good.threadId).toBeGreaterThan(0);
    await good.end();
    await trial.close();
  }, 30_000);

  test("the mysql CLI on the box connects through the trial URL", async () => {
    // Catches: a greeting or auth reply that libmysqlclient-based clients reject (they read the
    // caching_sha2_password fast-auth success before the OK), which mysql2 alone would never show.
    const cli = Bun.which("mysql") ?? Bun.which("mariadb");
    if (cli === null) {
      console.warn("mysql CLI not installed; skipping the libmysqlclient login check");
      return;
    }
    const trial = await host.trial();
    const url = new URL(trial.url);
    try {
      trial.gates.begin(undefined);
      const child = Bun.spawn({
        cmd: [
          cli,
          "--protocol=TCP",
          "--host=127.0.0.1",
          "--port=" + url.port,
          "--user=" + decodeURIComponent(url.username),
          "--database=" + decodeURIComponent(url.pathname.slice(1)),
          "--skip-ssl",
          "--batch",
          "--skip-column-names",
          "--execute=SELECT 3 AS three",
        ],
        env: { ...process.env, MYSQL_PWD: decodeURIComponent(url.password) },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(await child.exited).toBe(0);
      expect(stderr).not.toMatch(/ERROR/);
      expect(stdout.trim()).toBe("3");
    } finally {
      await settle(trial.gates);
      await trial.close();
    }
  }, 30_000);

  test("a pool of three connections is named in accept order and stays usable", async () => {
    const trial = await host.trial();
    const pool = poolOf(trial);
    try {
      const connections = await Promise.all([pool.getConnection(), pool.getConnection(), pool.getConnection()]);
      const ids = new Set(connections.map((connection) => connection.threadId));
      expect(ids.size).toBe(3);
      await drive(trial.gates, async () => {
        const results = await Promise.all(connections.map((connection) => connection.query("SELECT 7 AS seven")));
        for (const [rows] of results) expect((rows as RowDataPacket[])[0]!.seven).toBe(7);
      });
      for (const connection of connections) connection.release();
      const labels = trial.gates.takeEvents().map((event) => event.data.conn);
      expect(new Set(labels)).toEqual(new Set(["c1", "c2", "c3"]));
    } finally {
      await pool.end();
      await trial.close();
    }
  }, 30_000);

  test("transactions commit and roll back, and a query after an error still works", async () => {
    const trial = await host.trial();
    const connection = await connect(trial);
    try {
      await drive(trial.gates, async () => {
        await connection.beginTransaction();
        await connection.query("INSERT INTO items (name) VALUES ('committed')");
        await connection.commit();
        await connection.beginTransaction();
        await connection.query("INSERT INTO items (name) VALUES ('rolled back')");
        await connection.rollback();
      });
      const rows = await trial.query("SELECT name FROM items ORDER BY id");
      expect(rows.rows.map((row) => row[0])).toEqual(["seed", "two", "committed"]);

      await drive(trial.gates, async () => {
        await expect(connection.query("SELECT * FROM no_such_table")).rejects.toMatchObject({ errno: 1146 });
        const [after] = await connection.query("SELECT 3 AS three");
        expect((after as RowDataPacket[])[0]!.three).toBe(3);
      });
    } finally {
      await connection.end();
      await trial.close();
    }
  }, 30_000);

  test("multi-statements return every result set, and a CALL returns both sets", async () => {
    const trial = await host.trial();
    // Procedures are not part of the table/view template the trial reset copies.
    await trial.query("CREATE PROCEDURE two_sets() BEGIN SELECT 1 AS a; SELECT 2 AS b; END");
    const connection = await connect(trial, { multipleStatements: true });
    try {
      await drive(trial.gates, async () => {
        const [results] = await connection.query("SELECT 1 AS a; SELECT 2 AS b; INSERT INTO items (name) VALUES ('multi')");
        const list = results as unknown[];
        expect(list).toHaveLength(3);
        expect((list[0] as RowDataPacket[])[0]!.a).toBe(1);
        expect((list[1] as RowDataPacket[])[0]!.b).toBe(2);
        expect((list[2] as { affectedRows: number }).affectedRows).toBe(1);

        const [called] = await connection.query("CALL two_sets()");
        const sets = called as unknown[];
        expect(sets).toHaveLength(3);
        expect((sets[0] as RowDataPacket[])[0]!.a).toBe(1);
        expect((sets[1] as RowDataPacket[])[0]!.b).toBe(2);
      });
    } finally {
      await connection.end();
      await trial.close();
    }
  }, 30_000);

  test("a read-only cursor's execute ends at its column EOF, and fetch returns the rows", async () => {
    // Catches: waiting for a second EOF after a cursor execute. The proxy would never release the
    // COM_STMT_FETCH behind it, so the client would receive the column block and then nothing.
    const trial = await host.trial();
    const url = new URL(trial.url);
    const { wire } = await openWire(
      { host: url.hostname, port: Number(url.port) },
      decodeURIComponent(url.username),
      decodeURIComponent(url.pathname.slice(1)),
      decodeURIComponent(url.password),
    );
    try {
      await drive(trial.gates, async () => {
        const prepareSql = "SELECT id, name FROM items ORDER BY id";
        const prepareCommand = Buffer.concat([Buffer.from([COM.STMT_PREPARE]), Buffer.from(prepareSql)]);
        wire.command(prepareCommand);
        const prepared = await readResponse(wire, prepareCommand);
        expect(prepared.summary.kind).toBe("prepared");
        if (prepared.summary.kind !== "prepared") throw new Error("expected a prepared statement");
        const statementId = prepared.summary.statementId;

        const execute = statementExecute(statementId, 0x01);
        wire.command(execute);
        const executed = await readResponse(wire, execute);
        expect(executed.summary).toMatchObject({ kind: "eof", columns: 2, rows: 0 });
        if (executed.summary.kind !== "eof") throw new Error("expected a result set");
        expect(executed.summary.status & SERVER_STATUS.CURSOR_EXISTS).toBe(SERVER_STATUS.CURSOR_EXISTS);

        const first = statementFetch(statementId, 2);
        wire.command(first);
        const fetched = await readResponse(wire, first);
        expect(fetched.summary).toMatchObject({ kind: "eof", rows: 2 });

        const last = statementFetch(statementId, 2);
        wire.command(last);
        const finished = await readResponse(wire, last);
        expect(finished.summary).toMatchObject({ kind: "eof", rows: 0 });
        if (finished.summary.kind !== "eof") throw new Error("expected a result set");
        expect(finished.summary.status & SERVER_STATUS.LAST_ROW_SENT).toBe(SERVER_STATUS.LAST_ROW_SENT);
      });
      // The execute and both fetches carry the prepared statement's SQL: the fetch looks the SQL up
      // from the statement map, so its releases are named `SELECT items` and not `command`.
      const releases = trial.gates
        .takeEvents()
        .filter((event) => event.name === "db.release" && event.data.label === "c1: SELECT items");
      expect(releases).toHaveLength(3);
    } finally {
      wire.destroy();
      await trial.close();
    }
  }, 30_000);

  test("a successful reset forgets the connection's prepared statements", async () => {
    // Catches: leaving the statement map intact across COM_RESET_CONNECTION. The server closed
    // every handler, so executing the old id errors; its label must be `command`, not the SQL the
    // proxy remembered from before the reset.
    const trial = await host.trial();
    const url = new URL(trial.url);
    const { wire } = await openWire(
      { host: url.hostname, port: Number(url.port) },
      decodeURIComponent(url.username),
      decodeURIComponent(url.pathname.slice(1)),
      decodeURIComponent(url.password),
    );
    try {
      await drive(trial.gates, async () => {
        const prepareCommand = Buffer.concat([Buffer.from([COM.STMT_PREPARE]), Buffer.from("SELECT id FROM items WHERE id = ?")]);
        wire.command(prepareCommand);
        const prepared = await readResponse(wire, prepareCommand);
        expect(prepared.summary).toMatchObject({ kind: "prepared", statementId: 1 });

        const reset = Buffer.from([COM.RESET_CONNECTION]);
        wire.command(reset);
        expect((await readResponse(wire, reset)).summary.kind).toBe("ok");

        const stale = statementExecute(1);
        wire.command(stale);
        expect((await readResponse(wire, stale)).summary).toMatchObject({ kind: "err", errno: 1243 });

        const ping = Buffer.from([COM.PING]);
        wire.command(ping);
        expect((await readResponse(wire, ping)).summary.kind).toBe("ok");
      });
      const failed = trial.gates
        .takeEvents()
        .filter((event) => event.name === "db.done" && event.data.error !== undefined);
      expect(failed).toHaveLength(1);
      expect(failed[0]!.data.label).toBe("c1: command");
    } finally {
      wire.destroy();
      await trial.close();
    }
  }, 30_000);

  test("server errors keep their errno, SQL state and message", async () => {
    const trial = await host.trial();
    const connection = await connect(trial);
    try {
      await drive(trial.gates, async () => {
        await expect(connection.query("SELEC 1")).rejects.toMatchObject({ errno: 1064, code: "ER_PARSE_ERROR" });
        await expect(connection.query("INSERT INTO items (id, name) VALUES (1, 'dup')")).rejects.toMatchObject({
          errno: 1062,
          code: "ER_DUP_ENTRY",
        });
      });
      const events = trial.gates.takeEvents();
      expect(events.some((event) => event.name === "db.done" && event.data.error === "ER_DUP_ENTRY")).toBe(true);
    } finally {
      await connection.end();
      await trial.close();
    }
  }, 30_000);

  test("NULL and binary values round-trip, and a 17 MiB row passes in both directions", async () => {
    const trial = await host.trial();
    const connection = await connect(trial);
    try {
      const binary = Buffer.from([0x00, 0xff, 0x10, 0x00, 0x7f]);
      const big = Buffer.alloc(17 * 1024 * 1024, 0x5a);
      big.writeUInt32LE(0xdeadbeef, 0);
      await drive(trial.gates, async () => {
        await connection.execute("INSERT INTO items (name, data, big) VALUES (?, ?, ?)", ["blob", binary, big]);
        const [rows] = await connection.execute("SELECT data, big FROM items WHERE name = ?", ["blob"]);
        const row = (rows as RowDataPacket[])[0]!;
        expect(Buffer.from(row.data as Buffer).equals(binary)).toBe(true);
        const stored = row.big as Buffer;
        expect(stored.length).toBe(big.length);
        expect(stored.readUInt32LE(0)).toBe(0xdeadbeef);
        expect(stored[stored.length - 1]).toBe(0x5a);
        const [nulls] = await connection.query("SELECT NULL AS nothing");
        expect((nulls as RowDataPacket[])[0]!.nothing).toBeNull();
      });
    } finally {
      await connection.end();
      await trial.close();
    }
  }, 60_000);

  test("drizzle-orm on mysql2 runs through the proxy", async () => {
    const trial = await host.trial();
    const pool = poolOf(trial);
    const db = drizzle(pool);
    try {
      await drive(trial.gates, async () => {
        const [rows] = (await db.execute(sql`SELECT COUNT(*) AS n FROM items`)) as unknown as [
          Array<{ n: number }>,
          unknown,
        ];
        expect(Number(rows[0]!.n)).toBe(2);
        await db.execute(sql`INSERT INTO items (name) VALUES (${"drizzle"})`);
        const [after] = (await db.execute(sql`SELECT name FROM items WHERE name = ${"drizzle"}`)) as unknown as [
          Array<{ name: string }>,
          unknown,
        ];
        expect(after[0]!.name).toBe("drizzle");
      });
    } finally {
      await pool.end();
      await trial.close();
    }
  }, 30_000);

  test("a second transaction's FOR UPDATE waits, and the gates release the first's COMMIT", async () => {
    // Catches: treating a lock waiter as runnable (the step would hang) or never polling the probe.
    // "fail" keeps the lone waiter alive until the commit is submitted; otherwise tear would take
    // its own timeout before the test gets to release the holder.
    const trial = await host.trial({ gates: { onStuck: "fail" } });
    const first = await connect(trial);
    const second = await connect(trial);
    try {
      trial.gates.begin(undefined);
      const app = (async () => {
        await first.beginTransaction();
        await first.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
        await second.beginTransaction();
        const waiting = second.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
        await waits(trial);
        await first.commit();
        const [rows] = await waiting;
        expect((rows as RowDataPacket[])[0]!.balance).toBe(100);
        await second.commit();
      })();
      app.catch(() => {});
      await app;
      await settle(trial.gates);
      const events = trial.gates.takeEvents();
      const waitAt = events.findIndex(
        (event) => event.name === "db.wait" && event.data.label === "c2: SELECT accounts FOR UPDATE",
      );
      const commitAt = events.findIndex(
        (event) => event.name === "db.release" && event.data.label === "c1: COMMIT",
      );
      expect(waitAt).toBeGreaterThan(-1);
      expect(commitAt).toBeGreaterThan(waitAt);
    } finally {
      await first.end();
      await second.end();
      await trial.close();
    }
  }, 30_000);

  test("a stuck pair is ended by tear as a lock-wait timeout the client sees as 1205", async () => {
    // Catches: no 1317->1205 rewrite (the client would get ER_QUERY_INTERRUPTED), and never running
    // the step-3 victim pick (the step would hang).
    const trial = await host.trial();
    const holder = await connect(trial);
    const victim = await connect(trial);
    let failure: unknown = null;
    try {
      await drive(trial.gates, async () => {
        await holder.beginTransaction();
        await holder.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
        await victim.beginTransaction();
        await victim.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE").catch((error: unknown) => {
          failure = error;
        });
        const [rows] = await victim.query("SELECT 42 AS answer");
        expect((rows as RowDataPacket[])[0]!.answer).toBe(42);
        await holder.commit();
        await victim.rollback();
      });
      expect(failure).toMatchObject({
        errno: 1205,
        code: "ER_LOCK_WAIT_TIMEOUT",
        message: "Lock wait timeout exceeded; try restarting transaction",
        sqlState: "HY000",
      });
      const events = trial.gates.takeEvents();
      expect(events.some((event) => event.name === "db.timeout")).toBe(true);
    } finally {
      await holder.end();
      await victim.end();
      await trial.close();
    }
  }, 30_000);

  test("the app's SET of a lock timeout is undone before the next statement", async () => {
    // Catches: no lock-timeout re-assertion (the server would answer 1205 at 1 s, well before the
    // 2.5 s wait here ends). "fail" keeps the gates from choosing the wait as a timeout victim.
    const trial = await host.trial({ gates: { onStuck: "fail" } });
    const holder = await connect(trial);
    const waiter = await connect(trial);
    try {
      trial.gates.begin(undefined);
      await holder.query("BEGIN");
      await holder.query("SELECT * FROM accounts WHERE id = 2 FOR UPDATE");

      let settled = false;
      const waiting = (async () => {
        await waiter.execute("SET SESSION innodb_lock_wait_timeout = 1");
        const started = Date.now();
        await waiter.execute("SELECT * FROM accounts WHERE id = 2 FOR UPDATE");
        settled = true;
        return Date.now() - started;
      })();
      waiting.catch(() => {});
      await waits(trial);
      expect((await trial.gates.settle()).settled).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(settled).toBe(false);
      await holder.query("COMMIT");
      expect(await waiting).toBeGreaterThan(2_000);
      await settle(trial.gates);
      await waiter.query("ROLLBACK");
    } finally {
      await holder.end();
      await waiter.end();
      await trial.close();
    }
  }, 30_000);

  test("a lock-timeout SET hidden after `--` or in an executable comment is still re-asserted", async () => {
    // Catches: lexing `1--1` as a line comment (MySQL reads it as `1 - -1`), and dropping
    // `/*!80000 SET ... */` (MySQL 8.4 executes it). Either hides the SET from assignedTimeouts,
    // so the server's 1 s timer stays armed and answers 1205 during the 2.5 s wait below.
    const trial = await host.trial({ gates: { onStuck: "fail" } });
    const holder = await connect(trial);
    const waiter = await connect(trial, { multipleStatements: true });
    try {
      for (const sql of [
        "SELECT 1--1; SET SESSION innodb_lock_wait_timeout = 1",
        "SELECT 1; /*!80000 SET SESSION innodb_lock_wait_timeout = 1 */",
      ]) {
        trial.gates.begin(undefined);
        await holder.query("BEGIN");
        await holder.query("SELECT * FROM accounts WHERE id = 2 FOR UPDATE");

        let settled = false;
        const waiting = (async () => {
          await waiter.query(sql);
          const started = Date.now();
          await waiter.query("SELECT * FROM accounts WHERE id = 2 FOR UPDATE");
          settled = true;
          return Date.now() - started;
        })();
        waiting.catch(() => {});
        await waits(trial);
        expect((await trial.gates.settle()).settled).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect(settled).toBe(false);
        await holder.query("COMMIT");
        expect(await waiting).toBeGreaterThan(2_000);
        await settle(trial.gates);
        await waiter.query("ROLLBACK");
      }
    } finally {
      await holder.end();
      await waiter.end();
      await trial.close();
    }
  }, 30_000);

  test("a global lock-timeout SET is re-asserted on the server", async () => {
    // Catches: re-asserting only SESSION variables, which leaves a short global timer on the warm
    // server for every later connection and every later trial.
    const trial = await host.trial();
    const connection = await connect(trial);
    try {
      await drive(trial.gates, async () => {
        await connection.query("SET GLOBAL innodb_lock_wait_timeout = 5");
      });
      const global = await trial.query("SELECT @@global.innodb_lock_wait_timeout");
      expect(Number(global.rows[0]?.[0])).toBe(1_073_741_824);
    } finally {
      await connection.end();
      await trial.close();
    }
  }, 30_000);

  test("a multi-statement SET re-asserts even when a later statement fails", async () => {
    // Catches: skipping the re-assertion because the whole response ended in an error, although
    // the first statement had already lowered the session timer.
    const trial = await host.trial();
    const connection = await connect(trial, { multipleStatements: true });
    try {
      await drive(trial.gates, async () => {
        await expect(
          connection.query("SET SESSION innodb_lock_wait_timeout = 1; SELECT * FROM no_such_table"),
        ).rejects.toMatchObject({ errno: 1146 });
        const [rows] = await connection.query<RowDataPacket[]>("SELECT @@session.innodb_lock_wait_timeout");
        expect(Number(rows[0]!["@@session.innodb_lock_wait_timeout"])).toBe(1_073_741_824);
      });
    } finally {
      await connection.end();
      await trial.close();
    }
  }, 30_000);

  test("an UPDATE whose value names a lock timeout keeps ROW_COUNT", async () => {
    // Catches: matching `SET` anywhere in the text. The injected re-assertion would run before the
    // app's next statement and reset ROW_COUNT() to 0.
    const trial = await host.trial();
    const connection = await connect(trial);
    try {
      await drive(trial.gates, async () => {
        const [updated] = await connection.query("UPDATE items SET name = 'innodb_lock_wait_timeout' WHERE id = 1");
        expect((updated as { affectedRows: number }).affectedRows).toBe(1);
        const [rows] = await connection.query<RowDataPacket[]>("SELECT ROW_COUNT() AS n");
        expect(Number(rows[0]!.n)).toBe(1);
      });
    } finally {
      await connection.end();
      await trial.close();
    }
  }, 30_000);

  test("KILL QUERY of a synthetic id ends the blocked statement, not the next one", async () => {
    // Catches: no KILL rewrite (the server would answer 1094 Unknown thread id), or a rewrite to
    // the wrong connection (the victim would stay blocked).
    const trial = await host.trial({ gates: { onStuck: "fail" } });
    const holder = await connect(trial);
    const victim = await connect(trial);
    const killer = await connect(trial);
    let failure: unknown = null;
    try {
      trial.gates.begin(undefined);
      await holder.query("BEGIN");
      await holder.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
      await victim.query("BEGIN");
      const blocked = victim.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
      blocked.catch(() => {});
      await waits(trial);
      const started = Date.now();
      const kill = killer.query("KILL QUERY " + String(victim.threadId));
      await Promise.all([
        blocked.catch((error: unknown) => {
          failure = error;
        }),
        kill,
      ]);
      const elapsed = Date.now() - started;
      expect(failure).toMatchObject({ errno: 1317, code: "ER_QUERY_INTERRUPTED" });
      expect(elapsed).toBeLessThan(1_000);
      const [rows] = await victim.query("SELECT 7 AS seven");
      expect((rows as RowDataPacket[])[0]!.seven).toBe(7);
      await holder.query("ROLLBACK");
      await victim.query("ROLLBACK");
      await settle(trial.gates);
    } finally {
      await holder.end();
      await victim.end();
      await killer.end();
      await trial.close();
    }
  }, 30_000);

  test("a KILL inside an executable comment still rewrites the synthetic id", async () => {
    // Catches: dropping `/*!80000 ... */` as a plain comment in withoutLeadingComments. The
    // synthetic id would reach mysqld unrewritten and it would answer 1094, leaving the victim
    // blocked until the test closes.
    const trial = await host.trial({ gates: { onStuck: "fail" } });
    const holder = await connect(trial);
    const victim = await connect(trial);
    const killer = await connect(trial);
    let failure: unknown = null;
    try {
      trial.gates.begin(undefined);
      await holder.query("BEGIN");
      await holder.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
      await victim.query("BEGIN");
      const blocked = victim.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
      blocked.catch(() => {});
      await waits(trial);
      const started = Date.now();
      const kill = killer.query("/*!80000 KILL QUERY " + String(victim.threadId) + " */");
      await Promise.all([
        blocked.catch((error: unknown) => {
          failure = error;
        }),
        kill,
      ]);
      expect(failure).toMatchObject({ errno: 1317, code: "ER_QUERY_INTERRUPTED" });
      expect(Date.now() - started).toBeLessThan(1_000);
      await holder.query("ROLLBACK");
      await victim.query("ROLLBACK");
      await settle(trial.gates);
    } finally {
      await holder.end();
      await victim.end();
      await killer.end();
      await trial.close();
    }
  }, 30_000);

  test("a connection's synthetic id is far above mysqld's own thread ids", async () => {
    // Catches: numbering connections from 1, where a KILL for a closed synthetic id can name a
    // real session (the lock probe's monitor, an admin session, another pool's connection).
    const trial = await host.trial();
    const connection = await connect(trial);
    try {
      expect(connection.threadId).toBeGreaterThanOrEqual(1_000_000);
    } finally {
      await connection.end();
      await trial.close();
    }
  }, 30_000);

  test("KILL QUERY of a closed synthetic id is refused and leaves live sessions alone", async () => {
    // Catches: forwarding the KILL upstream. The id names no session any more, so the proxy must
    // answer ER_NO_SUCH_THREAD itself instead of interrupting whichever real thread shares the
    // number.
    const trial = await host.trial();
    const victim = await connect(trial);
    const killer = await connect(trial);
    const bystander = await connect(trial);
    const closedId = victim.threadId;
    await victim.end();
    try {
      await drive(trial.gates, async () => {
        await expect(killer.query("KILL QUERY " + String(closedId))).rejects.toMatchObject({ errno: 1094 });
        const [rows] = await killer.query<RowDataPacket[]>("SELECT 1 AS one");
        expect(rows[0]!.one).toBe(1);
        const [other] = await bystander.query<RowDataPacket[]>("SELECT 2 AS two");
        expect(other[0]!.two).toBe(2);
      });
    } finally {
      await killer.end();
      await bystander.end();
      await trial.close();
    }
  }, 30_000);

  test("a deadlock reaches the client as ER_LOCK_DEADLOCK", async () => {
    // Catches: hiding the server's own deadlock decision (e.g. an ERR rewrite that fires on 1317's
    // neighbours) and the gates treating a wait-for cycle as stuck before the server breaks it.
    const trial = await host.trial();
    const first = await connect(trial);
    const second = await connect(trial);
    const outcomes: Array<{ who: string; errno?: number }> = [];
    try {
      await drive(trial.gates, async () => {
        await first.beginTransaction();
        await second.beginTransaction();
        await first.query("UPDATE accounts SET balance = balance + 1 WHERE id = 1");
        await second.query("UPDATE accounts SET balance = balance + 1 WHERE id = 2");
        const one = first.query("UPDATE accounts SET balance = balance + 1 WHERE id = 2").then(
          () => outcomes.push({ who: "first" }),
          (error: { errno?: number }) => outcomes.push({ who: "first", errno: error.errno }),
        );
        const two = second.query("UPDATE accounts SET balance = balance + 1 WHERE id = 1").then(
          () => outcomes.push({ who: "second" }),
          (error: { errno?: number }) => outcomes.push({ who: "second", errno: error.errno }),
        );
        await Promise.all([one, two]);
        await first.rollback().catch(() => {});
        await second.rollback().catch(() => {});
      });
      const deadlocks = outcomes.filter((outcome) => outcome.errno === 1213);
      expect(deadlocks).toHaveLength(1);
      expect(outcomes).toHaveLength(2);
    } finally {
      await first.end();
      await second.end();
      await trial.close();
    }
  }, 30_000);

  test("abort with a blocked statement in flight frees the pool, is idempotent, and the next trial works", async () => {
    // Catches: an abort that leaves a live blocked statement (or its upstream session) behind.
    // The pool's end() then queues COM_QUIT behind a FOR UPDATE the server still holds, waits for
    // the host call timeout, and the next trial opens on the old lock. The engine aborts through
    // the gates, so the trial has to be registered with them.
    // Nothing may end the wait: this test observes the block itself, so onStuck keeps it.
    const trial = await host.trial({ gates: { onStuck: "fail", pollMs: 1 } });
    const pool = poolOf(trial);
    const holder = await pool.getConnection();
    try {
      await drive(trial.gates, async () => {
        await holder.beginTransaction();
        await holder.query("UPDATE accounts SET balance = balance + 1 WHERE id = 1");
      });
      // A second pooled connection blocks on the holder's row lock; it is in flight, not parked.
      const blocked = pool.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
      blocked.catch(() => {});
      await waits(trial);

      trial.gates.abort();
      trial.gates.abort();
      await trial.abort();
      const started = Date.now();
      await pool.end().catch(() => {});
      expect(Date.now() - started).toBeLessThan(5_000);
      await expect(blocked).rejects.toBeDefined();
      await trial.close();

      const next = await host.trial();
      const again = await connect(next);
      try {
        await drive(next.gates, async () => {
          const [rows] = await again.query<RowDataPacket[]>("SELECT 5 AS five");
          expect(rows[0]!.five).toBe(5);
        });
      } finally {
        await again.end();
        await next.close();
      }
    } finally {
      holder.release();
    }
  }, 30_000);

  test("closing a trial closes the admin listener's lingering sessions", async () => {
    // Catches: leaking every admin connection (seeding, observation, an app pointed at adminUrl)
    // across trials, and leaving its session in mysqld after the trial that opened it ended.
    const trial = await host.trial();
    const admin = await mysql.createConnection(trial.adminUrl);
    try {
      await admin.query("SELECT 1 AS one");
      await trial.close();
      await expect(admin.query("SELECT 1 AS one")).rejects.toBeDefined();
    } finally {
      await admin.end().catch(() => {});
      await trial.close().catch(() => {});
    }
  }, 30_000);

  test("an aborted trial's retirement finishes before close returns and the next trial starts", async () => {
    // Catches: gates.abort() starting the trial's session retirement without awaiting it, so
    // trial.close() (which captures no sessions any more) returns while the KILLs are still in
    // flight and the next trial's reset races the previous trial's blocked session. The killed
    // connection holds thousands of uncommitted rows, so its rollback outlives the KILL and a
    // session still winding down is visible right after close unless close awaited retirement.
    // "fail" keeps tear from choosing its own timeout before the test aborts the step.
    const trial = await host.trial({ gates: { onStuck: "fail" } });
    // A holder outside the gates, so the app's waiter really stays blocked in mysqld.
    const admin = await mysql.createConnection(trial.adminUrl);
    const app = await connect(trial);
    try {
      await admin.query("BEGIN");
      await admin.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
      const [[selfRow]] = await admin.query<RowDataPacket[]>("SELECT CONNECTION_ID() AS id");
      const holder = Number(selfRow!.id);
      trial.gates.begin(undefined);
      await app.beginTransaction();
      const rows = Array.from({ length: 4_000 }, () => "('spent')").join(", ");
      await app.query("INSERT INTO items (name) VALUES " + rows);
      const blocked = app.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
      blocked.catch(() => {});
      await waits(trial);

      trial.gates.abort();
      await trial.close();
      // The admin listener keeps serving across trials: a fresh session there sees what is left.
      const adminUrl = new URL(trial.adminUrl);
      const monitor = await mysql.createConnection({
        host: adminUrl.hostname,
        port: Number(adminUrl.port),
        user: decodeURIComponent(adminUrl.username),
        password: decodeURIComponent(adminUrl.password),
      });
      try {
        // Only the holder outside the trial may still be connected; the blocked waiter and its wait
        // must both be gone.
        const [[after]] = await monitor.query<RowDataPacket[]>(
          "SELECT (SELECT COUNT(*) FROM performance_schema.threads WHERE PROCESSLIST_DB = 'app' " +
            "AND PROCESSLIST_ID <> ?) AS threads, (SELECT COUNT(*) FROM performance_schema.data_lock_waits) AS waits",
          [holder],
        );
        expect(Number(after!.threads)).toBe(0);
        expect(Number(after!.waits)).toBe(0);
      } finally {
        await monitor.end().catch(() => {});
      }
    } finally {
      await app.end().catch(() => {});
      await admin.end().catch(() => {});
      await trial.close().catch(() => {});
    }

    const next = await host.trial();
    try {
      const waits = await next.query("SELECT COUNT(*) FROM performance_schema.data_lock_waits");
      expect(Number(waits.rows[0]?.[0] ?? 0)).toBe(0);
    } finally {
      await next.close();
    }
  }, 30_000);

  test("a second trial resets the data to the template", async () => {
    const first = await host.trial();
    const connection = await connect(first);
    try {
      await drive(first.gates, async () => {
        await connection.query("INSERT INTO items (name) VALUES ('gone by reset')");
        await connection.query("UPDATE accounts SET balance = 999 WHERE id = 1");
      });
      expect((await first.query("SELECT COUNT(*) FROM items")).rows[0]?.[0]).toBe("3");
    } finally {
      await connection.end();
      await first.close();
    }

    const second = await host.trial();
    try {
      expect((await second.query("SELECT COUNT(*) FROM items")).rows[0]?.[0]).toBe("2");
      expect((await second.query("SELECT balance FROM accounts WHERE id = 1")).rows[0]?.[0]).toBe("100");
    } finally {
      await second.close();
    }
  }, 30_000);
});