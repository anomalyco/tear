import { postgresServer, type PostgresTrial } from "@anomaly/tear/host/db";
import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { Client } from "pg";

const database = postgresServer();

interface App {
  trial: PostgresTrial;
  connection: Client;
}

const sleepHost = host<App, { op: "sleep" }, { ok: true }, number>({
  async open() {
    const trial = await database.trial();
    const connection = new Client({ connectionString: trial.url });
    connection.on("error", () => {});
    await connection.connect();
    return { trial, connection };
  },
  async act(app) {
    await app.connection.query("SELECT pg_sleep(0.1)");
    return { ok: true };
  },
  async observe() {
    return 0;
  },
  async close(app) {
    await app.trial.close();
    await app.connection.end().catch(() => {});
  },
  scheduler: (app) => app.trial.gates,
});

export default test<{ op: "sleep" }, number, { app: typeof sleepHost }>({
  id: "postgres-sleep",
  description: "a short busy statement finishes without a lock timeout",
  maxSteps: 1,
  hosts: { app: sleepHost },
  state: () => 0,
  choices() {
    return [choice({ op: "sleep" })];
  },
  act(world) {
    world.hosts.app.send({ op: "sleep" });
  },
  check(world) {
    if (world.step === 0) return;
    const events = world.events.map(({ name }) => name).filter((name) => name.startsWith("db."));
    expect(events, "busy without a lock wait").toEqual(["db.release", "db.done"]);
  },
});
