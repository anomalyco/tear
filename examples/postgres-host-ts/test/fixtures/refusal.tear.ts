import { postgresServer, type PostgresTrial } from "@anomaly/tear/host/db";
import { choice, host, test } from "@anomaly/tear/mbt";
import { Client } from "pg";

const database = postgresServer();
const refusalHost = host<PostgresTrial, { op: "copy" }, boolean, number>({
  open: () => database.trial(),
  async act(trial) {
    const client = new Client({ connectionString: trial.url });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query("COPY accounts FROM STDIN");
      return false;
    } catch (error) {
      if ((error as { code?: string }).code !== "0A000") throw error;
      return true;
    } finally {
      await client.end();
    }
  },
  observe: async () => 0,
  close: (trial) => trial.close(),
  scheduler: (trial) => trial.gates,
});

export default test<{ op: "copy" }, number, { app: typeof refusalHost }>({
  id: "postgres-refusal",
  maxSteps: 1,
  hosts: { app: refusalHost },
  state: () => 0,
  choices: () => [choice({ op: "copy" })],
  act(world) {
    world.hosts.app.send({ op: "copy" });
  },
  check() {},
});
