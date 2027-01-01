import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RowDataPacket } from "mysql2";
import { createConnection, type Connection } from "mysql2/promise";
import {
  acquireCacheLock,
  assertMysqldVersion,
  MysqlServer,
  pruneTemplateCache,
  resolveMysqld,
  type MysqlServerOptions,
  type MysqlSetupTarget,
  type SqlConnect,
  type SqlSession,
} from "../src/db/mysql/server.ts";

/*
 * The owned mysqld: binary resolution and its version gate, start/stop, the lock-probe self-check,
 * accounts, and the template/per-trial reset. Everything that needs a running server runs only
 * when TEAR_MYSQLD points at a MySQL 8.4.3+ mysqld (set LD_LIBRARY_PATH for the Oracle tarball).
 */

const MYSQLD = process.env["TEAR_MYSQLD"];
const describeMysql = MYSQLD === undefined || MYSQLD.length === 0 ? describe.skip : describe;
const TRIAL = "trial";

describe("mysqld version gate", () => {
  test("accepts 8.4.3 and newer", () => {
    expect(assertMysqldVersion("/x/mysqld  Ver 8.4.3 for Linux on x86_64 (MySQL Community Server - GPL)", "/x/mysqld")).toBe(
      "8.4.3",
    );
    expect(assertMysqldVersion("mysqld  Ver 8.4.13-0ubuntu0.24.04 for Linux on x86_64", "mysqld")).toBe("8.4.13");
    expect(assertMysqldVersion("mysqld  Ver 9.0.1 for Linux on x86_64", "mysqld")).toBe("9.0.1");
  });

  test("refuses servers before 8.4.3, naming the lock-table cost", () => {
    expect(() => assertMysqldVersion("mysqld  Ver 8.4.2 for Linux on x86_64", "mysqld")).toThrow(/8\.4\.3/);
    expect(() => assertMysqldVersion("mysqld  Ver 8.4.2 for Linux on x86_64", "mysqld")).toThrow(/data_lock_waits/);
    expect(() => assertMysqldVersion("mysqld  Ver 8.0.36 for Linux on x86_64", "mysqld")).toThrow(/data_lock_waits/);
  });

  test("refuses MariaDB", () => {
    expect(() => assertMysqldVersion("mariadbd  Ver 10.11.6-MariaDB for Linux on x86_64", "mariadbd")).toThrow(/MariaDB/);
  });

  test("names TEAR_MYSQLD when the configured binary is not executable", () => {
    expect(() => resolveMysqld("/nonexistent/tear/mysqld")).toThrow(/TEAR_MYSQLD/);
  });
});

function makeServer(options: Partial<MysqlServerOptions> = {}): MysqlServer {
  let server: MysqlServer | null = null;
  const connect: SqlConnect = async (database) => {
    if (server === null) throw new Error("server is not created yet");
    const connection = await createConnection({
      socketPath: server.socketPath,
      user: server.user,
      ...(database === undefined ? {} : { database }),
    });
    return sessionOf(connection);
  };
  server = new MysqlServer({ connect, ...options });
  return server;
}

function sessionOf(connection: Connection): SqlSession {
  return {
    async query(sql: string) {
      const [result] = await connection.query(sql);
      if (!Array.isArray(result)) return { rows: [] };
      const rows = (result as RowDataPacket[]).map((row) =>
        Object.values(row).map((value) => (value === null || value === undefined ? null : String(value))),
      );
      return { rows };
    },
    close: () => connection.end(),
  };
}

async function open(server: MysqlServer, database?: string): Promise<Connection> {
  return createConnection({
    socketPath: server.socketPath,
    user: server.user,
    ...(database === undefined ? {} : { database }),
  });
}

async function rows(connection: Connection, sql: string): Promise<string[][]> {
  const [result] = await connection.query(sql);
  if (!Array.isArray(result)) return [];
  return (result as RowDataPacket[]).map((row) =>
    Object.values(row).map((value) => (value === null || value === undefined ? "" : String(value))),
  );
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The app's migrations, run once by the server's setup callback with its own mysql2 connection. */
async function migrate({ socketPath, user, database }: MysqlSetupTarget): Promise<void> {
  const connection = await createConnection({ socketPath, user, database });
  try {
    await connection.query(
      "CREATE TABLE parents (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(32) NOT NULL) ENGINE=InnoDB",
    );
    await connection.query("INSERT INTO parents (name) VALUES ('a'), ('b'), ('c')");
    await connection.query(
      "CREATE TABLE children (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, parent_id INT NOT NULL, note VARCHAR(32) NOT NULL, " +
        "CONSTRAINT children_parent FOREIGN KEY (parent_id) REFERENCES parents (id) ON DELETE CASCADE ON UPDATE CASCADE) ENGINE=InnoDB",
    );
    await connection.query("INSERT INTO children (parent_id, note) VALUES (1, 'one'), (1, 'two'), (2, 'three')");
    // A counter with a gap: max(id) is 4, but the template's next value is 101.
    await connection.query(
      "CREATE TABLE tickets (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, label VARCHAR(32) NOT NULL) ENGINE=InnoDB AUTO_INCREMENT=100",
    );
    await connection.query("INSERT INTO tickets (id, label) VALUES (100, 'gone')");
    await connection.query("DELETE FROM tickets WHERE id = 100");
    await connection.query("INSERT INTO tickets (id, label) VALUES (3, 'kept'), (4, 'kept2')");
    await connection.query(
      "CREATE TABLE audit (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, note VARCHAR(64) NOT NULL) ENGINE=InnoDB",
    );
    await connection.query(
      "CREATE TRIGGER parents_touch AFTER UPDATE ON parents FOR EACH ROW INSERT INTO audit (note) VALUES (NEW.name)",
    );
    // A trigger on INSERT: recreating the template must copy parents without firing it.
    await connection.query(
      "CREATE TRIGGER parents_audit AFTER INSERT ON parents FOR EACH ROW INSERT INTO audit (note) VALUES (NEW.name)",
    );
    // A child whose FK the engine changes without a counted write of its own.
    await connection.query(
      "CREATE TABLE gifts (id INT NOT NULL PRIMARY KEY, parent_id INT NULL, note VARCHAR(16) NOT NULL, " +
        "CONSTRAINT gifts_parent FOREIGN KEY (parent_id) REFERENCES parents (id) ON DELETE SET NULL ON UPDATE SET NULL) ENGINE=InnoDB",
    );
    await connection.query("INSERT INTO gifts (id, parent_id, note) VALUES (10, 1, 'one'), (11, 2, 'two')");
    await connection.query(
      "CREATE VIEW parent_counts AS SELECT parent_id, COUNT(*) AS n FROM children GROUP BY parent_id",
    );
  } finally {
    await connection.end();
  }
}

interface State {
  readonly parents: string[][];
  readonly children: string[][];
  readonly tickets: string[][];
  readonly audit: string[][];
  readonly gifts: string[][];
  readonly counts: string[][];
}

async function stateOf(server: MysqlServer, database: string): Promise<State> {
  const connection = await open(server, database);
  try {
    return {
      parents: await rows(connection, "SELECT id, name FROM parents ORDER BY id"),
      children: await rows(connection, "SELECT id, parent_id, note FROM children ORDER BY id"),
      tickets: await rows(connection, "SELECT id, label FROM tickets ORDER BY id"),
      audit: await rows(connection, "SELECT id, note FROM audit ORDER BY id"),
      gifts: await rows(connection, "SELECT id, parent_id, note FROM gifts ORDER BY id"),
      counts: await rows(connection, "SELECT parent_id, n FROM parent_counts ORDER BY parent_id"),
    };
  } finally {
    await connection.end();
  }
}

async function nextId(server: MysqlServer, database: string, sql: string): Promise<number> {
  const connection = await open(server, database);
  try {
    await connection.query(sql);
    const [[row]] = await connection.query<RowDataPacket[]>("SELECT LAST_INSERT_ID() AS id");
    return Number(row!.id);
  } finally {
    await connection.end();
  }
}

async function dirtyCount(server: MysqlServer, database: string): Promise<number> {
  const connection = await open(server);
  try {
    const [[row]] = await connection.query<RowDataPacket[]>(
      "SELECT COUNT(*) AS n FROM performance_schema.table_io_waits_summary_by_table WHERE OBJECT_SCHEMA = ? AND COUNT_WRITE > 0",
      [database],
    );
    return Number(row!.n);
  } finally {
    await connection.end();
  }
}

test("takes a cache lock whose dead holder left it behind", async () => {
  // Catches: a lock with no holder pid that is only cleared after a timeout longer than the first
  // open deadline, so a killed builder wedges every retry for minutes.
  const root = mkdtempSync(path.join(tmpdir(), "tear-cache-lock-"));
  try {
    const lock = path.join(root, "v8-4-13-000000000000000000000000.lock");
    mkdirSync(lock, { mode: 0o700 });
    const dead = Bun.spawn({ cmd: [process.execPath, "-e", ""], stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await dead.exited;
    writeFileSync(path.join(lock, "pid"), String(dead.pid));

    const started = performance.now();
    const release = await acquireCacheLock(lock);
    try {
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(readFileSync(path.join(lock, "pid"), "utf8").trim()).toBe(String(process.pid));
    } finally {
      release();
    }
    expect(existsSync(lock)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the template cache keeps only its most recent entries", () => {
  // Catches: never pruning finished entries, so every migration change leaves a ~234 MiB datadir
  // in tmpfs for good. An entry another builder holds the lock for is kept.
  const root = mkdtempSync(path.join(tmpdir(), "tear-cache-prune-"));
  try {
    const templates = path.join(root, "templates");
    mkdirSync(templates, { mode: 0o700 });
    const names: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const name = "v8-4-13-" + String(index).padStart(24, "0");
      const directory = path.join(templates, name);
      mkdirSync(directory);
      writeFileSync(path.join(directory, "ready"), "");
      const time = new Date(1_000_000 + index * 1_000);
      utimesSync(directory, time, time);
      names.push(name);
    }
    // The oldest is locked by a live builder (this process), so it must survive.
    const locked = path.join(templates, names[0]! + ".lock");
    mkdirSync(locked);
    writeFileSync(path.join(locked, "pid"), String(process.pid));

    expect(pruneTemplateCache(templates, 2).sort()).toEqual([names[1]!, names[2]!].sort());
    expect(readdirSync(templates).filter((name) => !name.endsWith(".lock")).sort()).toEqual(
      [names[0]!, names[3]!, names[4]!].sort(),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describeMysql("owned mysqld", () => {
  test("starts, serves, creates an empty-password account, and stops", async () => {
    const server = makeServer();
    const previous = {
      tear: process.env["TEAR_MYSQLD_PROBE"],
      preload: process.env["LD_PRELOAD"],
    };
    process.env["TEAR_MYSQLD_PROBE"] = "1";
    process.env["LD_PRELOAD"] = "/nonexistent/tear-probe.so";
    const started = performance.now();
    try {
      await server.start();
    } finally {
      if (previous.tear === undefined) delete process.env["TEAR_MYSQLD_PROBE"];
      else process.env["TEAR_MYSQLD_PROBE"] = previous.tear;
      if (previous.preload === undefined) delete process.env["LD_PRELOAD"];
      else process.env["LD_PRELOAD"] = previous.preload;
    }
    const startMs = performance.now() - started;

    expect(server.version).toMatch(/^8\./);
    expect(existsSync(server.socketPath)).toBe(true);
    const directory = path.dirname(server.socketPath);

    const session = await server.connect();
    const settings = await session.query("SELECT @@skip_networking, @@max_connections");
    const row = settings.rows[0]!;
    expect(row[0]).toBe("1");
    expect(row[1]).toBe("48");
    await session.close();

    await server.ensureUser("app");
    const app = await createConnection({ socketPath: server.socketPath, user: "app" });
    const [who] = await app.query<RowDataPacket[]>("SELECT CURRENT_USER() AS user");
    expect(String(who[0]!.user)).toBe("app@localhost");
    await app.end();

    const pid = server.pid!;
    const childEnvironment = readFileSync("/proc/" + pid + "/environ", "utf8").split("\0");
    expect(childEnvironment.some((entry) => entry.startsWith("TEAR_"))).toBe(false);
    expect(childEnvironment.some((entry) => entry.startsWith("LD_PRELOAD="))).toBe(false);
    if (process.env["LD_LIBRARY_PATH"] !== undefined) {
      expect(childEnvironment).toContain("LD_LIBRARY_PATH=" + process.env["LD_LIBRARY_PATH"]);
    }

    await server.start(); // idempotent: the running server is reused, not restarted
    expect(server.pid).toBe(pid);

    const stopped = performance.now();
    await server.stop();
    const stopMs = performance.now() - stopped;
    expect(alive(pid)).toBe(false);
    expect(existsSync(directory)).toBe(false);
    console.log(`mysql-server: start ${startMs.toFixed(0)} ms, stop ${stopMs.toFixed(0)} ms`);
  }, 120_000);

  test("keeps its tmpfs root private, tightens an old shared mode, and refuses a symlink", async () => {
    // Catches: mkdir with the default mode (0755 under /dev/shm, socket reachable by other local
    // users), leaving an older tear's 0755 root reachable (or refusing it, stranding the upgrade),
    // and trusting a symlink already in place.
    const root = mkdtempSync(path.join(tmpdir(), "tear-mysql-private-"));
    const uid = typeof process.getuid === "function" ? process.getuid() : "user";
    const base = path.join(root, "tear-mysql-" + uid);
    try {
      const server = makeServer({ root });
      await server.start();
      try {
        expect(statSync(base).mode & 0o777).toBe(0o700);
        expect(statSync(path.dirname(server.socketPath)).mode & 0o777).toBe(0o700);
      } finally {
        await server.stop();
      }

      chmodSync(base, 0o755);
      const upgraded = makeServer({ root });
      await upgraded.start();
      try {
        expect(statSync(base).mode & 0o777).toBe(0o700);
      } finally {
        await upgraded.stop();
      }

      rmSync(base, { recursive: true, force: true });
      symlinkSync(root, base);
      const hijacked = makeServer({ root });
      await expect(hijacked.start()).rejects.toThrow(/symbolic link/);
      await hijacked.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  test("refuses file import and export (secure-file-priv=NULL, not empty)", async () => {
    // Catches: --secure-file-priv= (empty) disables the restriction, letting LOAD_FILE read and
    // INTO OUTFILE write any file the server's uid can.
    const server = makeServer();
    await server.start();
    try {
      const session = await server.connect();
      try {
        const loaded = await session.query("SELECT LOAD_FILE('/etc/hostname')");
        expect(loaded.rows[0]?.[0] ?? null).toBeNull();
      } finally {
        await session.close();
      }
      const outfile = path.join(path.dirname(server.socketPath), "outfile-probe.txt");
      const connection = await open(server);
      try {
        let failure: { errno?: number; message?: string } | null = null;
        try {
          await connection.query("SELECT 'x' INTO OUTFILE " + "'" + outfile.replaceAll("'", "''") + "'");
        } catch (error) {
          failure = error as { errno?: number; message?: string };
        }
        expect(failure?.errno).toBe(1290);
        expect(String(failure?.message)).toMatch(/secure-file-priv/);
      } finally {
        await connection.end();
      }
      expect(existsSync(outfile)).toBe(false);
    } finally {
      await server.stop();
    }
  }, 120_000);

  test("a host process that exits leaves no run directory and no mysqld", async () => {
    // Catches: an exit handler that only SIGTERMs mysqld and never removes the ~234 MiB datadir,
    // leaving it in /dev/shm until a later launch swept it.
    const root = mkdtempSync(path.join(tmpdir(), "tear-mysql-exit-"));
    const moduleUrl = new URL("../src/db/mysql/server.ts", import.meta.url).href;
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const script = `
import path from "node:path";
import { MysqlServer } from ${JSON.stringify(moduleUrl)};
const server = new MysqlServer({ root: ${JSON.stringify(root)} });
await server.start();
console.log("RESULT " + JSON.stringify({ pid: server.pid, directory: path.dirname(server.socketPath) }));
process.exit(0);
`;
    try {
      const child = Bun.spawn({
        cmd: [process.execPath, "-e", script],
        cwd,
        env: { ...process.env, TEAR_MYSQLD: MYSQLD! },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(await child.exited).toBe(0);
      expect(stderr).toBe("");
      const parsed = JSON.parse(stdout.slice(stdout.indexOf("RESULT ") + "RESULT ".length).trim()) as {
        pid: number;
        directory: string;
      };
      expect(existsSync(parsed.directory)).toBe(false);
      const deadline = Date.now() + 5_000;
      while (alive(parsed.pid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(alive(parsed.pid)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a host process that exits during setup leaves no run directory", async () => {
    // Catches: installing the exit cleanup only after launch finishes. A host that exits during the
    // 1–120 s launch window (setup, migrations, the template restart) would leak its whole datadir.
    const root = mkdtempSync(path.join(tmpdir(), "tear-mysql-exit-setup-"));
    const moduleUrl = new URL("../src/db/mysql/server.ts", import.meta.url).href;
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const script = `
import { MysqlServer } from ${JSON.stringify(moduleUrl)};
const server = new MysqlServer({ root: ${JSON.stringify(root)}, setup: async () => process.exit(0) });
await server.start();
`;
    try {
      const child = Bun.spawn({
        cmd: [process.execPath, "-e", script],
        cwd,
        env: { ...process.env, TEAR_MYSQLD: MYSQLD! },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(await child.exited).toBe(0);
      const uid = typeof process.getuid === "function" ? process.getuid() : "user";
      const base = path.join(root, "tear-mysql-" + uid);
      expect(readdirSync(base).filter((name) => name.startsWith("run-"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a failed template save does not signal the reaped server pid", async () => {
    // Catches: launch's error path calling endProcess(directory, child.pid) after the template's
    // server was stopped and reaped: the kernel may have reused that pid for another process.
    const root = mkdtempSync(path.join(tmpdir(), "tear-mysql-reaped-"));
    const templates = path.join(
      root,
      "tear-mysql-" + (typeof process.getuid === "function" ? process.getuid() : "user"),
      "templates",
    );
    const server = makeServer({
      root,
      templateKey: "reaped-pid",
      async setup({ socketPath, user, database }) {
        const connection = await createConnection({ socketPath, user, database });
        try {
          await connection.query("CREATE TABLE items (id INT PRIMARY KEY)");
        } finally {
          await connection.end();
        }
        // Make the template save fail after its server was stopped and reaped, as a full tmpfs
        // would: saveTemplateCache lists the templates directory before it copies anything.
        rmSync(templates, { recursive: true, force: true });
      },
    });
    const originalKill = process.kill;
    const isAlive = (pid: number): boolean => {
      try {
        originalKill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const signals: Array<{ pid: number; alive: boolean }> = [];
    process.kill = ((pid: number, signal?: string | number): boolean => {
      if (signal !== undefined && signal !== 0 && signal !== "0") {
        const live = isAlive(pid);
        signals.push({ pid, alive: live });
        // The kernel answers ESRCH for a dead pid; never let the planted bug signal a recycled one.
        if (!live) throw new Error("ESRCH");
      }
      return (originalKill as (pid: number, signal?: string | number) => boolean)(pid, signal);
    }) as typeof process.kill;
    const listeners = process.listenerCount("exit");
    try {
      await expect(server.start()).rejects.toThrow(/templates/);
    } finally {
      process.kill = originalKill;
    }
    expect(signals.filter((call) => !call.alive)).toEqual([]);
    expect(process.listenerCount("exit")).toBe(listeners);
    expect(readdirSync(path.dirname(templates)).filter((name) => name.startsWith("run-"))).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  test("a failed launch keeps its exit cleanup until the server is stopped", async () => {
    // Catches: removing the exit and signal handlers before endProcess finished. A host process
    // that exits while the failed launch's mysqld is being stopped would leak the run directory.
    const root = mkdtempSync(path.join(tmpdir(), "tear-mysql-order-"));
    const server = makeServer({ root, mysqldArgs: ["--performance_schema=OFF"] });
    const originalKill = process.kill;
    const listenerCounts: number[] = [];
    process.kill = ((pid: number, signal?: string | number): boolean => {
      if (signal !== undefined && signal !== 0 && signal !== "0") listenerCounts.push(process.listenerCount("exit"));
      return (originalKill as (pid: number, signal?: string | number) => boolean)(pid, signal);
    }) as typeof process.kill;
    const baseline = process.listenerCount("exit");
    try {
      await expect(server.start()).rejects.toThrow(/performance_schema/);
    } finally {
      process.kill = originalKill;
    }
    expect(listenerCounts.length).toBeGreaterThan(0);
    expect(listenerCounts.every((count) => count > baseline)).toBe(true);
    expect(process.listenerCount("exit")).toBe(baseline);
    const base = path.join(
      root,
      "tear-mysql-" + (typeof process.getuid === "function" ? process.getuid() : "user"),
    );
    expect(readdirSync(base).filter((name) => name.startsWith("run-"))).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  }, 120_000);

  test("a launch sweeps a crashed host's run directory and stops its mysqld", async () => {
    // Catches: leaving a datadir under a live mysqld (the sweep removed it without stopping the
    // server), or never finding the server because only /proc was consulted.
    const root = mkdtempSync(path.join(tmpdir(), "tear-mysql-sweep-"));
    const moduleUrl = new URL("../src/db/mysql/server.ts", import.meta.url).href;
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const script = `
import path from "node:path";
import { MysqlServer } from ${JSON.stringify(moduleUrl)};
const server = new MysqlServer({ root: ${JSON.stringify(root)} });
await server.start();
const payload = "RESULT " + JSON.stringify({ pid: server.pid, directory: path.dirname(server.socketPath) }) + "\\n";
process.stdout.write(payload, () => process.kill(process.pid, "SIGKILL"));
`;
    try {
      const child = Bun.spawn({
        cmd: [process.execPath, "-e", script],
        cwd,
        env: { ...process.env, TEAR_MYSQLD: MYSQLD! },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      await child.exited;
      const crashed = JSON.parse(stdout.slice(stdout.indexOf("RESULT ") + "RESULT ".length).trim()) as {
        pid: number;
        directory: string;
      };
      expect(alive(crashed.pid)).toBe(true); // the crashed host killed nothing
      expect(existsSync(crashed.directory)).toBe(true);

      const server = makeServer({ root });
      await server.start();
      try {
        expect(existsSync(crashed.directory)).toBe(false);
        expect(alive(crashed.pid)).toBe(false);
      } finally {
        await server.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  test("a templateKey runs setup once across host processes that start together", async () => {
    // Catches: a templateKey that is ignored (each host process re-runs the migrations) and a cache
    // without a cross-process lock (two processes build the same key at once).
    const root = mkdtempSync(path.join(tmpdir(), "tear-mysql-cache-"));
    const log = path.join(root, "setup.log");
    const moduleUrl = new URL("../src/db/mysql/server.ts", import.meta.url).href;
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const script = `
import { appendFileSync } from "node:fs";
import { createConnection } from "mysql2/promise";
import { MysqlServer } from ${JSON.stringify(moduleUrl)};
const server = new MysqlServer({
  root: ${JSON.stringify(root)},
  templateKey: "migrations-v1",
  async setup({ socketPath, user, database }) {
    appendFileSync(${JSON.stringify(log)}, "setup\\n");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const connection = await createConnection({ socketPath, user, database });
    await connection.query("CREATE TABLE items (id INT PRIMARY KEY, name VARCHAR(16) NOT NULL)");
    await connection.query("INSERT INTO items VALUES (1, 'a')");
    await connection.end();
  },
});
await server.start();
const session = await server.connect(server.templateDatabase);
const result = await session.query("SELECT COUNT(*) FROM items");
await session.close();
console.log("RESULT " + JSON.stringify({ rows: result.rows[0][0], socket: server.socketPath }));
await server.stop();
`;
    const spawn = () =>
      Bun.spawn({
        cmd: [process.execPath, "-e", script],
        cwd,
        env: { ...process.env, TEAR_MYSQLD: MYSQLD! },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    try {
      const children = [spawn(), spawn()];
      const results = await Promise.all(
        children.map(async (child) => {
          const [stdout, stderr] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          return { code: await child.exited, stdout, stderr };
        }),
      );
      for (const result of results) {
        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        const parsed = JSON.parse(result.stdout.slice(result.stdout.indexOf("RESULT ") + "RESULT ".length).trim()) as {
          rows: string;
          socket: string;
        };
        expect(parsed.rows).toBe("1");
      }
      expect(results[0]!.stdout).not.toBe(results[1]!.stdout);
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);

  test("creates the configured app user before setup runs", async () => {
    // Catches: running setup first, so mysqlServer({ user: "app", setup }) fails with
    // ER_ACCESS_DENIED because 'app'@'localhost' does not exist yet.
    const seen: { who: string | null } = { who: null };
    const server = new MysqlServer({
      user: "app",
      setup: async (target) => {
        const connection = await createConnection({
          socketPath: target.socketPath,
          user: target.user,
          database: target.database,
        });
        try {
          const [[row]] = await connection.query<RowDataPacket[]>("SELECT CURRENT_USER() AS user");
          seen.who = String(row!.user);
        } finally {
          await connection.end();
        }
      },
    });
    await server.start();
    try {
      expect(seen.who).toBe("app@localhost");
      await server.resetDatabase(TRIAL);
      const connection = await open(server, TRIAL);
      try {
        const [[row]] = await connection.query<RowDataPacket[]>("SELECT CURRENT_USER() AS user");
        expect(String(row!.user)).toBe("app@localhost");
      } finally {
        await connection.end();
      }
    } finally {
      await server.stop();
    }
  }, 120_000);

  test("resolves a symlinked mysqld before deriving its basedir", () => {
    // Catches: deriving basedir from the symlink itself (Homebrew's /opt/homebrew/bin/mysqld), so
    // no error-message or share directory is found next to the real binary.
    const real = resolveMysqld(MYSQLD!);
    const directory = mkdtempSync(path.join(tmpdir(), "tear-mysqld-link-"));
    try {
      const link = path.join(directory, "mysqld");
      symlinkSync(real.binary, link);
      const resolved = resolveMysqld(link);
      expect(resolved.binary).toBe(real.binary);
      expect(resolved.basedir).toBe(real.basedir);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("capturing a template's counters does not fire its triggers", async () => {
    // Catches: reading AUTO_INCREMENT with a probe INSERT. It fires the template's AFTER INSERT
    // triggers, and a trigger writing to a MyISAM table survives the rollback, so the template
    // keeps a row the setup never inserted.
    const server = makeServer({
      async setup({ socketPath, user, database }) {
        const connection = await createConnection({ socketPath, user, database });
        try {
          await connection.query(
            "CREATE TABLE parents (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(16) NOT NULL DEFAULT '') ENGINE=InnoDB",
          );
          await connection.query(
            "CREATE TABLE ledger (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, note VARCHAR(16) NOT NULL) ENGINE=MyISAM",
          );
          await connection.query(
            "CREATE TRIGGER parents_ledger AFTER INSERT ON parents FOR EACH ROW INSERT INTO ledger (note) VALUES (NEW.name)",
          );
        } finally {
          await connection.end();
        }
      },
    });
    await server.start();
    try {
      await server.resetDatabase(TRIAL);
      const connection = await open(server, TRIAL);
      try {
        expect(await rows(connection, "SELECT COUNT(*) FROM ledger")).toEqual([["0"]]);
      } finally {
        await connection.end();
      }
    } finally {
      await server.stop();
    }
  }, 120_000);

  test("self-check refuses a server whose wait tables cannot see the proxy's threads", async () => {
    const off = makeServer({ mysqldArgs: ["--performance_schema=OFF"] });
    await expect(off.start()).rejects.toThrow(/performance_schema/);
    await off.stop();

    const small = makeServer({ mysqldArgs: ["--performance_schema_max_thread_instances=32"] });
    await expect(small.start()).rejects.toThrow(/performance_schema_max_thread_instances/);
    await small.stop();
  }, 120_000);

  test("kills other connections to the trial database before resetting", async () => {
    const server = makeServer({ setup: migrate });
    await server.start();
    try {
      await server.resetDatabase(TRIAL);
      const holder = await open(server, TRIAL);
      await holder.query("START TRANSACTION");
      await holder.query("SELECT * FROM parents FOR UPDATE");
      const started = performance.now();
      await server.resetDatabase(TRIAL);
      console.log(`mysql-server: reset with a lock holder ${(performance.now() - started).toFixed(0)} ms`);
      await expect(holder.query("SELECT 1")).rejects.toBeDefined();
      await holder.end().catch(() => {});
    } finally {
      await server.stop();
    }
  }, 120_000);

  test("retires a finished trial's sessions and waits until their waits are gone", async () => {
    // Catches: closing a trial's sockets and returning. A thread blocked in a lock wait can outlive
    // its socket, and the next trial would see its lock and report a wait that trial never made.
    // The barrier kills each session by id and waits for performance_schema to stop listing it.
    const server = makeServer({ setup: migrate });
    await server.start();
    try {
      await server.resetDatabase(TRIAL);
      const holder = await open(server, TRIAL);
      const waiter = await open(server, TRIAL);
      try {
        await holder.query("START TRANSACTION");
        await holder.query("SELECT * FROM parents WHERE id = 1 FOR UPDATE");
        const blocked = waiter.query("SELECT * FROM parents WHERE id = 1 FOR UPDATE").catch(() => {});
        const deadline = Date.now() + 5_000;
        for (;;) {
          const [[row]] = await holder.query<RowDataPacket[]>(
            "SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits",
          );
          if (Number(row!.n) > 0) break;
          if (Date.now() > deadline) throw new Error("no lock wait became visible");
          await new Promise((resolve) => setTimeout(resolve, 2));
        }

        await server.retireSessions([waiter.threadId]);
        const [[alive]] = await holder.query<RowDataPacket[]>(
          "SELECT COUNT(*) AS n FROM performance_schema.threads WHERE PROCESSLIST_ID = ?",
          [waiter.threadId],
        );
        expect(Number(alive!.n)).toBe(0);
        const [[waiting]] = await holder.query<RowDataPacket[]>(
          "SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits",
        );
        expect(Number(waiting!.n)).toBe(0);
        await blocked;

        // Retiring an id the server already forgot is a no-op, not an error.
        await server.retireSessions([waiter.threadId]);
      } finally {
        await holder.end().catch(() => {});
        await waiter.end().catch(() => {});
      }
    } finally {
      await server.stop();
    }
  }, 120_000);

  test("two host processes each own their server without colliding", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "tear-mysql-two-"));
    const moduleUrl = new URL("../src/db/mysql/server.ts", import.meta.url).href;
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const script = `
import { createConnection } from "mysql2/promise";
import { MysqlServer } from ${JSON.stringify(moduleUrl)};
let server;
const connect = async (database) => {
  const connection = await createConnection({ socketPath: server.socketPath, user: server.user, ...(database === undefined ? {} : { database }) });
  return {
    async query(sql) {
      const [result] = await connection.query(sql);
      if (!Array.isArray(result)) return { rows: [] };
      return { rows: result.map((row) => Object.values(row).map((value) => (value === null || value === undefined ? null : String(value)))) };
    },
    close: () => connection.end(),
  };
};
server = new MysqlServer({
  connect,
  root: ${JSON.stringify(root)},
  setup: async ({ socketPath, user, database }) => {
    const connection = await createConnection({ socketPath, user, database });
    await connection.query("CREATE TABLE items (id INT PRIMARY KEY, name VARCHAR(16) NOT NULL)");
    await connection.query("INSERT INTO items VALUES (1, 'a'), (2, 'b')");
    await connection.end();
  },
});
await server.start();
await server.resetDatabase("app");
const check = await createConnection({ socketPath: server.socketPath, user: server.user, database: "app" });
const [rows] = await check.query("SELECT COUNT(*) AS n FROM items");
await check.end();
const socket = server.socketPath;
await server.stop();
console.log("RESULT " + JSON.stringify({ rows: rows[0].n, socket }));
`;

    const env = { ...process.env, TEAR_MYSQLD: MYSQLD! };
    const spawn = () =>
      Bun.spawn({
        cmd: [process.execPath, "-e", script],
        cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    const collect = async (child: ReturnType<typeof spawn>) => {
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code: await child.exited, stdout, stderr };
    };

    try {
      const first = spawn();
      const second = spawn();
      const [a, b] = await Promise.all([collect(first), collect(second)]);
      expect(a.code).toBe(0);
      expect(a.stderr).toBe("");
      expect(b.code).toBe(0);
      expect(b.stderr).toBe("");
      const parse = (text: string) => JSON.parse(text.slice(text.indexOf("RESULT ") + "RESULT ".length).trim()) as {
        rows: number;
        socket: string;
      };
      const left = parse(a.stdout);
      const right = parse(b.stdout);
      expect(left.rows).toBe(2);
      expect(right.rows).toBe(2);
      expect(left.socket).not.toBe(right.socket);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  describe("template reset", () => {
    let server: MysqlServer;
    let template: State;

    beforeAll(async () => {
      server = makeServer({ setup: migrate });
      const started = performance.now();
      await server.start();
      console.log(`mysql-server: template server start ${(performance.now() - started).toFixed(0)} ms`);
      template = await stateOf(server, server.templateDatabase);
    });

    afterAll(async () => {
      await server?.stop();
    });

    test("rebuilds a trial database, then resets dirty tables over several trials", async () => {
      const firstStarted = performance.now();
      await server.resetDatabase(TRIAL);
      console.log(`mysql-server: first reset (rebuild) ${(performance.now() - firstStarted).toFixed(0)} ms`);
      expect(await stateOf(server, TRIAL)).toEqual(template);
      expect(await dirtyCount(server, TRIAL)).toBe(0);
      expect(await nextId(server, TRIAL, "INSERT INTO tickets (label) VALUES ('probe')")).toBe(101);
      expect(await nextId(server, TRIAL, "INSERT INTO parents (name) VALUES ('probe')")).toBe(4);

      const timings: number[] = [];
      for (let trial = 0; trial < 3; trial += 1) {
        const connection = await open(server, TRIAL);
        await connection.query("INSERT INTO parents (name) VALUES (?)", [`added-${trial}`]);
        await connection.query("DELETE FROM parents WHERE id = 1"); // cascades into children, uncounted
        await connection.query("UPDATE parents SET name = 'changed' WHERE id = 2"); // fires the audit trigger
        await connection.query("INSERT INTO tickets (label) VALUES ('spent')");
        // No direct write to children: only the cascade from the parent delete changes them.
        await connection.end();

        const started = performance.now();
        await server.resetDatabase(TRIAL);
        const ms = performance.now() - started;
        timings.push(ms);

        expect(await stateOf(server, TRIAL)).toEqual(template);
        expect(await dirtyCount(server, TRIAL)).toBe(0);
        expect(await nextId(server, TRIAL, "INSERT INTO tickets (label) VALUES ('probe')")).toBe(101);
        expect(await nextId(server, TRIAL, "INSERT INTO parents (name) VALUES ('probe')")).toBe(4);
      }
      console.log(
        `mysql-server: dirty resets ${timings.map((ms) => ms.toFixed(0)).join(", ")} ms (mean ${(
          timings.reduce((sum, ms) => sum + ms, 0) / timings.length
        ).toFixed(0)} ms)`,
      );
    }, 120_000);

    test("restores child rows an ON DELETE/UPDATE SET NULL foreign key changed", async () => {
      // Catches: following only CASCADE edges in the dirty-table closure. InnoDB applies SET NULL
      // inside the storage engine, so P_S counts no write on gifts and only the parent looks dirty.
      await server.resetDatabase(TRIAL);
      const connection = await open(server, TRIAL);
      try {
        await connection.query("DELETE FROM parents WHERE id = 1"); // gifts(10).parent_id becomes NULL
        await connection.query("UPDATE parents SET id = 42 WHERE id = 2"); // gifts(11).parent_id becomes NULL
      } finally {
        await connection.end();
      }
      expect((await stateOf(server, TRIAL)).gifts).toEqual([
        ["10", "", "one"],
        ["11", "", "two"],
      ]);

      await server.resetDatabase(TRIAL);
      expect(await stateOf(server, TRIAL)).toEqual(template);
    }, 120_000);

    test("rebuilds after the trial changed the table set", async () => {
      await server.resetDatabase(TRIAL);
      const connection = await open(server, TRIAL);
      await connection.query("CREATE TABLE extra (id INT PRIMARY KEY) ENGINE=InnoDB");
      await connection.query("INSERT INTO extra VALUES (1)");
      await connection.query("DROP TABLE children");
      await connection.query("DROP VIEW parent_counts");
      await connection.end();

      const started = performance.now();
      await server.resetDatabase(TRIAL);
      console.log(`mysql-server: reset after DDL (rebuild) ${(performance.now() - started).toFixed(0)} ms`);

      expect(await stateOf(server, TRIAL)).toEqual(template);
      const check = await open(server, TRIAL);
      try {
        const tables = (await rows(check, "SHOW FULL TABLES")).map((row) => row[0]!);
        expect(tables).not.toContain("extra");
        expect(tables).toContain("children");
        expect(tables).toContain("parent_counts");
        const create = (await rows(check, "SHOW CREATE TABLE children"))[0]![1]!;
        expect(create).toContain("FOREIGN KEY");
        const triggers = await rows(
          check,
          "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = 'trial'",
        );
        expect(triggers.map((row) => row[0])).toEqual(["parents_audit", "parents_touch"]);
      } finally {
        await check.end();
      }
      expect(await nextId(server, TRIAL, "INSERT INTO tickets (label) VALUES ('probe')")).toBe(101);
    }, 120_000);
  });
});