import { postgresServer, type PostgresTrial } from "@anomaly/tear/host/db";
import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { Client } from "pg";

async function migrate({ url }: { url: string }): Promise<void> {
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("CREATE TABLE accounts (id VARCHAR(16) PRIMARY KEY, balance INT NOT NULL)");
  } finally {
    await client.end();
  }
}

const database = postgresServer({ setup: migrate });

interface LockError {
  code?: string;
  message: string;
}

interface App {
  trial: PostgresTrial;
  holder: Client;
  waiter: Client;
  failure: LockError | null;
}

const timeoutHost = host<App, { op: "start" }, { ok: true }, LockError | null>({
  async open() {
    const trial = await database.trial({ gates: { pollMs: 1 } });
    await trial.query("INSERT INTO accounts (id, balance) VALUES ('alice', 100)");
    const holder = new Client({ connectionString: trial.url });
    const waiter = new Client({ connectionString: trial.url });
    holder.on("error", () => {});
    waiter.on("error", () => {});
    await holder.connect();
    await waiter.connect();
    return { trial, holder, waiter, failure: null };
  },
  async act(app) {
    await app.holder.query("BEGIN");
    await app.holder.query("SELECT * FROM accounts WHERE id = 'alice' FOR UPDATE");
    try {
      await app.waiter.query("SELECT * FROM accounts WHERE id = 'alice' FOR UPDATE");
    } catch (error) {
      const { code, message } = error as LockError;
      app.failure = { code, message };
    }
    return { ok: true };
  },
  async observe(app) {
    return app.failure;
  },
  async close(app) {
    await app.trial.close();
    await app.holder.end().catch(() => {});
    await app.waiter.end().catch(() => {});
  },
  scheduler: (app) => app.trial.gates,
});

export default test<{ op: "start" }, null, { app: typeof timeoutHost }>({
  id: "postgres-lock-timeout",
  description: "tear chooses a lock waiter and the app handles SQLSTATE 55P03",
  maxSteps: 1,
  hosts: { app: timeoutHost },
  state: () => null,
  choices() {
    return [choice({ op: "start" })];
  },
  act(world) {
    world.hosts.app.send({ op: "start" });
  },
  check(world) {
    if (world.step === 0) return;
    expect(world.snapshots.app, "lock-wait SQLSTATE").toMatch({ code: "55P03" });
    expect(world.events.some(({ name }) => name === "db.timeout"), "tear picked the timeout").toEqual(true);
  },
});
