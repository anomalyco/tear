/**
 * Two withdrawals from one account on a real MySQL server, with tear choosing the order their
 * statements reach it: every gated statement is a choice point on the `db` stream, so the
 * `double-spend` bug (a plain SELECT lets both transactions read 100, then both debit) is
 * found under `--schedule random`, shrunk to one concurrent step, and replayed exactly. With the
 * default order the gates run the first transaction to its COMMIT before the second reads, so
 * only one withdrawal spends and the trial passes.
 *
 *   TEAR_MYSQL_URL=mysql://root:tear@127.0.0.1:3306/tear tear test examples/db-gates-ts/bank.tear.ts --plant-bug --schedule random
 */
import { DbGates, gateMysql2 } from "@anomaly/tear/host/db";
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { createConnection, createPool, type Connection, type Pool, type RowDataPacket } from "mysql2/promise";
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

/** The bank, its gates, and the ungated connection the test seeds and observes through. */
export interface BankApp {
  readonly bank: Bank;
  readonly gates: DbGates;
  readonly admin: Connection;
  readonly pool: Pool;
  readonly database: string;
}

/** A database of its own for every trial, so the SQL text (and the labels) never change. */
let trials = 0;

export const bankHost = host<BankApp, Withdraw, Withdrawal, number>({
  async open(ctx) {
    const url = process.env["TEAR_MYSQL_URL"];
    if (url === undefined || url === "") {
      throw new Error(
        "examples/db-gates-ts needs MySQL: start it, then set TEAR_MYSQL_URL to a URL such as mysql://root:tear@127.0.0.1:3306/tear",
      );
    }
    const database = `tear_bank_${process.pid}_${++trials}`;
    const admin = await createConnection(url);
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.query(`CREATE DATABASE \`${database}\``);
    await admin.query(
      `CREATE TABLE \`${database}\`.\`accounts\` (\`id\` VARCHAR(16) NOT NULL PRIMARY KEY, \`balance\` INT NOT NULL) ENGINE=InnoDB`,
    );
    await admin.query(`INSERT INTO \`${database}\`.\`accounts\` (\`id\`, \`balance\`) VALUES (?, ?)`, [ACCOUNT, START]);

    const pool = createPool({
      uri: url,
      database,
      connectionLimit: 4,
      maxIdle: 4,
      idleTimeout: 600_000,
      waitForConnections: true,
    });
    // Open the two connections a concurrent step uses before the gates see the pool: their
    // registration order (c1, c2) is then the same in every trial, and so is the free order.
    for (let i = 0; i < 2; i++) (await pool.getConnection()).release();

    const gates = new DbGates({ pollMs: 1, ioDeadlineMs: 5_000, deadlockGraceMs: 200 });
    gateMysql2(pool, gates);
    const app = { bank: bank(pool, { lockRows: ctx.bug !== "double-spend" }), gates, admin, pool, database };
    return app;
  },

  act: (app, action) => app.bank.withdraw(ACCOUNT, action.amount),

  async observe(app) {
    const [rows] = await app.admin.query(`SELECT \`balance\` FROM \`${app.database}\`.\`accounts\` WHERE \`id\` = ?`, [ACCOUNT]);
    const row = (rows as RowDataPacket[])[0];
    if (row === undefined) throw new Error("bank: alice is gone");
    return Number(row.balance);
  },

  async close(app) {
    await app.pool.end();
    await app.admin.query(`DROP DATABASE IF EXISTS \`${app.database}\``);
    await app.admin.end();
  },

  scheduler: (app) => app.gates,
});

export default test<Act, State, { bank: typeof bankHost }>({
  id: "bank-db-gates",
  description: "two withdrawals from one account on a real MySQL server",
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
    assert(balance >= 0, "no-overdraft", `alice holds ${balance}: two withdrawals spent the same balance`);
  },
});
