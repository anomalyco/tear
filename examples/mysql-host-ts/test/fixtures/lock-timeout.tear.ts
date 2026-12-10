/**
 * A stuck pair with the default \`onStuck: "timeout"\`: every in-flight statement waits and nothing
 * else can run, so tear picks the waiter as the victim, kills its query, and the proxy rewrites
 * the server's 1317 into 1205 \`ER_LOCK_WAIT_TIMEOUT\`. The check asserts what the client saw.
 *
 * Runs from \`test/liveness.test.ts\`.
 */
import { mysqlServer } from "@anomaly/tear/host/db";
import { choice, expect, host, test } from "@anomaly/tear/mbt";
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

interface LockError {
  errno: number;
  code: string;
  message: string;
}

interface App {
  trial: Awaited<ReturnType<typeof db.trial>>;
  holder: Connection;
  waiter: Connection;
  /** What the waiting statement's promise rejected with; the check asserts it. */
  failure: LockError | null;
}

const timeoutHost = host<App, { op: "start" }, { ok: true }, LockError | null>({
  async open() {
    const trial = await db.trial({ gates: { pollMs: 1 } });
    await trial.query("INSERT INTO accounts (id, balance) VALUES ('alice', 100)");
    return {
      trial,
      holder: await createConnection(trial.url),
      waiter: await createConnection(trial.url),
      failure: null,
    };
  },
  async act(app) {
    await app.holder.beginTransaction();
    await app.holder.query("SELECT * FROM accounts WHERE id = 'alice' FOR UPDATE");
    try {
      await app.waiter.query("SELECT * FROM accounts WHERE id = 'alice' FOR UPDATE");
    } catch (error) {
      const { errno, code, message } = error as LockError;
      app.failure = { errno, code, message };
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
  id: "mysql-lock-timeout",
  description: "tear chooses a waiting statement as the lock-wait timeout",
  maxSteps: 1,
  hosts: { app: timeoutHost },
  state: () => null,
  choices() {
    return [choice({ op: "start" })];
  },
  act(w) {
    w.hosts.app.send({ op: "start" });
  },
  check(w) {
    if (w.step === 0) return;
    expect(w.snapshots.app, "lock-wait timeout").toEqual({
      errno: 1205,
      code: "ER_LOCK_WAIT_TIMEOUT",
      message: "Lock wait timeout exceeded; try restarting transaction",
    });
  },
});
