import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import type { RowDataPacket } from "mysql2";
import { createConnection, createPool, type Connection, type Pool } from "mysql2/promise";
import { DbGates, gateMysql2, type DbGateEvent } from "../src/db/index.ts";
import type { Schedule, ScheduleLog } from "../src/protocol.ts";
import { addressed } from "../src/schedule.ts";

/*
 * Every test here is a real mysql2 client against a real MySQL server, routed through `DbGates`
 * exactly as an app would route it: the gates decide which statement of two transactions reaches
 * the server next, and a statement the server blocks on a lock is reported to the gates instead of
 * hanging the trial. TEAR_MYSQL_URL points at a scratch database; without it the suite is skipped.
 */

const URL = process.env.TEAR_MYSQL_URL;
const FAST = { pollMs: 1, ioDeadlineMs: 3_000, deadlockGraceMs: 150 } as const;

let admin: Connection;
let nextTable = 0;

beforeAll(async () => {
  if (!URL) return;
  admin = await createConnection(URL);
  // A failed trial must not hold the suite on a metadata lock behind an open transaction.
  await admin.query("SET SESSION lock_wait_timeout = 5");
});

afterAll(async () => {
  await admin?.end();
});

/** One scratch InnoDB table of accounts, created and dropped by the test that uses it. */
class Accounts {
  readonly name: string;

  constructor() {
    this.name = `tear_gate_${process.pid}_${Date.now().toString(36)}_${++nextTable}`;
  }

  async create(): Promise<Accounts> {
    await admin.query(`DROP TABLE IF EXISTS \`${this.name}\``);
    await admin.query(
      `CREATE TABLE \`${this.name}\` (\`id\` VARCHAR(8) NOT NULL PRIMARY KEY, \`balance\` INT NOT NULL) ENGINE=InnoDB`,
    );
    return this;
  }

  async seed(rows: Readonly<Record<string, number>>): Promise<void> {
    const ids = Object.keys(rows);
    await admin.query(`DELETE FROM \`${this.name}\``);
    if (ids.length === 0) return;
    await admin.query(
      `INSERT INTO \`${this.name}\` (\`id\`, \`balance\`) VALUES ${ids.map(() => "(?, ?)").join(", ")}`,
      ids.flatMap((id) => [id, rows[id]!]),
    );
  }

  async read(): Promise<Record<string, number>> {
    const [rows] = await admin.query(`SELECT \`id\`, \`balance\` FROM \`${this.name}\``);
    const balances: Record<string, number> = {};
    for (const row of rows as RowDataPacket[]) balances[String(row.id)] = Number(row.balance);
    return balances;
  }

  async drop(): Promise<void> {
    await admin.query(`DROP TABLE IF EXISTS \`${this.name}\``);
  }
}

interface Trial {
  readonly balances: Record<string, number>;
  readonly outcomes: ReadonlyArray<"transferred" | "declined">;
  readonly trace: DbGateEvent[];
  readonly log: ScheduleLog;
  readonly settled: boolean;
}

/** A pool with its connections opened before the gates are attached, so a trial starts without a handshake. */
async function warmPool(limit: number, warm: number): Promise<Pool> {
  const pool = createPool({ uri: URL!, connectionLimit: limit, waitForConnections: true });
  const open = await Promise.all(Array.from({ length: warm }, () => pool.getConnection()));
  for (const connection of open) connection.release();
  return pool;
}

/**
 * A transfer that checks the balance and, when it is enough, debits the source and credits the
 * destination inside one transaction. Without the row lock the check and the debit are two
 * statements another transaction can slip between.
 */
async function transfer(
  pool: Pool,
  table: string,
  from: string,
  to: string,
  amount: number,
  forUpdate: boolean,
): Promise<"transferred" | "declined"> {
  const connection = await pool.getConnection();
  try {
    await connection.query("BEGIN");
    try {
      const [rows] = await connection.query(
        `SELECT \`balance\` FROM \`${table}\` WHERE \`id\` = ?${forUpdate ? " FOR UPDATE" : ""}`,
        [from],
      );
      const balance = Number((rows as RowDataPacket[])[0]?.balance ?? 0);
      if (balance < amount) {
        await connection.query("COMMIT");
        return "declined";
      }
      await connection.query(`UPDATE \`${table}\` SET \`balance\` = \`balance\` - ? WHERE \`id\` = ?`, [
        amount,
        from,
      ]);
      await connection.query(`UPDATE \`${table}\` SET \`balance\` = \`balance\` + ? WHERE \`id\` = ?`, [
        amount,
        to,
      ]);
      await connection.query("COMMIT");
      return "transferred";
    } catch (error) {
      await connection.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    connection.release();
  }
}

/** Two concurrent 60-unit transfers from A, one to B and one to C, scheduled by `schedule`. */
async function runTransfers(accounts: Accounts, schedule: Schedule | undefined, forUpdate: boolean): Promise<Trial> {
  await accounts.seed({ A: 100, B: 0, C: 0 });
  const pool = await warmPool(4, 2);
  const gates = new DbGates(FAST);
  gateMysql2(pool, gates);
  gates.begin(schedule);
  const app = Promise.all([
    transfer(pool, accounts.name, "A", "B", 60, forUpdate),
    transfer(pool, accounts.name, "A", "C", 60, forUpdate),
  ]);
  const settle = await gates.settle();
  const outcomes = await app;
  const trace = gates.takeEvents();
  const log = gates.log();
  gates.teardown();
  await pool.end();
  return { balances: await accounts.read(), outcomes, trace, log, settled: settle.settled };
}

describe.skipIf(!URL)("gateMysql2", () => {
  test(
    "a check-then-debit double spend is reachable by schedule and replays byte for byte",
    async () => {
      const accounts = await new Accounts().create();
      try {
        // Both transfers read 100 and both credit their destination: money the source never had.
        // Finding it needs a schedule that releases both reads before either write.
        let lost: Trial | null = null;
        for (let seed = 0n; seed < 128n && lost === null; seed++) {
          const trial = await runTransfers(accounts, { strategy: "random", seed }, false);
          expect(trial.settled).toBe(true);
          // Both transfers spent the same 60 units: the source went negative.
          if (trial.balances.A! < 0) lost = trial;
        }
        expect(lost).not.toBeNull();
        expect(lost!.balances).toEqual({ A: -20, B: 60, C: 60 });
        expect(lost!.outcomes).toEqual(["transferred", "transferred"]);
        expect(lost!.log.decisions.some((decision) => decision.pick !== 0)).toBe(true);

        // The recorded decisions reproduce the interleaving (and its lost money) exactly, twice.
        // The schedule is the sequence of releases; which of two statements in flight at once
        // the server answers first is the server's, so the traces are compared as event sets.
        const releases = (trace: readonly DbGateEvent[]) => trace.filter((event) => event.name === "db.release");
        const sorted = (trace: readonly DbGateEvent[]) =>
          [...trace].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        for (let replay = 0; replay < 2; replay++) {
          const again = await runTransfers(accounts, { replay: addressed(lost!.log) }, false);
          expect(releases(again.trace)).toEqual(releases(lost!.trace));
          expect(sorted(again.trace)).toEqual(sorted(lost!.trace));
          expect(again.log).toEqual(lost!.log);
          expect(again.balances).toEqual(lost!.balances);
          expect(again.outcomes).toEqual(lost!.outcomes);
        }

        // In the default order one transfer finishes before the other reads, so only one spends.
        const plain = await runTransfers(accounts, undefined, false);
        expect(plain.balances.A).toBe(40);
        expect(plain.balances.B! + plain.balances.C!).toBe(60);
        expect(plain.outcomes.filter((outcome) => outcome === "transferred")).toHaveLength(1);
        expect(plain.log.decisions.every((decision) => decision.pick === 0)).toBe(true);
      } finally {
        await accounts.drop();
      }
    },
    60_000,
  );

  test(
    "with FOR UPDATE the gates notice the blocked read and release the blocker's COMMIT",
    async () => {
      const accounts = await new Accounts().create();
      try {
        let waits = 0;
        for (let seed = 0n; seed < 30n; seed++) {
          const trial = await runTransfers(accounts, { strategy: "random", seed }, true);
          expect(trial.settled).toBe(true);
          // The second locking read sees 40 and declines: the balance never goes negative.
          const total = trial.balances.A! + trial.balances.B! + trial.balances.C!;
          expect(total).toBe(100);
          expect(trial.balances.A).toBe(40);
          expect(trial.balances.A!).toBeGreaterThanOrEqual(0);
          if (trial.trace.some((event) => event.name === "db.wait")) waits++;
        }
        expect(waits).toBeGreaterThan(0);
      } finally {
        await accounts.drop();
      }
    },
    60_000,
  );

  test(
    "a deadlock is broken by the server and never hangs the trial",
    async () => {
      const accounts = await new Accounts().create();
      try {
        const run = async (seed: bigint) => {
          await accounts.seed({ A: 1, B: 1 });
          const pool = await warmPool(4, 2);
          const gates = new DbGates(FAST);
          gateMysql2(pool, gates);
          gates.begin({ strategy: "random", seed });
          const errors: Array<Error & { code?: string; errno?: number }> = [];
          const work = async (first: string, second: string) => {
            const connection = await pool.getConnection();
            try {
              await connection.query("BEGIN");
              try {
                await connection.query(
                  `UPDATE \`${accounts.name}\` SET \`balance\` = \`balance\` + 1 WHERE \`id\` = ?`,
                  [first],
                );
                await connection.query(
                  `UPDATE \`${accounts.name}\` SET \`balance\` = \`balance\` + 1 WHERE \`id\` = ?`,
                  [second],
                );
                await connection.query("COMMIT");
              } catch (error) {
                errors.push(error as Error & { code?: string; errno?: number });
                await connection.query("ROLLBACK").catch(() => {});
              }
            } finally {
              connection.release();
            }
          };
          const app = Promise.all([work("A", "B"), work("B", "A")]);
          const settle = await gates.settle();
          await app;
          const trace = gates.takeEvents();
          gates.teardown();
          await pool.end();
          return { errors, trace, settled: settle.settled };
        };

        let found = 0;
        for (let seed = 0n; seed < 48n; seed++) {
          const trial = await run(seed);
          expect(trial.settled).toBe(true);
          if (trial.errors.length === 0) continue;
          found++;
          expect(trial.errors).toHaveLength(1);
          expect(trial.errors[0]!.code).toBe("ER_LOCK_DEADLOCK");
          expect(trial.errors[0]!.errno).toBe(1213);
          expect(trial.trace.some((event) => event.name === "db.timeout")).toBe(false);
        }
        expect(found).toBeGreaterThan(0);
      } finally {
        await accounts.drop();
      }
    },
    60_000,
  );

  test(
    "a statement stuck behind the app's own wait times out as a lock wait, transaction still open",
    async () => {
      const accounts = await new Accounts().create();
      try {
        await accounts.seed({ A: 1, B: 1 });
        // One warmed connection: the lock holder takes it, and its later statements are picked
        // before the other transaction's because connection ids order the default schedule.
        const pool = await warmPool(4, 1);
        const gates = new DbGates(FAST);
        gateMysql2(pool, gates);
        gates.begin(undefined);

        let releaseHolder: () => void = () => {};
        const hold = new Promise<void>((resolve) => {
          releaseHolder = resolve;
        });
        let timedOut:
          | (Error & { code?: string; errno?: number; sqlState?: string; sqlMessage?: string; sql?: string })
          | undefined;
        let laterWorked = false;

        const holder = (async () => {
          const connection = await pool.getConnection();
          try {
            await connection.query("BEGIN");
            await connection.query(
              `UPDATE \`${accounts.name}\` SET \`balance\` = \`balance\` + 1 WHERE \`id\` = 'A'`,
            );
            await hold;
            await connection.query("COMMIT");
          } finally {
            connection.release();
          }
        })();

        const blocked = (async () => {
          const connection = await pool.getConnection();
          try {
            await connection.query("BEGIN");
            try {
              await connection.query(
                `UPDATE \`${accounts.name}\` SET \`balance\` = \`balance\` + 1 WHERE \`id\` = 'A'`,
              );
              await connection.query("COMMIT");
            } catch (error) {
              timedOut = error as typeof timedOut;
              // The transaction is still open after KILL QUERY: this statement runs in it, and the
              // ROLLBACK takes it back, so B must be unchanged afterwards.
              await connection.query(
                `UPDATE \`${accounts.name}\` SET \`balance\` = \`balance\` + 5 WHERE \`id\` = 'B'`,
              );
              laterWorked = true;
              await connection.query("ROLLBACK");
            }
          } finally {
            connection.release();
          }
        })();

        // Nothing else can run: one transaction holds the lock and waits on the app, the other
        // waits on the server. The gates end this one as a lock-wait timeout rather than hanging.
        const settle = await gates.settle();
        expect(settle.settled).toBe(true);
        await blocked;

        expect(timedOut).toBeDefined();
        expect(timedOut!.code).toBe("ER_LOCK_WAIT_TIMEOUT");
        expect(timedOut!.errno).toBe(1205);
        expect(timedOut!.sqlState).toBe("HY000");
        expect(timedOut!.message).toBe("Lock wait timeout exceeded; try restarting transaction");
        expect(timedOut!.sqlMessage).toBe("Lock wait timeout exceeded; try restarting transaction");
        expect(timedOut!.sql).toContain("UPDATE");
        expect(laterWorked).toBe(true);
        expect((await accounts.read()).B).toBe(1);

        releaseHolder();
        await gates.settle();
        await holder;
        expect((await accounts.read()).A).toBe(2);

        const trace = gates.takeEvents();
        gates.teardown();
        await pool.end();
        expect(trace.some((event) => event.name === "db.timeout")).toBe(true);
      } finally {
        await accounts.drop();
      }
    },
    30_000,
  );

  test(
    "drizzle's transaction statements go through the gates on one connection",
    async () => {
      const accounts = await new Accounts().create();
      try {
        await accounts.seed({ A: 100 });
        const table = mysqlTable(accounts.name, {
          id: varchar("id", { length: 8 }).primaryKey(),
          balance: int("balance").notNull(),
        });
        const pool = await warmPool(4, 2);
        const gates = new DbGates(FAST);
        gateMysql2(pool, gates);
        const db = drizzle(pool);
        gates.begin(undefined);
        await db.transaction(async (tx) => {
          const rows = await tx.select().from(table).where(eq(table.id, "A"));
          await tx.update(table).set({ balance: rows[0]!.balance - 10 }).where(eq(table.id, "A"));
        });
        const settle = await gates.settle();
        const trace = gates.takeEvents();
        gates.teardown();
        await pool.end();

        expect(settle.settled).toBe(true);
        const released = trace.filter((event) => event.name === "db.release").map((event) => event.data);
        const labels = released.map((data) => data.label);
        expect(labels.some((label) => label.endsWith(": BEGIN"))).toBe(true);
        expect(labels.some((label) => label.includes(": SELECT "))).toBe(true);
        expect(labels.some((label) => label.includes(": UPDATE "))).toBe(true);
        expect(labels.some((label) => label.endsWith(": COMMIT"))).toBe(true);
        expect(new Set(released.map((data) => data.conn)).size).toBe(1);
        expect((await accounts.read()).A).toBe(90);
      } finally {
        await accounts.drop();
      }
    },
    30_000,
  );

  test(
    "a bare promise connection is gated too",
    async () => {
      const accounts = await new Accounts().create();
      try {
        await accounts.seed({ A: 70 });
        const connection = await createConnection(URL!);
        const gates = new DbGates(FAST);
        gateMysql2(connection, gates);
        gates.begin(undefined);
        const [rows] = await connection.query(`SELECT \`balance\` FROM \`${accounts.name}\` WHERE \`id\` = 'A'`);
        const settle = await gates.settle();
        const trace = gates.takeEvents();
        gates.teardown();
        await connection.end();

        expect(settle.settled).toBe(true);
        expect(Number((rows as RowDataPacket[])[0]!.balance)).toBe(70);
        const released = trace.filter((event) => event.name === "db.release").map((event) => event.data.label);
        expect(released).toEqual([`c1: SELECT ${accounts.name}`]);
      } finally {
        await accounts.drop();
      }
    },
    15_000,
  );

  test("pool.end() finishes after a teardown and with a statement parked by the gates", async () => {
    {
      const pool = await warmPool(4, 1);
      await pool.query("SELECT 1");
      const gates = new DbGates(FAST);
      gateMysql2(pool, gates);
      gates.begin(undefined);
      const pending = pool.query("SELECT 1").catch((error: unknown) => error);
      gates.teardown();
      expect(await pending).toBeInstanceOf(Error);
      await pool.end();
    }
    {
      const pool = await warmPool(4, 1);
      await pool.query("SELECT 1");
      const gates = new DbGates(FAST);
      gateMysql2(pool, gates);
      gates.begin(undefined);
      const parked = pool.query("SELECT 1").catch((error: unknown) => error);
      // Quit must not queue behind a statement the gates still hold: ending the connection fails it.
      await pool.end();
      expect(await parked).toBeInstanceOf(Error);
    }
  }, 15_000);
});