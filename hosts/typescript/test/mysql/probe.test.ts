import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connectMysql, MysqlServerError, type MysqlClient, type MysqlQueryResult } from "../../src/db/mysql/client.ts";
import { scopedLockProbe, type ScopedLockProbe } from "../../src/db/mysql/probe.ts";
import { MysqlServer } from "../../src/db/mysql/server.ts";
import type { LockSnapshot } from "../../src/db/types.ts";

/*
 * The scoped probe against a real mysqld. It reports only waits among the sessions the adapter
 * tracked, with their holder edges, and a KILL QUERY ends one without touching the next statement.
 * The server-backed tests run only when TEAR_MYSQLD points at a MySQL 8.4.3+ binary (set
 * LD_LIBRARY_PATH for the Oracle tarball); the server is the same owned one a host process runs.
 */

const MYSQLD = process.env["TEAR_MYSQLD"];
const describeMysql = MYSQLD === undefined || MYSQLD.length === 0 ? describe.skip : describe;

const SETUP = [
  "CREATE TABLE probe_rows (id INT NOT NULL PRIMARY KEY) ENGINE=InnoDB",
  "INSERT INTO probe_rows (id) VALUES (1), (2)",
  "CREATE TABLE probe_dups (id INT NOT NULL PRIMARY KEY, v INT NOT NULL, UNIQUE KEY probe_dups_v (v)) ENGINE=InnoDB",
  "CREATE TABLE probe_mdl (id INT NOT NULL PRIMARY KEY) ENGINE=InnoDB",
  "INSERT INTO probe_mdl (id) VALUES (1)",
  "CREATE TABLE probe_mdl_queue (id INT NOT NULL PRIMARY KEY) ENGINE=InnoDB",
  "INSERT INTO probe_mdl_queue (id) VALUES (1)",
];

let server: MysqlServer;
let probe: ScopedLockProbe;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function open(): Promise<MysqlClient> {
  return connectMysql({ socketPath: server.socketPath, user: server.user, database: server.templateDatabase });
}

async function snapshotUntil(
  predicate: (snapshot: LockSnapshot) => boolean,
  what: string,
): Promise<LockSnapshot> {
  const deadline = performance.now() + 3_000;
  for (;;) {
    const snapshot = await probe.snapshot();
    if (predicate(snapshot)) return snapshot;
    if (performance.now() > deadline) {
      throw new Error(`lock probe never reported ${what} (waiting: ${JSON.stringify([...snapshot.waiting])})`);
    }
    await delay(2);
  }
}

/** The error a statement ended with, or null when it succeeded. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

async function closeSessions(...sessions: readonly MysqlClient[]): Promise<void> {
  for (const session of sessions) await session.close().catch(() => {});
}

interface FakeMetadataRow {
  readonly thread: string;
  readonly type: string;
  readonly status: "PENDING" | "GRANTED";
  readonly objectType?: string;
  readonly name?: string;
  /** The column a COLUMN STATISTICS lock names, if any. */
  readonly column?: string;
}

/** A probe over a scripted `metadata_locks`: `snapshots[n]` is its metadata query's rows in snapshot n. */
function metadataProbe(
  threads: Readonly<Record<string, string>>,
  snapshots: ReadonlyArray<readonly FakeMetadataRow[]>,
): ScopedLockProbe {
  const empty: MysqlQueryResult = { columns: [], rows: [], affectedRows: 0, insertId: 0, status: 0 };
  let current = 0;
  return scopedLockProbe({
    connect: async () => ({
      threadId: 1,
      query: async (sql: string): Promise<MysqlQueryResult> => {
        const processlist = /WHERE PROCESSLIST_ID = (\d+)/.exec(sql);
        if (processlist !== null) {
          const thread = threads[processlist[1] ?? ""];
          return { ...empty, columns: ["THREAD_ID"], rows: thread === undefined ? [] : [[thread]] };
        }
        if (sql.includes("metadata_locks")) {
          const rows = snapshots[current] ?? snapshots[snapshots.length - 1] ?? [];
          current++;
          return {
            ...empty,
            columns: [
              "OWNER_THREAD_ID",
              "OBJECT_TYPE",
              "OBJECT_SCHEMA",
              "OBJECT_NAME",
              "COLUMN_NAME",
              "LOCK_TYPE",
              "LOCK_STATUS",
            ],
            rows: rows.map((row) => [
              row.thread,
              row.objectType ?? "TABLE",
              "app",
              row.name ?? "probe",
              row.column ?? null,
              row.type,
              row.status,
            ]),
          };
        }
        return empty;
      },
      close: async (): Promise<void> => {},
    }),
  });
}

describe("scopedLockProbe monitor", () => {
  test("a session untracked while its track is resolving is never watched", async () => {
    // Catches: track() writing the thread mapping after the session closed (the proxy untracks on
    // close), so a dead session's thread id stays mapped and a later wait on that thread id is
    // attributed to a connection that no longer exists.
    const empty: MysqlQueryResult = { columns: [], rows: [], affectedRows: 0, insertId: 0, status: 0 };
    let answer!: () => void;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const probe = scopedLockProbe({
      connect: async () => ({
        threadId: 1,
        query: async (sql: string): Promise<MysqlQueryResult> => {
          if (sql.includes("FROM performance_schema.threads")) {
            await held;
            return { ...empty, columns: ["THREAD_ID"], rows: [["7"]] };
          }
          if (sql.includes("LOCK_STATUS = 'WAITING'") && !sql.includes("metadata_locks")) {
            return { ...empty, columns: ["THREAD_ID"], rows: [["7"]] };
          }
          return empty;
        },
        close: async (): Promise<void> => {},
      }),
    });
    const tracked = probe.track("42");
    await delay(5);
    probe.untrack("42");
    answer();
    await tracked;
    expect([...(await probe.snapshot()).waiting]).toEqual([]);
    probe.close();
  });

  test("opens lazily and reopens a monitor whose session died", async () => {
    // Catches: never reopening the monitor, so after one connection loss every later snapshot
    // fails and the gates report no-quiet instead of seeing the wait.
    let opened = 0;
    const closed: number[] = [];
    const empty: MysqlQueryResult = { columns: [], rows: [], affectedRows: 0, insertId: 0, status: 0 };
    const probe = scopedLockProbe({
      connect: async () => {
        const generation = ++opened;
        return {
          threadId: generation,
          query: async (sql: string): Promise<MysqlQueryResult> => {
            if (generation === 1) throw new Error("MysqlClient: the connection closed");
            if (sql.includes("FROM performance_schema.threads")) {
              return { ...empty, columns: ["THREAD_ID"], rows: [["7"]] };
            }
            return empty;
          },
          close: async (): Promise<void> => {
            closed.push(generation);
          },
        };
      },
    });

    expect(opened).toBe(0);
    await probe.track("42");
    expect(opened).toBe(2);
    expect(closed).toEqual([1]);
    expect((await probe.snapshot()).waiting.size).toBe(0);

    probe.close();
    await delay(10);
    expect(closed).toContain(2);
  });

  test("a wait is attributed through the waiting transaction's own granted lock", async () => {
    // Catches: attributing waits through information_schema.innodb_trx. MySQL can file an
    // X,REC_NOT_GAP row lock under the blocking thread (data_locks.THREAD_ID named the idle
    // holder), and innodb_trx is served from a ~100 ms cache, so a transaction that has just
    // started waiting is missing there while one that has finished is still listed, and a stale
    // entry must never mark a thread waiting. The waiting transaction's granted table lock is
    // live and carries its own thread.
    const empty: MysqlQueryResult = { columns: [], rows: [], affectedRows: 0, insertId: 0, status: 0 };
    const probe = scopedLockProbe({
      connect: async () => ({
        threadId: 1,
        query: async (sql: string): Promise<MysqlQueryResult> => {
          if (sql.includes("information_schema.innodb_trx")) throw new Error("the probe read the cached innodb_trx view");
          if (sql.includes("WHERE PROCESSLIST_ID = 21")) return { ...empty, rows: [["3011"]] };
          if (sql.includes("WHERE PROCESSLIST_ID = 22")) return { ...empty, rows: [["3012"]] };
          if (sql.includes("metadata_locks")) return empty;
          if (sql.includes("data_lock_waits")) return { ...empty, rows: [["3011", "3012"]] };
          if (sql.includes("data_locks")) return { ...empty, rows: [["3011"]] };
          return empty;
        },
        close: async (): Promise<void> => {},
      }),
    });

    await probe.track("21");
    await probe.track("22");
    const snapshot = await probe.snapshot();
    expect([...snapshot.waiting]).toEqual(["21"]);
    expect(snapshot.edges).toEqual([["21", "22"]]);
    probe.close();
  });

  test("attributes waits only through the transaction's own table locks", async () => {
    // Catches: joining every GRANTED lock of the transaction. An implicit-lock conversion stamps
    // the holder's record lock with the *colliding* session's THREAD_ID (spike S2), and without a
    // TABLE filter each granted lock multiplies both the rows and the edges.
    const empty: MysqlQueryResult = { columns: [], rows: [], affectedRows: 0, insertId: 0, status: 0 };
    const statements: string[] = [];
    const probe = scopedLockProbe({
      connect: async () => ({
        threadId: 1,
        query: async (sql: string): Promise<MysqlQueryResult> => {
          statements.push(sql);
          if (sql.includes("WHERE PROCESSLIST_ID = 21")) return { ...empty, columns: ["THREAD_ID"], rows: [["4021"]] };
          return empty;
        },
        close: async (): Promise<void> => {},
      }),
    });

    await probe.track("21");
    await probe.snapshot();
    const waiting = statements.find((sql) => sql.includes("FROM performance_schema.data_locks l"));
    const edges = statements.find((sql) => sql.includes("FROM performance_schema.data_lock_waits"));
    expect(waiting).toContain("SELECT DISTINCT");
    expect(waiting).toContain("g.LOCK_TYPE = 'TABLE'");
    expect(edges).toContain("SELECT DISTINCT");
    expect(edges).toContain("gr.LOCK_TYPE = 'TABLE'");
    expect(edges).toContain("gb.LOCK_TYPE = 'TABLE'");
    const metadata = statements.find((sql) => sql.includes("FROM performance_schema.metadata_locks"));
    expect(metadata).toContain("COLUMN_NAME");
    probe.close();
  });

  test("does not count a lone pending metadata request as a wait", async () => {
    // Catches: treating every metadata_locks PENDING row as a wait. Under load a plain SELECT's
    // request is sampled (or left) PENDING with no conflicting holder, and killing it manufactured
    // a lock timeout that never happened (a false 1205).
    const request: FakeMetadataRow = { thread: "4031", type: "SHARED_READ", status: "PENDING" };
    const probe = metadataProbe({ "31": "4031" }, [[request], [request], [request]]);
    await probe.track("31");
    await probe.snapshot();
    await probe.snapshot();
    expect((await probe.snapshot()).waiting.size).toBe(0);
    probe.close();
  });

  test("does not count a metadata conflict that only one snapshot saw", async () => {
    // Catches: requiring the request to persist but not the conflict. A stale PENDING row outlives
    // the holder it once queued behind.
    const request: FakeMetadataRow = { thread: "4032", type: "SHARED_READ", status: "PENDING" };
    const holder: FakeMetadataRow = { thread: "4999", type: "EXCLUSIVE", status: "GRANTED" };
    const probe = metadataProbe({ "32": "4032" }, [[request, holder], [request], [request]]);
    await probe.track("32");
    await probe.snapshot();
    await probe.snapshot();
    expect((await probe.snapshot()).waiting.size).toBe(0);
    probe.close();
  });

  test("counts a pending metadata request with a conflicting holder two snapshots see", async () => {
    // Catches: dropping metadata waits altogether (the ALTER behind an open transaction).
    const request: FakeMetadataRow = { thread: "4033", type: "SHARED_READ", status: "PENDING" };
    const holder: FakeMetadataRow = { thread: "4999", type: "EXCLUSIVE", status: "GRANTED" };
    const probe = metadataProbe({ "33": "4033" }, [[request, holder], [request, holder]]);
    await probe.track("33");
    await probe.snapshot();
    expect([...(await probe.snapshot()).waiting]).toEqual(["33"]);
    probe.close();
  });

  test("counts a conflict in each scoped metadata namespace", async () => {
    // Catches: treating FOREIGN KEY, CHECK CONSTRAINT and RESOURCE_GROUPS with the per-object
    // matrix, where INTENTION_EXCLUSIVE has no granted incompatibilities, so a concurrent
    // constraint or resource-group DDL waits unseen and hits ioDeadlineMs.
    for (const objectType of ["FOREIGN KEY", "CHECK CONSTRAINT", "RESOURCE_GROUPS"]) {
      const request: FakeMetadataRow = { thread: "4041", type: "INTENTION_EXCLUSIVE", status: "PENDING", objectType };
      const holder: FakeMetadataRow = { thread: "4999", type: "SHARED", status: "GRANTED", objectType };
      const probe = metadataProbe({ "41": "4041" }, [[request, holder], [request, holder]]);
      await probe.track("41");
      await probe.snapshot();
      expect([...(await probe.snapshot()).waiting]).toEqual(["41"]);
      probe.close();
    }
  });

  test("keeps metadata locks on different columns of one table apart", async () => {
    // Catches: leaving COLUMN_NAME out of the metadata lock's object, so a granted lock on one
    // column of a table looks like a conflict on another column of the same table.
    const request: FakeMetadataRow = {
      thread: "4042",
      type: "SHARED_READ",
      status: "PENDING",
      objectType: "COLUMN STATISTICS",
      column: "a",
    };
    const holder: FakeMetadataRow = {
      thread: "4999",
      type: "EXCLUSIVE",
      status: "GRANTED",
      objectType: "COLUMN STATISTICS",
      column: "b",
    };
    const probe = metadataProbe({ "42": "4042" }, [[request, holder], [request, holder]]);
    await probe.track("42");
    await probe.snapshot();
    expect((await probe.snapshot()).waiting.size).toBe(0);
    probe.close();
  });

  test("counts a pending request queued behind an earlier pending request", async () => {
    // Catches: checking only GRANTED locks, so a plain SELECT behind a pending ALTER (an EXCLUSIVE
    // request with no grant yet) looks runnable.
    const alter: FakeMetadataRow = { thread: "4035", type: "EXCLUSIVE", status: "PENDING" };
    const read: FakeMetadataRow = { thread: "4034", type: "SHARED_READ", status: "PENDING" };
    const probe = metadataProbe({ "34": "4034", "35": "4035" }, [[alter, read], [alter, read]]);
    await probe.track("34");
    await probe.track("35");
    await probe.snapshot();
    const snapshot = await probe.snapshot();
    // The ALTER has no holder of its own; only the SELECT queues behind it.
    expect([...snapshot.waiting]).toEqual(["34"]);
    probe.close();
  });

  test("does not resurrect an untracked session when track retries on a dropped monitor connection", async () => {
    const empty: MysqlQueryResult = { columns: [], rows: [], affectedRows: 0, insertId: 0, status: 0 };
    let rejectFirst!: (err: Error) => void;
    let connections = 0;
    const probe = scopedLockProbe({
      connect: async () => {
        connections += 1;
        const attempt = connections;
        return {
          threadId: attempt,
          query: async (sql: string): Promise<MysqlQueryResult> => {
            if (sql.includes("performance_schema.threads")) {
              if (attempt === 1) {
                return new Promise<MysqlQueryResult>((_, reject) => {
                  rejectFirst = reject;
                });
              }
              return { ...empty, rows: [["77"]] };
            }
            if (sql.includes("data_locks")) return { ...empty, rows: [["77"]] };
            return empty;
          },
          close: async () => {},
        };
      },
    });

    const tracking = probe.track("42");
    await delay(10);
    probe.untrack("42");
    rejectFirst(new Error("MysqlClient: the connection closed"));
    await tracking;

    const snap = await probe.snapshot();
    expect([...snap.waiting]).toEqual([]);
    probe.close();
  });
});

describeMysql("scopedLockProbe", () => {
  beforeAll(async () => {
    server = new MysqlServer({
      connect: (database) =>
        connectMysql({
          socketPath: server.socketPath,
          user: server.user,
          ...(database === undefined ? {} : { database }),
        }),
      setup: async ({ socketPath, user, database }) => {
        const session = await connectMysql({ socketPath, user, database });
        try {
          for (const sql of SETUP) await session.query(sql);
        } finally {
          await session.close();
        }
      },
    });
    await server.start();
    probe = scopedLockProbe({
      connect: () => connectMysql({ socketPath: server.socketPath, user: server.user }),
    });
  });

  afterAll(async () => {
    probe?.close();
    if (server !== undefined) await server.stop();
  });

  test("reports a row wait between two tracked sessions with its edge", async () => {
    // Catches: a probe that cannot map THREAD_ID back to the proxy's connection ids, or that reads
    // the wait without its holder edge.
    const holder = await open();
    const waiter = await open();
    try {
      await probe.track(String(holder.threadId));
      await probe.track(String(waiter.threadId));
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM probe_rows WHERE id = 1 FOR UPDATE");
      await waiter.query("BEGIN");
      const blocked = failureOf(waiter.query("SELECT id FROM probe_rows WHERE id = 1 FOR UPDATE"));

      const snapshot = await snapshotUntil(
        (candidate) => candidate.waiting.has(String(waiter.threadId)),
        "the row wait",
      );
      expect(snapshot.waiting.has(String(holder.threadId))).toBe(false);
      expect(snapshot.edges).toContainEqual([String(waiter.threadId), String(holder.threadId)]);

      await holder.query("COMMIT");
      expect(await blocked).toBeNull();
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await waiter.query("ROLLBACK").catch(() => {});
      probe.untrack(String(holder.threadId));
      probe.untrack(String(waiter.threadId));
      await closeSessions(holder, waiter);
    }
  });

  test("does not report a transaction whose converted record lock carries another session's thread", async () => {
    // Catches: attributing a wait through every GRANTED lock of the transaction. An INSERT's
    // implicit lock is converted when another session collides with it, and InnoDB stamps the
    // holder's new record lock with the *colliding* session's THREAD_ID (spike S2: 6/6). Once the
    // colliding statement is gone, that thread must not be reported waiting on the holder's next wait.
    const holder = await open();
    const collider = await open();
    const other = await open();
    try {
      await probe.track(String(holder.threadId));
      await probe.track(String(collider.threadId));
      await probe.track(String(other.threadId));
      await holder.query("BEGIN");
      await holder.query("INSERT INTO probe_rows (id) VALUES (10)");
      await collider.query("BEGIN");
      const collided = failureOf(collider.query("SELECT id FROM probe_rows WHERE id = 10 FOR UPDATE"));
      await snapshotUntil((candidate) => candidate.waiting.has(String(collider.threadId)), "the collision wait");

      await probe.interrupt(String(collider.threadId));
      expect(((await collided) as MysqlServerError).errno).toBe(1317);
      // The colliding transaction stays open and runs a statement that waits on nothing.
      expect((await collider.query("SELECT 1")).rows).toEqual([["1"]]);

      await other.query("BEGIN");
      await other.query("SELECT id FROM probe_rows WHERE id = 1 FOR UPDATE");
      const blocked = failureOf(holder.query("UPDATE probe_rows SET id = 1 WHERE id = 1"));
      const snapshot = await snapshotUntil(
        (candidate) => candidate.waiting.has(String(holder.threadId)),
        "the holder's wait on the third session",
      );
      expect(snapshot.waiting.has(String(collider.threadId))).toBe(false);
      expect(snapshot.edges).toEqual([[String(holder.threadId), String(other.threadId)]]);

      await other.query("ROLLBACK");
      expect(await blocked).toBeNull();
      await holder.query("COMMIT");
      await collider.query("COMMIT");
    } finally {
      await collider.query("ROLLBACK").catch(() => {});
      await other.query("ROLLBACK").catch(() => {});
      await holder.query("ROLLBACK").catch(() => {});
      probe.untrack(String(holder.threadId));
      probe.untrack(String(collider.threadId));
      probe.untrack(String(other.threadId));
      await closeSessions(holder, collider, other);
    }
  });

  test("reports a metadata lock wait, which has no holder edge", async () => {
    // Catches: probing only data_locks, so an ALTER waiting for a metadata lock looks runnable.
    const holder = await open();
    const ddl = await open();
    try {
      await probe.track(String(holder.threadId));
      await probe.track(String(ddl.threadId));
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM probe_mdl WHERE id = 1");
      const blocked = failureOf(ddl.query("ALTER TABLE probe_mdl ADD COLUMN extra INT"));

      const snapshot = await snapshotUntil(
        (candidate) => candidate.waiting.has(String(ddl.threadId)),
        "the metadata wait",
      );
      expect(snapshot.waiting.has(String(holder.threadId))).toBe(false);
      // metadata_locks reports the owner but no holder thread: there is no edge to invent.
      expect(snapshot.edges).toEqual([]);

      await probe.interrupt(String(ddl.threadId));
      const error = await blocked;
      expect(error).toBeInstanceOf(MysqlServerError);
      expect((error as MysqlServerError).errno).toBe(1317);
      expect((await ddl.query("SELECT 1")).rows).toEqual([["1"]]);
      await holder.query("COMMIT");
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await ddl.query("ROLLBACK").catch(() => {});
      probe.untrack(String(holder.threadId));
      probe.untrack(String(ddl.threadId));
      await closeSessions(holder, ddl);
    }
  });

  test("reports a metadata wait only after two snapshots, and a SELECT queued behind it", async () => {
    // Catches: counting every PENDING metadata request on one snapshot. Under load a plain SELECT's
    // request can be sampled (or left) PENDING with no conflicting holder, and a lone sample must
    // not become a wait (a false 1205). A SELECT behind a pending ALTER queues
    // behind it (mdl.cc's m_waiting_incompatible) even though the reader's lock is compatible.
    const holder = await open();
    const ddl = await open();
    const reader = await open();
    try {
      await probe.track(String(holder.threadId));
      await probe.track(String(ddl.threadId));
      await probe.track(String(reader.threadId));
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM probe_mdl_queue WHERE id = 1");
      const altered = failureOf(ddl.query("ALTER TABLE probe_mdl_queue ADD COLUMN extra INT"));
      const snapshot = await snapshotUntil(
        (candidate) => candidate.waiting.has(String(ddl.threadId)),
        "the ALTER's metadata wait",
      );
      expect(snapshot.waiting.has(String(holder.threadId))).toBe(false);
      expect(snapshot.edges).toEqual([]);

      const read = failureOf(reader.query("SELECT id FROM probe_mdl_queue WHERE id = 1"));
      const queued = await snapshotUntil(
        (candidate) => candidate.waiting.has(String(reader.threadId)),
        "the SELECT queued behind the ALTER",
      );
      expect(queued.waiting.has(String(ddl.threadId))).toBe(true);
      expect(queued.waiting.has(String(holder.threadId))).toBe(false);

      await probe.interrupt(String(ddl.threadId));
      expect(((await altered) as MysqlServerError).errno).toBe(1317);
      expect(await read).toBeNull();
      await holder.query("COMMIT");
    } finally {
      await probe.interrupt(String(ddl.threadId)).catch(() => {});
      await holder.query("ROLLBACK").catch(() => {});
      await ddl.query("ROLLBACK").catch(() => {});
      await reader.query("ROLLBACK").catch(() => {});
      probe.untrack(String(holder.threadId));
      probe.untrack(String(ddl.threadId));
      probe.untrack(String(reader.threadId));
      await closeSessions(holder, ddl, reader);
    }
  });

  test("ignores a wait between sessions the proxy did not open", async () => {
    // Catches: the server-wide probe (plan problem 5). Another trial's wait must not be reported as
    // this trial's, or the gates could interrupt a statement that is not theirs.
    const outsider = await open();
    const victim = await open();
    const tracked = await open();
    try {
      await probe.track(String(tracked.threadId));
      await outsider.query("BEGIN");
      await outsider.query("SELECT id FROM probe_rows WHERE id = 2 FOR UPDATE");
      await victim.query("BEGIN");
      const blocked = failureOf(victim.query("SELECT id FROM probe_rows WHERE id = 2 FOR UPDATE"));

      // Wait until the server itself reports the wait, so the probe has something it must hide.
      const deadline = performance.now() + 3_000;
      for (;;) {
        const rows = await tracked.query(
          "SELECT COUNT(*) FROM performance_schema.data_locks WHERE LOCK_STATUS = 'WAITING'",
        );
        if (Number(rows.rows[0]?.[0] ?? 0) > 0) break;
        if (performance.now() > deadline) throw new Error("the untracked wait never appeared in performance_schema");
        await delay(2);
      }

      const snapshot = await probe.snapshot();
      expect(snapshot.waiting.size).toBe(0);
      expect(snapshot.edges).toEqual([]);

      await outsider.query("COMMIT");
      expect(await blocked).toBeNull();
      await victim.query("ROLLBACK");
    } finally {
      await outsider.query("ROLLBACK").catch(() => {});
      await victim.query("ROLLBACK").catch(() => {});
      probe.untrack(String(tracked.threadId));
      await closeSessions(outsider, victim, tracked);
    }
  });

  test("interrupt ends a waiting statement with 1317 and the next statement runs", async () => {
    // Catches: interrupting from a monitor that does not wait for the KILL's OK (spike S3: the kill
    // then hits the statement sent next), or sending something other than KILL QUERY.
    const holder = await open();
    const victim = await open();
    try {
      await probe.track(String(holder.threadId));
      await probe.track(String(victim.threadId));
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM probe_rows WHERE id = 1 FOR UPDATE");
      await victim.query("BEGIN");
      const blocked = failureOf(victim.query("SELECT id FROM probe_rows WHERE id = 1 FOR UPDATE"));
      await snapshotUntil((candidate) => candidate.waiting.has(String(victim.threadId)), "the row wait");

      await probe.interrupt(String(victim.threadId));
      const error = await blocked;
      expect(error).toBeInstanceOf(MysqlServerError);
      expect((error as MysqlServerError).errno).toBe(1317);

      // The transaction and its connection survive, and the next command is not hit by the kill.
      expect((await victim.query("SELECT id FROM probe_rows WHERE id = 2")).rows).toEqual([["2"]]);
      await holder.query("COMMIT");
      await victim.query("COMMIT");
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await victim.query("ROLLBACK").catch(() => {});
      probe.untrack(String(holder.threadId));
      probe.untrack(String(victim.threadId));
      await closeSessions(holder, victim);
    }
  });

  test("forgets a session after untrack", async () => {
    // Catches: untrack that leaves the reverse map in place, so a closed session's wait still
    // surfaces (and the gates would try to interrupt a server id that is gone).
    const holder = await open();
    const waiter = await open();
    try {
      await probe.track(String(holder.threadId));
      await probe.track(String(waiter.threadId));
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM probe_rows WHERE id = 1 FOR UPDATE");
      await waiter.query("BEGIN");
      const blocked = failureOf(waiter.query("SELECT id FROM probe_rows WHERE id = 1 FOR UPDATE"));
      const before = await snapshotUntil(
        (candidate) => candidate.waiting.has(String(waiter.threadId)),
        "the row wait",
      );
      expect(before.edges).toContainEqual([String(waiter.threadId), String(holder.threadId)]);

      probe.untrack(String(waiter.threadId));
      const after = await probe.snapshot();
      expect(after.waiting.has(String(waiter.threadId))).toBe(false);
      expect(after.edges.some((edge) => edge[0] === String(waiter.threadId))).toBe(false);

      // Untrack stops watching; it does not interrupt the statement.
      let done = false;
      void blocked.then(() => {
        done = true;
      });
      await delay(50);
      expect(done).toBe(false);

      await holder.query("COMMIT");
      expect(await blocked).toBeNull();
      await waiter.query("COMMIT");
      expect((await probe.snapshot()).waiting.size).toBe(0);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await waiter.query("ROLLBACK").catch(() => {});
      probe.untrack(String(holder.threadId));
      probe.untrack(String(waiter.threadId));
      await closeSessions(holder, waiter);
    }
  });

  test("drops the self-edge an INSERT-created lock reports", async () => {
    // Catches: trusting BLOCKING_THREAD_ID for an INSERT-created lock, which names the waiter
    // itself (spike S2): the probe would report a statement waiting on its own connection.
    const holder = await open();
    const waiter = await open();
    try {
      await probe.track(String(holder.threadId));
      await probe.track(String(waiter.threadId));
      await holder.query("BEGIN");
      await holder.query("INSERT INTO probe_dups (id, v) VALUES (10, 100)");
      await waiter.query("BEGIN");
      const blocked = failureOf(waiter.query("INSERT INTO probe_dups (id, v) VALUES (11, 100)"));

      const snapshot = await snapshotUntil(
        (candidate) => candidate.waiting.has(String(waiter.threadId)),
        "the duplicate-key wait",
      );
      expect(snapshot.edges).not.toContainEqual([String(waiter.threadId), String(waiter.threadId)]);

      await holder.query("ROLLBACK");
      expect(await blocked).toBeNull();
      await waiter.query("ROLLBACK");
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      await waiter.query("ROLLBACK").catch(() => {});
      probe.untrack(String(holder.threadId));
      probe.untrack(String(waiter.threadId));
      await closeSessions(holder, waiter);
    }
  });
});
