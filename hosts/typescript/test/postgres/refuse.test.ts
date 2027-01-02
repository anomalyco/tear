import { afterAll, describe, expect, test } from "bun:test";
import { Client } from "pg";
import { postgresServer, type PostgresHost } from "../../src/db/index.ts";
import {
  buildFlush,
  buildParse,
  buildPasswordMessage,
  buildQuery,
  buildReadyForQuery,
  buildStartupMessage,
  buildSync,
  readErrorResponse,
} from "../../src/db/postgres/protocol.ts";
import { readPeerQuery, withPeer } from "./peer.ts";
import { Wire, type BackendMessage } from "./wire.ts";

function packet(type: string, body = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, "ascii");
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

async function closedRefusal(client: Wire): Promise<BackendMessage> {
  const message = await client.next();
  expect(await client.nextOrClose()).toBeNull();
  return message;
}

function checkRefusal(message: BackendMessage, feature: string): void {
  expect(message.type).toBe("E");
  const fields = new Map(readErrorResponse(message.body).map(({ type, value }) => [type, value]));
  expect(fields.get("S")).toBe("FATAL");
  expect(fields.get("C")).toBe("0A000");
  expect(fields.get("M")).toMatch(/^tear:/);
  expect(fields.get("M")?.toLowerCase()).toContain(feature.toLowerCase());
  expect(fields.get("M")).toMatch(/\b(use|send|remove|avoid|disable|replace|run)\b/i);
}

const statements = [
  ["COPY accounts FROM STDIN", "COPY"],
  ["COPY (SELECT 1) TO STDOUT", "COPY"],
  ["LISTEN ch", "LISTEN"],
] as const;

describe("PostgreSQL refusal wire guards", () => {
  for (const [sql, feature] of statements) {
    for (const mode of ["Q", "Parse"] as const) {
      test(`refuses ${sql} through ${mode} without upstream bytes`, async () => {
        await withPeer(async (client, peer) => {
          client.send(mode === "Q" ? buildQuery(sql) : Buffer.concat([buildParse("refused", sql), buildSync()]));
          const refusal = await closedRefusal(client);
          expect(await peer.remainder()).toEqual(Buffer.alloc(0));
          checkRefusal(refusal, feature);
        });
      });
    }
  }

  for (const [type, body, feature] of [
    ["F", Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), "FunctionCall"],
    ["H", Buffer.alloc(0), "Flush"],
    ["?", Buffer.alloc(0), "unknown"],
    ["\0", Buffer.alloc(0), "unknown byte"],
    ["d", Buffer.from("1\t100\n"), "CopyData"],
    ["c", Buffer.alloc(0), "CopyDone"],
    ["f", Buffer.from("failed\0"), "CopyFail"],
  ] as const) {
    test(`refuses frontend ${feature} without upstream bytes`, async () => {
      await withPeer(async (client, peer) => {
        client.send(type === "H" ? Buffer.concat([buildParse("pending", "SELECT 1"), buildFlush()]) : packet(type, body));
        const refusal = await closedRefusal(client);
        expect(await peer.remainder()).toEqual(Buffer.alloc(0));
        checkRefusal(refusal, type === "\0" ? "unknown" : feature);
      });
    });
  }

  test("rejects a whole Query when its second statement is COPY", async () => {
    await withPeer(async (client, peer) => {
      client.send(buildQuery("SELECT 1; /* next */ cOpY accounts FROM STDIN"));
      checkRefusal(await closedRefusal(client), "COPY");
      expect(await peer.remainder()).toEqual(Buffer.alloc(0));
    });
  });

  test("a refused Flush does not relabel an in-flight query as unsupported", async () => {
    await withPeer(async (client, peer, _socket, gates) => {
      gates.resume();
      client.send(buildQuery("SELECT 1"));
      expect(await readPeerQuery(peer)).toBe("SELECT 1");
      client.send(buildFlush());
      checkRefusal(await closedRefusal(client), "Flush");
      expect(gates.takeEvents().find(({ name }) => name === "db.done")?.data.error).toBe("08006");
    });
  });

  test("a refused lock holder blocks scheduling until its backend exits", async () => {
    let exited!: () => void;
    const exit = new Promise<void>((resolve) => { exited = resolve; });
    await withPeer(async (client, peer, _socket, gates) => {
      try {
        gates.resume();
        client.send(buildQuery("BEGIN; SELECT * FROM accounts FOR UPDATE"));
        await readPeerQuery(peer);
        peer.send(buildReadyForQuery("T"));
        expect((await client.next()).type).toBe("Z");
        client.send(buildFlush());
        checkRefusal(await closedRefusal(client), "Flush");
        gates.pause();
        expect(await gates.settle()).toMatchObject({ settled: false, pendingIo: ["c1: retire"] });
      } finally {
        exited();
      }
    }, { retireBackends: () => exit });
  });

  for (const type of ["G", "H", "W"] as const) {
    test(`refuses backend COPY response ${type} and closes both legs`, async () => {
      await withPeer(async (client, peer, _socket, gates) => {
        gates.resume();
        client.send(buildQuery("SELECT 1"));
        expect(await readPeerQuery(peer)).toBe("SELECT 1");
        peer.send(packet(type, Buffer.from([0, 0, 0])));
        const refusal = await closedRefusal(client);
        expect(await peer.remainder()).toEqual(Buffer.alloc(0));
        expect(gates.takeEvents().find(({ name }) => name === "db.done")?.data.error).toBe("0A000");
        checkRefusal(refusal, "COPY");
      });
    });
  }

  test("refuses a backend notification between units and closes both legs", async () => {
    await withPeer(async (client, peer) => {
      const pid = Buffer.alloc(4);
      pid.writeInt32BE(4321);
      peer.send(packet("A", Buffer.concat([pid, Buffer.from("ch\0payload\0")])));
      const refusal = await closedRefusal(client);
      expect(await peer.remainder()).toEqual(Buffer.alloc(0));
      checkRefusal(refusal, "Notification");
    });
  });
});

const describePostgres = process.env["TEAR_POSTGRES"] === undefined ? describe.skip : describe;

describePostgres("PostgreSQL SQL refusals (requires TEAR_POSTGRES)", () => {
  let host: PostgresHost;

  function server(): PostgresHost {
    return host ??= postgresServer({
      gates: { quietWindowMs: 0, onStuck: "fail" },
      setup: async ({ url }) => {
        const setup = new Client({ connectionString: url });
        await setup.connect();
        try {
          await setup.query("CREATE TABLE accounts (id integer PRIMARY KEY, balance integer NOT NULL)");
          await setup.query("INSERT INTO accounts VALUES (1, 100)");
        } finally {
          await setup.end();
        }
      },
    });
  }

  afterAll(async () => { await host?.close(); });

  for (const [sql, feature] of statements) {
    for (const mode of ["Q", "Parse"] as const) {
      test(`closes ${mode} ${sql} without changing accounts or running it upstream`, async () => {
        const trial = await server().trial();
        trial.gates.resume();
        const target = new URL(trial.url);
        const wire = await Wire.connect(Number(target.port));
        try {
          wire.send(buildStartupMessage([["user", decodeURIComponent(target.username)], ["database", decodeURIComponent(target.pathname.slice(1))]]));
          expect((await wire.next()).type).toBe("R");
          wire.send(buildPasswordMessage(decodeURIComponent(target.password)));
          let startup = await wire.next();
          while (startup.type !== "Z") {
            expect(startup.type).not.toBe("E");
            startup = await wire.next();
          }
          wire.send(mode === "Q" ? buildQuery(sql) : Buffer.concat([buildParse("refused", sql), buildSync()]));
          const refusal = await closedRefusal(wire);
          checkRefusal(refusal, feature);
          expect((await trial.query("SELECT id, balance FROM accounts ORDER BY id")).rows).toEqual([["1", "100"]]);
          expect((await trial.query("SELECT query FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND query ~* '^\\s*(COPY|LISTEN)\\M'")).rows).toEqual([]);
        } finally {
          wire.destroy();
          await trial.close();
        }
      });
    }
  }

  test("reports the refusal to the trial even if the app handles the pg query error", async () => {
    const trial = await server().trial();
    trial.gates.resume();
    const client = new Client({ connectionString: trial.url, query_timeout: 3_000 });
    client.on("error", () => {});
    try {
      await client.connect();
      await expect(client.query("COPY accounts FROM STDIN")).rejects.toMatchObject({
        severity: "FATAL", code: "0A000", message: expect.stringMatching(/^tear: COPY/),
      });
      expect(trial.gates.takeEvents()).toEqual([]);
      expect(await trial.gates.settle()).toMatchObject({
        settled: false, pendingIo: ["tear: COPY is not supported; use ordinary queries instead"],
      });
    } finally {
      await client.end();
      await trial.close();
    }
  });

  test("passes notifications to the ungated admin connection", async () => {
    const trial = await server().trial();
    const client = new Client({ connectionString: trial.adminUrl, query_timeout: 3_000 });
    const notifications: string[] = [];
    client.on("error", () => {});
    client.on("notification", (message) => notifications.push(message.channel));
    try {
      await client.connect();
      await client.query("LISTEN changes");
      await client.query("NOTIFY changes");
      expect((await client.query("SELECT 1 AS value")).rows).toEqual([{ value: 1 }]);
      expect(notifications).toEqual(["changes"]);
      expect(trial.gates.takeEvents()).toEqual([]);
      expect((await trial.gates.settle()).settled).toBe(true);
    } finally {
      await client.end();
      await trial.close();
    }
  });

  test("allows COPY text inside a SQL string with pg", async () => {
    const trial = await server().trial();
    trial.gates.resume();
    const client = new Client({ connectionString: trial.url, connectionTimeoutMillis: 2_000, query_timeout: 3_000 });
    client.on("error", () => {});
    try {
      await client.connect();
      for (const query of ["SELECT 'COPY x FROM STDIN' AS value", { name: "copy_literal", text: "SELECT 'COPY x FROM STDIN' AS value" }]) {
        expect((await client.query(query)).rows).toEqual([{ value: "COPY x FROM STDIN" }]);
      }
      expect((await client.query("SELECT balance FROM accounts")).rows).toEqual([{ balance: 100 }]);
    } finally {
      await client.end();
      await trial.close();
    }
  });
});
