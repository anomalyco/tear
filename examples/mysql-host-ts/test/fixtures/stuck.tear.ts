/**
 * A step stuck on a row lock: one transaction holds a row and waits on nothing that will come,
 * while another connection waits on that row. With \`onStuck: "fail"\` there is no wall clock to
 * wait on: once every in-flight statement waits and nothing else can run, the settle fails as
 * \`no-quiet\`, naming the blocked statement. The token replays the stuck step.
 *
 * Runs from \`test/liveness.test.ts\`; \`fixtures\` is skipped by \`tear test\` discovery because this
 * file fails by design.
 */
import { mysqlServer } from "@anomaly/tear/host/db";
import { choice, host, test } from "@anomaly/tear/mbt";
import { createConnection, type Connection } from "mysql2/promise";

async function migrate({ url }: { url: string }): Promise<void> {
  const connection = await createConnection(url);
  try {
    await connection.query(
      "CREATE TABLE accounts (id VARCHAR(16) NOT NULL PRIMARY KEY, balance INT NOT NULL) ENGINE=InnoDB",
    );
  } finally {
    await connection.end();
  }
}

const db = mysqlServer({ setup: migrate });

interface App {
  trial: Awaited<ReturnType<typeof db.trial>>;
  holder: Connection;
  waiter: Connection;
}

const stuckHost = host<App, { op: "start" }, { ok: true }, number>({
  async open() {
    const trial = await db.trial({ gates: { onStuck: "fail", pollMs: 1 } });
    await trial.query("INSERT INTO accounts (id, balance) VALUES ('alice', 100)");
    return {
      trial,
      holder: await createConnection(trial.url),
      waiter: await createConnection(trial.url),
    };
  },
  async act(app) {
    await app.holder.beginTransaction();
    await app.holder.query("SELECT * FROM accounts WHERE id = 'alice' FOR UPDATE");
    // The waiter's promise never settles: its statement waits on the holder's row lock.
    app.waiter.query("SELECT * FROM accounts WHERE id = 'alice' FOR UPDATE").catch(() => {});
    await visible(app);
    return { ok: true };
  },
  async observe() {
    return 0;
  },
  async close(app) {
    // Tear the gates down first: the waiter is still blocked, and only then can the pool go.
    await app.trial.close();
    await app.holder.end().catch(() => {});
    await app.waiter.end().catch(() => {});
  },
  scheduler: (app) => app.trial.gates,
});

/** Waits until the server reports the row-lock wait, so the act returns with the waiter in flight. */
async function visible(app: App): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const result = await app.trial.query("SELECT COUNT(*) FROM performance_schema.data_lock_waits");
    if (Number(result.rows[0]?.[0] ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error("no lock wait became visible");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

export default test<{ op: "start" }, number, { app: typeof stuckHost }>({
  id: "mysql-stuck",
  description: "a blocked statement fails the step as no-quiet",
  maxSteps: 1,
  hosts: { app: stuckHost },
  state: () => 0,
  choices() {
    return [choice({ op: "start" })];
  },
  act(w) {
    w.hosts.app.send({ op: "start" });
  },
  check() {},
});
