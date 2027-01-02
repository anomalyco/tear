import { postgresServer, type PostgresTrial } from "@anomaly/tear/host/db";
import { choice, host, test } from "@anomaly/tear/mbt";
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

interface App {
  trial: PostgresTrial;
  holder: Client;
  waiter: Client;
}

const stuckHost = host<App, { op: "start" }, { ok: true }, number>({
  async open() {
    const trial = await database.trial({ gates: { onStuck: "fail", pollMs: 1 } });
    await trial.query("INSERT INTO accounts (id, balance) VALUES ('alice', 100)");
    const holder = new Client({ connectionString: trial.url });
    const waiter = new Client({ connectionString: trial.url });
    holder.on("error", () => {});
    waiter.on("error", () => {});
    await holder.connect();
    await waiter.connect();
    return { trial, holder, waiter };
  },
  async act(app) {
    await app.holder.query("BEGIN");
    await app.holder.query("SELECT * FROM accounts WHERE id = 'alice' FOR UPDATE");
    app.waiter.query("SELECT * FROM accounts WHERE id = 'alice' FOR UPDATE").catch(() => {});
    await visible(app);
    return { ok: true };
  },
  async observe() {
    return 0;
  },
  async close(app) {
    await app.trial.close();
    await app.holder.end().catch(() => {});
    await app.waiter.end().catch(() => {});
  },
  scheduler: (app) => app.trial.gates,
});

async function visible(app: App): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const result = await app.trial.query("SELECT COUNT(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock'");
    if (Number(result.rows[0]?.[0] ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error("no lock wait became visible");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

export default test<{ op: "start" }, number, { app: typeof stuckHost }>({
  id: "postgres-stuck",
  description: "a blocked statement fails the step as no-quiet",
  maxSteps: 1,
  hosts: { app: stuckHost },
  state: () => 0,
  choices() {
    return [choice({ op: "start" })];
  },
  act(world) {
    world.hosts.app.send({ op: "start" });
  },
  check() {},
});
