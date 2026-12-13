import { postgresServer, type PostgresTrial } from "@anomaly/tear/host/db";
import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { Client } from "pg";

async function migrate({ url }: { url: string }): Promise<void> {
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("CREATE TABLE items (id integer PRIMARY KEY, n integer NOT NULL)");
    await client.query("INSERT INTO items VALUES (1, 0), (2, 0)");
  } finally {
    await client.end();
  }
}

const database = postgresServer({ setup: migrate });

interface App {
  trial: PostgresTrial;
  first: Client;
  second: Client;
  firstFailure: string | null;
  secondFailure: string | null;
}

const deadlockHost = host<App, { op: "start" }, { ok: true }, { first: string | null; second: string | null }>({
  async open() {
    const trial = await database.trial({ gates: { onStuck: "fail" } });
    const first = new Client({ connectionString: trial.url });
    const second = new Client({ connectionString: trial.url });
    first.on("error", () => {});
    second.on("error", () => {});
    await first.connect();
    await second.connect();
    return { trial, first, second, firstFailure: null, secondFailure: null };
  },
  async act(app) {
    await app.first.query("BEGIN");
    await app.second.query("BEGIN");
    await app.first.query("SELECT id FROM items WHERE id = 1 FOR UPDATE");
    await app.second.query("SELECT id FROM items WHERE id = 2 FOR UPDATE");
    const firstRequest = app.first.query("SELECT id FROM items WHERE id = 2 FOR UPDATE").then(
      () => null,
      (error: { code?: string }) => error.code ?? "unknown",
    );
    const secondRequest = app.second.query("SELECT id FROM items WHERE id = 1 FOR UPDATE").then(
      () => null,
      (error: { code?: string }) => error.code ?? "unknown",
    );
    app.firstFailure = await firstRequest;
    app.secondFailure = await secondRequest;
    return { ok: true };
  },
  async observe(app) {
    return { first: app.firstFailure, second: app.secondFailure };
  },
  async close(app) {
    await app.trial.close();
    await app.first.end().catch(() => {});
    await app.second.end().catch(() => {});
  },
  scheduler: (app) => app.trial.gates,
});

export default test<{ op: "start" }, null, { app: typeof deadlockHost }>({
  id: "postgres-deadlock",
  description: "two open transactions form a deadlock handled as SQLSTATE 40P01",
  maxSteps: 1,
  hosts: { app: deadlockHost },
  state: () => null,
  choices() {
    return [choice({ op: "start" })];
  },
  act(world) {
    world.hosts.app.send({ op: "start" });
  },
  check(world) {
    if (world.step === 0) return;
    const result = world.snapshots.app;
    expect([result.first, result.second].sort(), "one deadlock victim").toEqual(["40P01", null]);
  },
});
