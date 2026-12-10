/**
 * Two withdrawals from one account on a real MySQL server, with tear choosing the order their
 * statements reach it. The app is an ordinary drizzle-orm pool on \`trial.url\`: nothing in it
 * knows about tear. The server is tear's own, and the proxy in front of it turns every statement
 * into a choice point on the \`db\` stream, so the \`double-spend\` bug (a plain SELECT lets both
 * transactions read 100, then both debit) is found under \`--schedule random\`, shrunk to one
 * concurrent step, and replayed exactly. With the default order the gates run the first
 * transaction to its COMMIT before the second reads, so only one withdrawal spends and the trial
 * passes.
 *
 *   TEAR_MYSQLD=~/mysql84/usr/sbin/mysqld LD_LIBRARY_PATH=~/mysql84/lib \
 *     tear test examples/mysql-host-ts/bank.tear.ts --plant-bug --schedule random
 */
import { mysqlServer, type MysqlTrial, type MysqlTrialTarget } from "@anomaly/tear/host/db";
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { createConnection, createPool, type Pool } from "mysql2/promise";
import { bank, type Bank, type Withdrawal } from "./src/bank.ts";

const START = 100;
const ACCOUNT = "alice";

/** One withdrawal the test may ask for. */
export interface Withdraw {
  op: "withdraw";
  amount: number;
}

/** The test's only action: a withdrawal from the bank. */
type Act = { bank: Withdraw };

/** How much the test saw withdrawn; the balance must be what is left of START. */
interface State {
  withdrawn: number;
}

/** The bank, its trial (for the gates) and the pool the app uses. */
export interface BankApp {
  readonly bank: Bank;
  readonly trial: MysqlTrial;
  readonly pool: Pool;
}

/** Builds the template database once per host process: every trial starts from this shape. */
async function migrate({ url }: MysqlTrialTarget): Promise<void> {
  const connection = await createConnection(url);
  try {
    await connection.query(
      "CREATE TABLE accounts (id VARCHAR(16) NOT NULL PRIMARY KEY, balance INT NOT NULL) ENGINE=InnoDB",
    );
  } finally {
    await connection.end();
  }
}

/** The owned server and its proxy, kept warm across trials. */
const db = mysqlServer({
  setup: migrate,
  gates: { pollMs: 1, ioDeadlineMs: 5_000, deadlockGraceMs: 200 },
});

export const bankHost = host<BankApp, Withdraw, Withdrawal, number>({
  async open(ctx) {
    // A fresh database cloned from the template, with alice seeded through the ungated connection.
    const trial = await db.trial();
    await trial.query("INSERT INTO accounts (id, balance) VALUES ('" + ACCOUNT + "', " + START + ")");

    // The app's own pool, pointed at the gated listener: no gates, no teardown, no knowing.
    const pool = createPool({
      uri: trial.url,
      connectionLimit: 4,
      maxIdle: 4,
      idleTimeout: 600_000,
      waitForConnections: true,
    });
    // Open the two connections a concurrent step uses before the gates see the pool: their
    // registration order (c1, c2) is then the same in every trial, and so is the free order.
    for (let i = 0; i < 2; i++) (await pool.getConnection()).release();

    return { bank: bank(pool, { lockRows: ctx.bug !== "double-spend" }), trial, pool };
  },

  act: (app, action) => app.bank.withdraw(ACCOUNT, action.amount),

  async observe(app) {
    const result = await app.trial.query(
      "SELECT balance FROM accounts WHERE id = '" + ACCOUNT + "'",
    );
    const balance = result.rows[0]?.[0];
    if (balance === undefined || balance === null) throw new Error("bank: alice is gone");
    return Number(balance);
  },

  async close(app) {
    // Tear aborts the gates on a no-quiet before this; closing the trial first still matters:
    // closing the proxy's client connections frees a statement the server may still be running,
    // so pool.end() below cannot queue its COM_QUIT behind a blocked statement.
    await app.trial.close();
    await app.pool.end().catch(() => {});
  },

  scheduler: (app) => app.trial.gates,
});

export default test<Act, State, { bank: typeof bankHost }>({
  id: "bank-mysql-host",
  description: "two withdrawals from one account through the MySQL proxy",
  maxSteps: 4,
  concurrency: 2,
  bug: "double-spend",
  hosts: { bank: bankHost },
  state: () => ({ withdrawn: 0 }),
  choices() {
    // 60 is likeliest: two of them spend more than the balance. A 30 can still overspend a
    // balance an earlier step left, so it comes next; 80 is the least interesting draw.
    return [
      choice<Act>({ bank: { op: "withdraw", amount: 60 } }, 3),
      choice<Act>({ bank: { op: "withdraw", amount: 30 } }, 2),
      choice<Act>({ bank: { op: "withdraw", amount: 80 } }),
    ];
  },
  act(w, a) {
    w.hosts.bank.send(a.bank);
  },
  reply(w, sent, reply) {
    const withdrawal = reply as Withdrawal;
    if (withdrawal.ok) w.state.withdrawn += sent.action.amount;
  },
  check(w) {
    const balance = w.snapshots.bank;
    expect(balance, "balance").toEqual(START - w.state.withdrawn);
    assert(balance >= 0, "no-overdraft", "alice holds " + balance + ": two withdrawals spent the same balance");
  },
});
