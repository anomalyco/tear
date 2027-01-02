import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { Client } from "pg";
import { connectPostgres, type PostgresClient } from "../../src/db/postgres/client.ts";
import {
  buildBind,
  buildClose,
  buildExecute,
  buildFlush,
  buildParse,
  buildPasswordMessage,
  buildQuery,
  buildSync,
  buildStartupMessage,
  buildTerminate,
  readAuthentication,
  readBackendKeyData,
  readCommandComplete,
  readDataRow,
  readErrorResponse,
  readParameterStatus,
  readReadyForQuery,
  readRowDescription,
  type BackendKey,
  type StartupParameter,
} from "../../src/db/postgres/protocol.ts";
import { PostgresProxyListener } from "../../src/db/postgres/proxy.ts";
import { PostgresServer, type PostgresServerTarget } from "../../src/db/postgres/server.ts";
import { postgresServer, type PostgresHost, type PostgresTrial } from "../../src/db/index.ts";

import { Wire } from "./wire.ts";

const POSTGRES = process.env["TEAR_POSTGRES"];
const describePostgres = POSTGRES ? describe : describe.skip;
const USER = "tear_app";
const DATABASE = "tear_trial";
const PASSWORD = "tear_test_secret";
// SSLRequest and GSSENCRequest wire bytes from the protocol fixtures.
const SSL_REQUEST = Buffer.from("0000000804d2162f", "hex");
const GSS_REQUEST = Buffer.from("0000000804d21630", "hex");

function startup(user = USER, database = DATABASE, extra: readonly StartupParameter[] = [], minor = 0): Buffer {
  return buildStartupMessage([["user", user], ["database", database], ...extra], { minor });
}

async function fatal(wire: Wire, code: string): Promise<string | undefined> {
  const { type, body } = await wire.next();
  expect(type).toBe("E");
  const fields = new Map(readErrorResponse(body).map(({ type, value }) => [type, value]));
  expect(fields.get("S")).toBe("FATAL");
  expect(fields.get("C")).toBe(code);
  expect(await wire.nextOrClose()).toBeNull();
  return fields.get("M");
}

async function login(wire: Wire, password = PASSWORD): Promise<{ key: BackendKey; parameters: Map<string, string> }> {
  const request = await wire.next();
  expect(request.type).toBe("R");
  expect(readAuthentication(request.body)).toBe(3);
  wire.send(buildPasswordMessage(password));

  const auth = await wire.next();
  expect(auth.type).toBe("R");
  expect(readAuthentication(auth.body)).toBe(0);

  const parameters = new Map<string, string>();
  let key: BackendKey | undefined;
  for (;;) {
    const { type, body } = await wire.next();
    switch (type) {
      case "S":
        parameters.set(...readParameterStatus(body));
        break;
      case "K":
        key = readBackendKeyData(body);
        break;
      case "Z":
        expect(readReadyForQuery(body)).toBe("I");
        if (key === undefined) throw new Error("no BackendKeyData");
        return { key, parameters };
      case "E":
        throw new Error(readErrorResponse(body).find(({ type }) => type === "M")?.value);
      default:
        throw new Error(`unexpected startup message ${type}`);
    }
  }
}

async function singleColumn(wire: Wire): Promise<string | null> {
  expect((await wire.next()).type).toBe("T");
  const row = await wire.next();
  expect(row.type).toBe("D");
  const [value] = readDataRow(row.body);
  expect((await wire.next()).type).toBe("C");
  const ready = await wire.next();
  expect(ready.type).toBe("Z");
  expect(readReadyForQuery(ready.body)).toBe("I");
  return value;
}

describePostgres("PostgreSQL ungated relay (requires TEAR_POSTGRES)", () => {
  let root: string | undefined;
  let server: PostgresServer;
  let target: PostgresServerTarget;
  let proxy: PostgresProxyListener;
  let port: number;
  let wire: Wire | undefined;

  async function openWire(): Promise<Wire> {
    wire = await Wire.connect(port);
    return wire;
  }

  async function withAdmin<T>(run: (admin: PostgresClient) => Promise<T>): Promise<T> {
    const admin = await connectPostgres({ socketPath: target.socketPath, database: DATABASE, user: target.user });
    try {
      return await run(admin);
    } finally {
      await admin.close();
    }
  }

  afterEach(() => {
    wire?.destroy();
    wire = undefined;
  });

  beforeAll(async () => {
    root = mkdtempSync("/tmp/tear-pg18-");
    server = new PostgresServer({ root });
    target = await server.start();
    console.info(`Owned PostgreSQL PID ${target.pid}, directory ${target.directory}`);
    await server.createAppRole(USER);
    await server.createTemplate(USER);
    await server.resetDatabase(DATABASE, USER);
    proxy = new PostgresProxyListener({ socketPath: target.socketPath, user: USER, database: DATABASE, password: PASSWORD });
    port = await proxy.listen();
  }, 30_000);

  afterAll(async () => {
    try {
      await proxy?.close();
    } finally {
      try {
        await server?.stop();
        if (target !== undefined) {
          expect(() => process.kill(target.pid, 0)).toThrow();
          expect(existsSync(target.directory)).toBe(false);
        }
      } finally {
        if (root !== undefined) rmSync(root, { recursive: true, force: true });
      }
    }
  });

  // Catches: a simple query is changed before it reaches PostgreSQL
  test("a default pg client connects and gets SELECT 1", async () => {
    const client = new Client({ host: "127.0.0.1", port, user: USER, database: DATABASE, password: PASSWORD });
    try {
      await client.connect();
      expect((await client.query("SELECT 1 AS value")).rows).toEqual([{ value: 1 }]);
    } finally {
      await client.end();
    }
  });

  // Catches: SSLRequest or GSSENCRequest gets an encryption reply instead of plaintext fallback
  test("refuses GSS and SSL, then accepts a plaintext startup", async () => {
    const client = await openWire();
    client.send(GSS_REQUEST);
    expect(await client.byte()).toBe(0x4e);
    client.send(SSL_REQUEST);
    expect(await client.byte()).toBe(0x4e);
    client.send(startup());
    await login(client);
    client.send(buildQuery("SELECT 1"));
    expect(await singleColumn(client)).toBe("1");
  });

  // Catches: a wrong password reaches the upstream server
  test("rejects a wrong password with 28P01 and closes", async () => {
    const client = await openWire();
    client.send(startup());
    expect(readAuthentication((await client.next()).body)).toBe(3);
    client.send(buildPasswordMessage("wrong_secret"));
    await fatal(client, "28P01");
  });

  // Catches: a different database is accepted or diagnosed as an upstream error
  test("rejects a different database with 3D000 and a tear message", async () => {
    const client = await openWire();
    client.send(startup(USER, "postgres"));
    expect(await fatal(client, "3D000")).toContain("tear:");
  });

  // Catches: a different role is accepted on the listener
  test("rejects a different role with 28000 and a tear message", async () => {
    const client = await openWire();
    client.send(startup(target.user));
    expect(await fatal(client, "28000")).toContain("tear:");
  });

  // Catches: real backend key leaks to the client
  test("sends a synthetic PID that differs from the real backend PID", async () => {
    const client = await openWire();
    client.send(startup());
    const { key } = await login(client);
    client.send(buildQuery("SELECT pg_backend_pid()"));
    const backendPid = Number(await singleColumn(client));
    expect(backendPid).toBeGreaterThan(0);
    expect(key.processId).toBeGreaterThanOrEqual(2 ** 30);
    expect(key.processId).not.toBe(backendPid);
  });

  // Catches: a partial startup header or Query frame is discarded
  test("accepts startup and query frames written one byte at a time", async () => {
    const client = await openWire();
    await client.sendBytes(startup());
    await login(client);
    await client.sendBytes(buildQuery("SELECT 42"));
    expect(await singleColumn(client)).toBe("42");
  });

  // Catches: the proxy holds the backend open after a client disconnect
  test("removes the backend when a client disconnects without Terminate", async () => {
    const client = await openWire();
    client.send(startup());
    await login(client);
    client.send(buildQuery("SELECT pg_backend_pid()"));
    const pid = Number(await singleColumn(client));

    await withAdmin(async (admin) => {
      const count = async () => {
        const [result] = await admin.query(`SELECT count(*) FROM pg_stat_activity WHERE pid = ${pid}`);
        return result?.rows[0][0];
      };
      expect(await count()).toBe("1");
      client.destroy();
      const deadline = performance.now() + 2_000;
      while (await count() === "1" && performance.now() < deadline) await Bun.sleep(5);
      expect(await count()).toBe("0");
    });
  });

  // Catches: a server FATAL is discarded on upstream close
  test("relays a FATAL and closes when the server terminates an idle backend", async () => {
    const client = await openWire();
    client.send(startup());
    await login(client);
    client.send(buildQuery("SELECT pg_backend_pid()"));
    const pid = Number(await singleColumn(client));
    await withAdmin(async (admin) => {
      const [result] = await admin.query(`SELECT pg_terminate_backend(${pid})`);
      expect(result?.rows).toEqual([["t"]]);
    });
    await fatal(client, "57P01");
  });

  // Catches: rows from a large result are lost in transit
  test("relays all 100,000 rows in order", async () => {
    const client = await openWire();
    client.send(startup());
    await login(client);
    client.send(buildQuery("SELECT i FROM generate_series(1, 100000) AS i"));
    expect((await client.next()).type).toBe("T");
    let rows = 0;
    let firstMismatch: number | undefined;
    for (;;) {
      const { type, body } = await client.next();
      if (type === "C") {
        expect(readCommandComplete(body)).toBe("SELECT 100000");
        break;
      }
      if (type !== "D") throw new Error(`unexpected message ${type}`);
      rows++;
      if (readDataRow(body)[0] !== String(rows)) firstMismatch ??= rows;
    }
    expect(rows).toBe(100_000);
    expect(firstMismatch).toBeUndefined();
    const ready = await client.next();
    expect(ready.type).toBe("Z");
    expect(readReadyForQuery(ready.body)).toBe("I");
  });

  // Catches: protocol 3.2 startup skips negotiation or forwards reserved _pq_. options
  test("negotiates protocol 3.2 down to 3.0 and reports unknown protocol options", async () => {
    const client = await openWire();
    client.send(startup(USER, DATABASE, [["_pq_.x", "1"]], 2));
    const response = await client.next();
    expect(response.type).toBe("v");
    // The full 3.0 version field and option list match the PostgreSQL 16.16 capture.
    expect(response.body.toString("hex")).toBe("00030000000000015f70715f2e7800");
    await login(client);
    client.send(buildQuery("SELECT 1"));
    expect(await singleColumn(client)).toBe("1");
  });

  // Catches: a nonfatal SQL error closes the connection or loses the failed transaction status
  test("relays notices and keeps the connection after a transaction error", async () => {
    const client = await openWire();
    client.send(startup());
    await login(client);
    client.send(buildQuery("BEGIN; DO $$ BEGIN RAISE NOTICE 'relay notice'; END $$"));
    expect((await client.next()).type).toBe("C");
    const notice = await client.next();
    expect(notice.type).toBe("N");
    expect(readErrorResponse(notice.body)).toContainEqual({ type: "M", value: "relay notice" });
    expect((await client.next()).type).toBe("C");
    expect(readReadyForQuery((await client.next()).body)).toBe("T");

    client.send(buildQuery("SELECT 1/0"));
    const error = await client.next();
    expect(error.type).toBe("E");
    expect(readErrorResponse(error.body)).toContainEqual({ type: "C", value: "22012" });
    expect(readReadyForQuery((await client.next()).body)).toBe("E");

    client.send(buildQuery("ROLLBACK; SELECT 42"));
    expect((await client.next()).type).toBe("C");
    expect(await singleColumn(client)).toBe("42");
  });

  // Catches: a malformed header leaves the connection open for later writes
  test("closes the connection after a ProtocolError", async () => {
    const client = await openWire();
    client.send(startup());
    await login(client);
    client.send(Buffer.from("5100000003", "hex"));
    await fatal(client, "08P01");
  });

  // Catches: watched startup options reach PostgreSQL or harmless options are lost
  test("forwards startup parameters and strips watched timeouts from options", async () => {
    const client = await openWire();
    client.send(startup(USER, DATABASE, [
      ["application_name", "relay-test"],
      ["client_encoding", "UTF8"],
      ["options", "-c lock_timeout=10s --statement-timeout=10s -cidle_session_timeout=10s -c search_path=public,\\ pg_catalog"],
    ]));
    const { parameters } = await login(client);
    expect(parameters.get("application_name")).toBe("relay-test");
    expect(parameters.get("client_encoding")).toBe("UTF8");
    client.send(buildQuery(`
      SELECT current_setting('lock_timeout') || '/' || current_setting('statement_timeout')
        || '/' || current_setting('idle_session_timeout') || '/' || current_setting('search_path')
    `));
    expect(await singleColumn(client)).toBe("0/0/0/public, pg_catalog");
  });

  // Catches: Terminate is ignored and the TCP connection stays open
  test("closes on Terminate", async () => {
    const client = await openWire();
    client.send(startup());
    await login(client);
    client.send(buildTerminate());
    expect(await client.nextOrClose()).toBeNull();
  });

  // Catches: a replication startup reaches the upstream server
  test("refuses a replication startup with a tear message", async () => {
    const client = await openWire();
    client.send(startup(USER, DATABASE, [["replication", "database"]]));
    expect(await fatal(client, "0A000")).toContain("tear:");
  });

  // Catches: Flush is silently forwarded or dropped while it is unsupported
  test("refuses a Flush message with a tear message", async () => {
    const client = await openWire();
    client.send(startup());
    await login(client);
    client.send(buildFlush());
    expect(await fatal(client, "0A000")).toContain("tear:");
  });

  /** A listener of the same server with a probe whose calls the test answers. */
  async function probedListener(options: { readonly startupDeadlineMs?: number } = {}) {
    const listener = new PostgresProxyListener({
      socketPath: target.socketPath,
      user: USER,
      database: DATABASE,
      password: PASSWORD,
      ...options,
    });
    const tracked: string[] = [];
    const untracked: string[] = [];
    let admit!: () => void;
    let release!: () => void;
    const admitted = new Promise<void>((resolve) => (admit = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    listener.beginTrial({
      probe: {
        track(serverId) {
          tracked.push(serverId);
          return admitted;
        },
        untrack(serverId) {
          untracked.push(serverId);
          return released;
        },
      },
    });
    return { listener, port: await listener.listen(), tracked, untracked, admit, release };
  }

  async function backendPid(client: Wire): Promise<string> {
    client.send(buildQuery("SELECT pg_backend_pid()"));
    return (await singleColumn(client))!;
  }

  // Catches: a session gets a statement while a cancel of an older registration can still arrive
  test("holds the first ReadyForQuery until the probe watches the backend", async () => {
    const { listener, port, tracked, admit, release } = await probedListener();
    const client = await Wire.connect(port);
    try {
      client.send(startup());
      expect((await client.next()).type).toBe("R");
      client.send(buildPasswordMessage(PASSWORD));
      let ready = false;
      const login = (async () => {
        while ((await client.next()).type !== "Z");
        ready = true;
      })();
      const deadline = performance.now() + 2_000;
      while (tracked.length === 0 && performance.now() < deadline) await Bun.sleep(5);
      await Bun.sleep(50);
      expect(ready).toBe(false);
      admit();
      await login;
      expect(tracked).toEqual([await backendPid(client)]);
    } finally {
      admit();
      release();
      client.destroy();
      await listener.close();
    }
  });

  // Catches: the trial ends while the probe still holds a backend of it
  test("ends a trial only after the probe let go of each backend, and then refuses connections", async () => {
    const { listener, port, untracked, admit, release } = await probedListener();
    const client = await Wire.connect(port);
    try {
      admit();
      client.send(startup());
      await login(client);
      const pid = await backendPid(client);
      let ended = false;
      const end = listener.endTrial().then(() => (ended = true));
      expect(await client.nextOrClose()).toBeNull();
      await Bun.sleep(50);
      expect(ended).toBe(false);
      expect(untracked).toEqual([pid]);
      release();
      await end;
      const refused = await Wire.connect(port);
      expect(await refused.nextOrClose()).toBeNull();
    } finally {
      release();
      client.destroy();
      await listener.close();
    }
  });

  // Catches: a backend whose cancel outcome is unknown gets another unit
  test("retire closes the connection of that backend and no other", async () => {
    const { listener, port, admit, release } = await probedListener();
    const [first, second] = [await Wire.connect(port), await Wire.connect(port)];
    try {
      admit();
      release();
      for (const client of [first, second]) {
        client.send(startup());
        await login(client);
      }
      listener.retire(await backendPid(first));
      expect(await first.nextOrClose()).toBeNull();
      expect(await backendPid(second)).toMatch(/^[0-9]+$/);
    } finally {
      first.destroy();
      second.destroy();
      await listener.close();
    }
  });

  // Catches: a client that never finishes the startup keeps its connection for ever
  test("ends a startup that passes its deadline, and no connection that finished one", async () => {
    const { listener, port, admit, release } = await probedListener({ startupDeadlineMs: 300 });
    const silent = await Wire.connect(port);
    const client = await Wire.connect(port);
    try {
      admit();
      release();
      client.send(startup());
      await login(client);
      await fatal(silent, "08006");
      await Bun.sleep(100);
      expect(await backendPid(client)).toMatch(/^[0-9]+$/);
    } finally {
      silent.destroy();
      client.destroy();
      await listener.close();
    }
  });

  // Catches: a client without the password makes the proxy buffer a message of any size
  test("refuses a PasswordMessage above 10,000 bytes before it arrives", async () => {
    const client = await openWire();
    client.send(startup());
    expect(readAuthentication((await client.next()).body)).toBe(3);
    const header = Buffer.from("p\0\0\0\0");
    header.writeInt32BE(10_001, 1);
    client.send(header);
    await fatal(client, "08P01");
  });
});

describePostgres("PostgreSQL pipelined relay (requires TEAR_POSTGRES)", () => {
  let host: PostgresHost;
  let trial: PostgresTrial;
  const wires: Wire[] = [];

  async function openTrialWire(url = trial.url): Promise<Wire> {
    const target = new URL(url);
    const wire = await Wire.connect(Number(target.port));
    wires.push(wire);
    wire.send(startup(decodeURIComponent(target.username), decodeURIComponent(target.pathname.slice(1))));
    await login(wire, decodeURIComponent(target.password));
    return wire;
  }

  async function response(wire: Wire) {
    const messages: Awaited<ReturnType<Wire["next"]>>[] = [];
    do {
      messages.push(await wire.next());
    } while (messages[messages.length - 1]!.type !== "Z");
    return messages;
  }

  function check(messages: Awaited<ReturnType<typeof response>>, types: string, status: "I" | "T" | "E" = "I", values?: string[]) {
    expect(messages.map((message) => message.type).join("")).toBe(types);
    expect(readReadyForQuery(messages[messages.length - 1]!.body)).toBe(status);
    if (values !== undefined) expect(messages.filter(({ type }) => type === "D").map(({ body }) => readDataRow(body)[0])).toEqual(values);
  }

  function extended(name: string, sql: string) {
    return Buffer.concat([buildParse(name, sql), buildBind("", name), buildExecute(""), buildSync()]);
  }

  async function until(predicate: () => boolean | Promise<boolean>) {
    const deadline = performance.now() + 2_000;
    while (!await predicate()) {
      if (performance.now() >= deadline) throw new Error("condition did not become true");
      await Bun.sleep(2);
    }
  }

  function events() {
    return trial.gates.takeEvents().filter(({ name }) => name === "db.release" || name === "db.done");
  }

  function checkEvents(count: number, errors: (string | undefined)[] = Array(count).fill(undefined)) {
    const observed = events();
    expect(observed.map(({ name }) => name)).toEqual(Array.from({ length: count }, () => ["db.release", "db.done"] as const).flat());
    expect(observed.filter(({ name }) => name === "db.done").map(({ data }) => data.error)).toEqual(errors);
    return observed.filter(({ name }) => name === "db.release").map(({ data }) => data.label);
  }

  async function pid(wire: Wire) {
    wire.send(buildQuery("SELECT pg_backend_pid()"));
    const messages = await response(wire);
    check(messages, "TDCZ");
    const value = Number(readDataRow(messages[1]!.body)[0]);
    events();
    return value;
  }

  beforeAll(() => {
    host = postgresServer({
      setup: async ({ url }) => {
        const setup = new Client({ connectionString: url });
        await setup.connect();
        try {
          await setup.query("CREATE TABLE accounts (id integer PRIMARY KEY, balance integer NOT NULL)");
          await setup.query("INSERT INTO accounts VALUES (1, 0)");
        } finally {
          await setup.end();
        }
      },
      gates: { quietWindowMs: 0, onStuck: "fail" },
    });
  });

  beforeEach(async () => {
    trial = await host.trial();
    trial.gates.resume();
  }, 30_000);

  afterEach(async () => {
    for (const wire of wires.splice(0)) wire.destroy();
    await trial?.close();
  });

  afterAll(async () => {
    await host?.close();
  });

  test("queues two extended batches from one write", async () => {
    const wire = await openTrialWire();
    const backend = await pid(wire);
    trial.gates.pause();
    wire.send(Buffer.concat([extended("first", "SELECT 11"), extended("second", "SELECT 22")]));
    await until(async () => (await trial.gates.settle()).pendingIo.length > 0);
    expect((await trial.gates.settle()).pendingIo).toHaveLength(1);
    expect((await trial.query(`SELECT state, query FROM pg_stat_activity WHERE pid = ${backend}`)).rows).toEqual([["idle", "SELECT pg_backend_pid()"]]);
    expect(events()).toEqual([]);
    trial.gates.resume();
    check(await response(wire), "12DCZ", "I", ["11"]);
    check(await response(wire), "12DCZ", "I", ["22"]);
    expect(checkEvents(2)).toEqual(["c1: SELECT", "c1: SELECT"]);
  });

  test("returns three simple queries and releases in wire order", async () => {
    const wire = await openTrialWire();
    wire.send(Buffer.concat([
      buildQuery("SELECT 11 AS result FROM accounts FOR UPDATE"),
      buildQuery("SELECT 22 AS result FROM accounts FOR SHARE"),
      buildQuery("SELECT 33 AS result FROM accounts FOR NO KEY UPDATE"),
    ]));
    for (const value of ["11", "22", "33"]) {
      const messages = await response(wire);
      check(messages, "TDCZ", "I", [value]);
      expect(readRowDescription(messages[0]!.body)).toEqual(["result"]);
      expect(readCommandComplete(messages[2]!.body)).toBe("SELECT 1");
    }
    expect(checkEvents(3)).toEqual([
      "c1: SELECT accounts FOR UPDATE", "c1: SELECT accounts FOR SHARE", "c1: SELECT accounts FOR NO KEY UPDATE",
    ]);
  });

  test.each(["first", "second"])("stops a batch at its first Execute error (%s command)", async (position) => {
    const priorSuccess = position === "second";
    const wire = await openTrialWire();
    wire.send(Buffer.concat([
      ...(priorSuccess ? [buildParse("ok", "SELECT 41"), buildBind("", "ok"), buildExecute("")] : []),
      buildParse("bad", "SELECT 1 / balance FROM accounts"), buildBind("", "bad"), buildExecute(""),
      buildParse("later", "SELECT 42"), buildBind("", "later"), buildExecute(""), buildSync(),
    ]));
    const messages = await response(wire);
    check(messages, priorSuccess ? "12DC12EZ" : "12EZ", "I", priorSuccess ? ["41"] : []);
    expect(readErrorResponse(messages.at(-2)!.body)).toContainEqual({ type: "C", value: "22012" });
    checkEvents(1, ["22012"]);
    wire.send(buildQuery("SELECT 43"));
    check(await response(wire), "TDCZ", "I", ["43"]);
    checkEvents(1);
  });

  test("keeps transaction error status until rollback", async () => {
    const wire = await openTrialWire();
    wire.send(Buffer.concat([buildQuery("BEGIN"), buildQuery("SELECT 1/0"), buildQuery("SELECT 42"), buildQuery("ROLLBACK")]));
    check(await response(wire), "CZ", "T");
    for (const code of ["22012", "25P02"]) {
      const messages = await response(wire);
      check(messages, "EZ", "E");
      expect(readErrorResponse(messages[0]!.body)).toContainEqual({ type: "C", value: code });
    }
    check(await response(wire), "CZ");
    checkEvents(4, [undefined, "22012", "25P02", undefined]);
  });

  test("fetches a portal one row at a time", async () => {
    const wire = await openTrialWire();
    wire.send(buildQuery("BEGIN"));
    check(await response(wire), "CZ", "T");
    wire.send(Buffer.concat([buildParse("rows", "SELECT i FROM generate_series(1, 3) i"), buildBind("items", "rows"), buildExecute("items", 1), buildSync()]));
    check(await response(wire), "12DsZ", "T", ["1"]);
    for (const value of ["2", "3"]) {
      wire.send(Buffer.concat([buildExecute("items", 1), buildSync()]));
      check(await response(wire), "DsZ", "T", [value]);
    }
    wire.send(Buffer.concat([buildExecute("items", 1), buildSync()]));
    check(await response(wire), "CZ", "T", []);
    wire.send(buildQuery("COMMIT"));
    check(await response(wire), "CZ");
    checkEvents(6);
  });

  test("holds Parse and Bind until Sync", async () => {
    const wire = await openTrialWire();
    const backend = await pid(wire);
    wire.send(Buffer.concat([buildParse("held", "SELECT 73"), buildBind("", "held")]));
    await Bun.sleep(30);
    expect(events()).toEqual([]);
    expect((await trial.query(`SELECT state, query FROM pg_stat_activity WHERE pid = ${backend}`)).rows).toEqual([["idle", "SELECT pg_backend_pid()"]]);
    wire.send(Buffer.concat([buildExecute(""), buildSync()]));
    check(await response(wire), "12DCZ", "I", ["73"]);
    expect(checkEvents(1)).toEqual(["c1: SELECT"]);
  });

  test("matches 40 mixed units through the admin listener for 20 chunk seeds", async () => {
    const script = Buffer.concat(Array.from({ length: 10 }, (_, index) => [
      buildQuery(`SELECT ${index} AS value`),
      extended(`s${index}`, `SELECT ${index + 100} AS value`),
      Buffer.concat([buildParse(`p${index}`, `SELECT ${index + 200}`), buildSync()]),
      Buffer.concat([buildClose("S", `p${index}`), buildSync()]),
    ]).flat());
    async function capture(wire: Wire) {
      const messages: { type: string; body: string }[] = [];
      for (let unit = 0; unit < 40; unit++) {
        for (const message of await response(wire)) messages.push({ type: message.type, body: message.body.toString("hex") });
      }
      return messages;
    }
    const direct = await openTrialWire(trial.adminUrl);
    const directResult = capture(direct);
    direct.send(script);
    const expected = await directResult;
    expect(expected.filter(({ type }) => type === "Z")).toHaveLength(40);
    expect(expected.filter(({ type }) => type === "D")).toHaveLength(20);
    for (let seed = 1; seed <= 20; seed++) {
      const gated = await openTrialWire();
      const result = capture(gated);
      let state = seed;
      for (let offset = 0; offset < script.length;) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const end = Math.min(script.length, offset + 1 + state % 191);
        gated.send(script.subarray(offset, end));
        offset = end;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(await result).toEqual(expected);
      const observed = events();
      expect(observed.map(({ name }) => name)).toEqual(Array.from({ length: 10 }, () => ["db.release", "db.done", "db.release", "db.done", "db.done", "db.done"] as const).flat());
      expect(observed.filter(({ name }) => name === "db.done").map(({ data }) => data.error)).toEqual(Array(40).fill(undefined));
      gated.destroy();
    }
  }, 30_000);

  test("closes the backend after a partial batch disconnect", async () => {
    const wire = await openTrialWire();
    const backend = await pid(wire);
    wire.send(buildParse("partial", "SELECT 1"));
    wire.destroy();
    await until(async () => (await trial.query(`SELECT count(*) FROM pg_stat_activity WHERE pid = ${backend}`)).rows[0]?.[0] === "0");
    expect(events()).toEqual([]);
    trial.gates.pause();
    await until(async () => (await trial.gates.settle()).pendingIo.length === 0);
    expect(events()).toEqual([]);
  });

  test("orders Close housekeeping before the next prepared execution", async () => {
    const wire = await openTrialWire();
    wire.send(Buffer.concat([buildParse("old", "SELECT 8"), buildParse("kept", "SELECT 9"), buildSync()]));
    check(await response(wire), "11Z");
    expect(events().map(({ name }) => name)).toEqual(["db.done"]);
    wire.send(Buffer.concat([buildClose("S", "old"), buildSync(), buildBind("", "kept"), buildExecute(""), buildSync()]));
    check(await response(wire), "3Z");
    check(await response(wire), "2DCZ", "I", ["9"]);
    const observed = events();
    expect(observed.map(({ name }) => name)).toEqual(["db.done", "db.release", "db.done"]);
    expect(observed[1]!.data.label).toBe("c1: SELECT");
    expect(observed.filter(({ name }) => name === "db.done").map(({ data }) => data.error)).toEqual([undefined, undefined]);
  });

  test("queues rollback behind a blocked extended unit", async () => {
    const holder = new Client({ connectionString: trial.adminUrl });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT * FROM accounts WHERE id = 1 FOR UPDATE");
      const wire = await openTrialWire();
      const backend = await pid(wire);
      wire.send(buildQuery("BEGIN"));
      check(await response(wire), "CZ", "T");
      checkEvents(1);
      wire.send(extended("locked", "SELECT balance FROM accounts WHERE id = 1 FOR UPDATE"));
      await until(async () => (await trial.query(`SELECT wait_event_type FROM pg_stat_activity WHERE pid = ${backend}`)).rows[0]?.[0] === "Lock");
      const before = events();
      expect(before.map(({ name }) => name)).toEqual(["db.release"]);
      trial.gates.pause();
      wire.send(buildQuery("ROLLBACK"));
      await Bun.sleep(30);
      expect(events()).toEqual([]);
      expect((await trial.gates.settle()).pendingIo).toEqual(["c1: SELECT accounts FOR UPDATE"]);
      expect((await trial.query(`SELECT query, wait_event_type FROM pg_stat_activity WHERE pid = ${backend}`)).rows).toEqual([["SELECT balance FROM accounts WHERE id = 1 FOR UPDATE", "Lock"]]);
      await holder.query("ROLLBACK");
      check(await response(wire), "12DCZ", "T", ["0"]);
      expect(events().map(({ name }) => name)).toEqual(["db.done"]);
      expect((await trial.gates.settle()).pendingIo).toEqual(["c1: ROLLBACK"]);
      trial.gates.resume();
      check(await response(wire), "CZ");
      expect(checkEvents(1)).toEqual(["c1: ROLLBACK"]);
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
  });
});
