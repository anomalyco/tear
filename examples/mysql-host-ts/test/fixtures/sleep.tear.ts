/**
 * An act that awaits a statement MySQL will not answer for 20 seconds: SELECT SLEEP(20). While
 * the act is pending, the host watches the gates for an outcome that can never settle; past the
 * I/O deadline (half the host call timeout) it fails the step as `no-quiet` naming the
 * statement, without waiting for the act's promise. The token replays the stuck step.
 *
 * Runs from `test/liveness.test.ts`; `fixtures` is skipped by `tear test` discovery because
 * this file fails by design.
 */
import { mysqlServer, type MysqlTrial } from "@anomaly/tear/host/db";
import { choice, host, test } from "@anomaly/tear/mbt";
import { createConnection, type Connection } from "mysql2/promise";

/** The owned server, kept warm across trials; no schema is needed to sleep. */
const db = mysqlServer();

interface App {
  trial: MysqlTrial;
  connection: Connection;
}

const sleepHost = host<App, { op: "sleep" }, { ok: true }, number>({
  async open() {
    const trial = await db.trial();
    return { trial, connection: await createConnection(trial.url) };
  },
  async act(app) {
    // Nothing ends this statement but time: no lock wait is reported, so only the I/O deadline
    // can name it before the host call timeout.
    await app.connection.query("SELECT SLEEP(20)");
    return { ok: true };
  },
  async observe() {
    return 0;
  },
  async close(app) {
    // Tear the gates down first, then drop the client whose statement is still in flight; the
    // act's own promise is the trial's teardown to settle.
    await app.trial.close();
    app.connection.destroy();
  },
  scheduler: (app) => app.trial.gates,
});

export default test<{ op: "sleep" }, number, { app: typeof sleepHost }>({
  id: "mysql-sleep",
  description: "a statement that never answers fails the step as no-quiet",
  maxSteps: 1,
  hosts: { app: sleepHost },
  state: () => 0,
  choices() {
    return [choice({ op: "sleep" })];
  },
  act(w) {
    w.hosts.app.send({ op: "sleep" });
  },
  check() {},
});
