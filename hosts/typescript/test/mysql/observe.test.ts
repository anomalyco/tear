/**
 * A read-only hook that reads through the app's own gated pool: every model's `observe` does.
 * It runs only when TEAR_MYSQLD points at a MySQL 8.4.3+ mysqld; otherwise it is skipped.
 */
import { afterAll, describe, expect, test } from "bun:test";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { host, serveTestsOn, type Test } from "../../src/index.ts";
import { mysqlServer, type MysqlHost, type MysqlTrial } from "../../src/db/mysql/host.ts";
import { act, check, close, fromLines, open, replies, settle, turn } from "../wire.ts";

const MYSQLD = process.env["TEAR_MYSQLD"];
const describeMysql = MYSQLD === undefined || MYSQLD.length === 0 ? describe.skip : describe;

/** The app: the trial's gates drive its pool, and `observe` reads through that same pool. */
interface App {
  readonly trial: MysqlTrial;
  readonly pool: Pool;
}

const db: MysqlHost = mysqlServer({
  setup: async ({ url }) => {
    const connection = await mysql.createConnection(url);
    try {
      await connection.query(
        "CREATE TABLE notes (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, body VARCHAR(32) NOT NULL) ENGINE=InnoDB",
      );
    } finally {
      await connection.end();
    }
  },
});

afterAll(async () => {
  await db.close();
});

async function run(tests: readonly Test<any, any, any>[], lines: readonly string[]) {
  const frames: string[] = [];
  await serveTestsOn(tests, fromLines(lines), (frame) => frames.push(frame));
  return replies(frames);
}

describeMysql("observe over the gated MySQL pool", () => {
  test("open, act, turn, settle and check read through trial.url without hanging", async () => {
    // Catches: pausing the gates before observeHosts/checkOn. The hook's SELECT then stays
    // parked, so `open` hangs to the host call timeout (120 s) and every later step the same.
    let app: App | null = null;
    const appHost = host<App, string, number, { count: number }>({
      async open() {
        const trial = await db.trial();
        const pool = mysql.createPool(trial.url);
        // Warm the one connection the step uses, so its name (c1) is the same in every trial.
        (await pool.getConnection()).release();
        app = { trial, pool };
        return app;
      },
      async act(a, action) {
        await a.pool.query("INSERT INTO notes (body) VALUES (?)", [action]);
        return action.length;
      },
      async observe(a) {
        const [rows] = await a.pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM notes");
        return { count: Number(rows[0]?.n ?? 0) };
      },
      scheduler: (a) => a.trial.gates,
      async close(a) {
        await a.trial.close();
        await a.pool.end().catch(() => {});
      },
    });
    const t: Test<string, undefined, { app: typeof appHost }> = {
      kind: "tear-test",
      id: "observe-mysql",
      hosts: { app: appHost },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
      async check(w) {
        const [rows] = await app!.pool.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM notes");
        expect(Number(rows[0]!.n)).toBe(w.step);
      },
    };
    const running = run([t], [open(1), act(2, "hello"), turn(3), settle(4), check(5), close(6)]);
    const got = await Promise.race([
      running,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000)),
    ]);
    if (got === null) {
      // The bug: a hook's read stayed parked. Release it so the trial can end, then fail.
      (app as App | null)?.trial.gates.abort();
      await running;
    }
    expect(got).not.toBeNull();
    expect(got![0]).toMatchObject({ id: 1, ok: true });
    expect(got![1]).toMatchObject({ id: 2, ok: true, result: 5 });
    expect(got![3]).toMatchObject({ id: 4, ok: true, result: { count: 1 } });
    expect(got![4]).toMatchObject({ id: 5, ok: true });
    const settled = got![3] as unknown as { decisions: { db: { decisions: unknown[] } } };
    // The hook's reads are released in default order and never logged as the step's decisions.
    expect(settled.decisions.db.decisions).toEqual([]);
  }, 180_000);
});
