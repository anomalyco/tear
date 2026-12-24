import { postgresServer, type PostgresTrial, type PostgresTrialTarget } from "@anomaly/tear/host/db";
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { Client, Pool, type PoolClient } from "pg";
import { bank, type Bank, type Withdrawal } from "./src/bank.ts";

const START = 100;
const ACCOUNT = "alice";

export interface Withdraw {
  op: "withdraw";
  amount: number;
}

type Act = { bank: Withdraw };

interface State {
  withdrawn: number;
}

export interface BankApp {
  readonly banks: readonly Bank[];
  readonly connections: readonly PoolClient[];
  readonly trial: PostgresTrial;
  readonly pool: Pool;
  readonly errors: Error[];
}

async function migrate({ url }: PostgresTrialTarget): Promise<void> {
  const connection = new Client({ connectionString: url });
  connection.on("error", () => {});
  try {
    await connection.connect();
    await connection.query("CREATE TABLE accounts (id VARCHAR(16) NOT NULL PRIMARY KEY, balance INT NOT NULL)");
  } finally {
    await connection.end();
  }
}

const database = postgresServer({
  setup: migrate,
  gates: { pollMs: 1, ioDeadlineMs: 5_000, deadlockGraceMs: 200 },
});

export const bankHost = host<BankApp, Withdraw, Withdrawal, number>({
  async open(context) {
    const trial = await database.trial();
    const pool = new Pool({ connectionString: trial.url, max: 2, idleTimeoutMillis: 0 });
    const connections: PoolClient[] = [];
    const errors: Error[] = [];
    pool.on("error", (error) => errors.push(error));
    try {
      await trial.query("INSERT INTO accounts (id, balance) VALUES ('" + ACCOUNT + "', " + START + ")");
      for (let actor = 0; actor < 2; actor++) {
        const connection = await pool.connect();
        connection.on("error", (error) => errors.push(error));
        connections.push(connection);
      }
      return {
        banks: connections.map((connection) => bank(connection, { lockRows: context.bug !== "double-spend" })),
        connections,
        trial,
        pool,
        errors,
      };
    } catch (error) {
      try {
        await trial.close();
      } finally {
        for (const connection of connections) connection.release(true);
        await pool.end().catch(() => {});
      }
      throw error;
    }
  },

  act(app, action) {
    if (app.errors.length > 0) throw app.errors[0];
    return app.banks[0]!.withdraw(ACCOUNT, action.amount);
  },

  round(app, actions) {
    if (app.errors.length > 0) throw app.errors[0];
    if (actions.length > app.banks.length) throw new Error("bank: too many concurrent withdrawals");
    return Promise.all(actions.map((action, actor) => app.banks[actor]!.withdraw(ACCOUNT, action.amount)));
  },

  async observe(app) {
    if (app.errors.length > 0) throw app.errors[0];
    const result = await app.trial.query("SELECT balance FROM accounts WHERE id = '" + ACCOUNT + "'");
    const balance = result.rows[0]?.[0];
    if (balance === undefined || balance === null) throw new Error("bank: alice is gone");
    return Number(balance);
  },

  async close(app) {
    try {
      await app.trial.close();
    } finally {
      for (const connection of app.connections) connection.release(true);
      await app.pool.end().catch(() => {});
    }
  },

  scheduler: (app) => app.trial.gates,
});

export default test<Act, State, { bank: typeof bankHost }>({
  id: "bank-postgres-host",
  description: "two withdrawals from one account through the PostgreSQL proxy",
  maxSteps: 4,
  concurrency: 2,
  bug: "double-spend",
  hosts: { bank: bankHost },
  state: () => ({ withdrawn: 0 }),
  choices() {
    return [
      choice<Act>({ bank: { op: "withdraw", amount: 60 } }, 3),
      choice<Act>({ bank: { op: "withdraw", amount: 30 } }, 2),
      choice<Act>({ bank: { op: "withdraw", amount: 80 } }),
    ];
  },
  act(world, action) {
    world.hosts.bank.send(action.bank);
  },
  reply(world, sent, reply) {
    const withdrawal = reply as Withdrawal;
    if (withdrawal.ok) world.state.withdrawn += sent.action.amount;
  },
  check(world) {
    const balance = world.snapshots.bank;
    expect(balance, "balance").toEqual(START - world.state.withdrawn);
    assert(balance >= 0, "no-overdraft", "alice holds " + balance + ": two withdrawals spent the same balance");
  },
});
