import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import type net from "node:net";
import { Client } from "pg";
import { postgresServer, type PostgresHost, type PostgresTrial } from "../../src/db/index.ts";
import {
  buildBackendKeyData,
  buildCancelRequest,
  buildParse,
  buildQuery,
  buildReadyForQuery,
  buildSync,
  type BackendKey,
} from "../../src/db/postgres/protocol.ts";
import { peerKey, readPeerQuery, withPeer } from "./peer.ts";
import { Wire } from "./wire.ts";

const describePostgres = process.env["TEAR_POSTGRES"] ? describe : describe.skip;

function keyOf(client: Client): BackendKey {
  const keyed = client as Client & { processID: number; secretKey: number };
  if (!Number.isInteger(keyed.processID) || !Number.isInteger(keyed.secretKey)) {
    throw new Error("the client did not receive BackendKeyData");
  }
  return { processId: keyed.processID, secret: keyed.secretKey };
}

async function cancel(url: string, key: BackendKey): Promise<void> {
  const wire = await Wire.connect(Number(new URL(url).port));
  try {
    wire.send(buildCancelRequest(key));
    expect((await wire.remainder()).length).toBe(0);
  } finally {
    wire.destroy();
  }
}

async function running(trial: PostgresTrial, sql: string): Promise<void> {
  const deadline = performance.now() + 2_000;
  do {
    const result = await trial.query(
      "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() " +
      "AND usename = 'app' AND state = 'active' AND wait_event = 'PgSleep' " +
      "AND query = '" + sql + "'",
    );
    if (result.rows[0]?.[0] === "1") return;
    await Bun.sleep(5);
  } while (performance.now() < deadline);
  throw new Error("the statement did not reach pg_sleep at the server");
}

async function parked(trial: PostgresTrial): Promise<void> {
  const deadline = performance.now() + 2_000;
  do {
    if ((await trial.gates.settle()).pendingIo.includes("c1: SELECT")) return;
    await Bun.sleep(5);
  } while (performance.now() < deadline);
  throw new Error("the statement did not park at the gates");
}

function completed(trial: PostgresTrial, sql: string, error?: string): void {
  const data = { conn: "c1", label: sql.startsWith("SELECT pg_sleep(") ? "c1: SELECT pg_sleep" : "c1: SELECT", sql };
  expect(trial.gates.takeEvents()).toEqual([
    { name: "db.release", data },
    { name: "db.done", data: error === undefined ? data : { ...data, error } },
  ]);
}

describePostgres("PostgreSQL CancelRequest with trial keys (requires TEAR_POSTGRES)", () => {
  let host: PostgresHost;
  let trial: PostgresTrial | undefined;
  const clients: Client[] = [];

  beforeAll(async () => {
    host = postgresServer({ gates: { ioDeadlineMs: 15_000, quietWindowMs: 0 } });
    await (await host.trial()).close();
  }, 60_000);

  afterEach(async () => {
    try {
      await trial?.abort();
    } finally {
      await Promise.allSettled(clients.splice(0).map((client) => client.end()));
      await trial?.close();
      trial = undefined;
    }
  }, 30_000);

  afterAll(async () => { await host?.close(); }, 30_000);

  async function open(url: string): Promise<Client> {
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 2_000, query_timeout: 12_000 });
    clients.push(client);
    client.on("error", () => {});
    await client.connect();
    return client;
  }

  test("closes silently and cancels running pg_sleep with 57014 in less than 2 seconds", async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      trial = await host.trial();
      trial.gates.begin({ strategy: "random", seed: BigInt(attempt) });
      const client = await open(trial.url);
      const sql = "SELECT pg_sleep(10)";
      const result = client.query(sql).then(() => undefined, (error: { code?: string }) => error.code);
      await running(trial, sql);
      const decisions = trial.gates.log();
      const start = performance.now();
      await cancel(trial.url, keyOf(client));
      expect(await result).toBe("57014");
      expect(performance.now() - start).toBeLessThan(2_000);
      expect(await trial.gates.settle()).toMatchObject({ settled: true });
      completed(trial, sql, "57014");
      expect(trial.gates.log()).toEqual(decisions);
      await client.end();
      clients.splice(clients.indexOf(client), 1);
    }
  }, 60_000);

  test("wrong and previous-trial keys do not cancel a running statement", async () => {
    trial = await host.trial();
    const old = await open(trial.url);
    const stale = keyOf(old);
    await old.end();
    clients.splice(clients.indexOf(old), 1);
    for (const useStale of [false, true]) {
      trial = await host.trial();
      trial.gates.begin({ strategy: "random", seed: 28n });
      const client = await open(trial.url);
      const live = keyOf(client);
      const key = useStale ? stale : { processId: live.processId, secret: live.secret ^ 1 };
      const sql = "SELECT pg_sleep(0.3)";
      const result = client.query(sql);
      void result.catch(() => {});
      await running(trial, sql);
      const decisions = trial.gates.log();
      await cancel(trial.url, key);
      expect((await result).command).toBe("SELECT");
      expect(await trial.gates.settle()).toMatchObject({ settled: true });
      completed(trial, sql);
      expect(trial.gates.log()).toEqual(decisions);
      await client.end();
      clients.splice(clients.indexOf(client), 1);
    }
  }, 30_000);

  test("a parked statement is unchanged by its valid cancel key", async () => {
    trial = await host.trial();
    trial.gates.begin({ strategy: "random", seed: 28n });
    const client = await open(trial.url);
    trial.gates.pause();
    const sql = "SELECT 42 AS value";
    let ended = false;
    const result = client.query(sql).finally(() => { ended = true; });
    void result.catch(() => {});
    await parked(trial);
    expect(trial.gates.takeEvents()).toEqual([]);
    const decisions = trial.gates.log();
    await cancel(trial.url, keyOf(client));
    expect(ended).toBe(false);
    expect(trial.gates.takeEvents()).toEqual([]);
    expect(trial.gates.log()).toEqual(decisions);
    await parked(trial);
    trial.gates.resume();
    expect((await result).rows).toEqual([{ value: 42 }]);
    expect(await trial.gates.settle()).toMatchObject({ settled: true });
    completed(trial, sql);
  }, 30_000);

  test("an idle connection ignores its valid cancel key and runs the next statement", async () => {
    trial = await host.trial();
    trial.gates.begin({ strategy: "random", seed: 28n });
    const client = await open(trial.url);
    expect(await trial.gates.settle()).toMatchObject({ settled: true });
    expect(trial.gates.takeEvents()).toEqual([]);
    const decisions = trial.gates.log();
    await cancel(trial.url, keyOf(client));
    expect(await trial.gates.settle()).toMatchObject({ settled: true });
    expect(trial.gates.takeEvents()).toEqual([]);
    expect(trial.gates.log()).toEqual(decisions);
    const sql = "SELECT 42 AS value";
    expect((await client.query(sql)).rows).toEqual([{ value: 42 }]);
    expect(await trial.gates.settle()).toMatchObject({ settled: true });
    completed(trial, sql);
  }, 30_000);
});

test.each(["connected", "disconnected"])("holds housekeeping until upstream cancel closes (client %s)", async (state) => {
  const disconnect = state === "disconnected";
  await withPeer(async (client, peer, _socket, gates, { port, upstream, startup, key }) => {
    expect(startup.includes(buildBackendKeyData(peerKey).subarray(5))).toBe(false);
    client.send(Buffer.concat([buildQuery("SELECT 1"), buildParse("later", "SELECT 2"), buildSync()]));
    expect(await readPeerQuery(peer)).toBe("SELECT 1");
    const request = await Wire.connect(port);
    let socket: net.Socket | undefined;
    try {
      const accepted = once(upstream, "connection").then(([connection]) => connection as net.Socket);
      request.send(buildCancelRequest(key));
      const closed = request.remainder();
      socket = await Promise.race([accepted, closed.then(() => undefined)]);
      if (!socket) throw new Error("cancel closed without contacting the backend");
      const cancelPeer = new Wire(socket);
      expect((await cancelPeer.startup()).equals(buildCancelRequest(peerKey))).toBe(true);
      if (disconnect) {
        request.destroy();
        await closed.catch(() => {});
        await cancel(`postgres://127.0.0.1:${port}`, { ...key, secret: key.secret ^ 1 });
      }
      gates.pause();
      peer.send(buildReadyForQuery("I"));
      expect((await client.next()).type).toBe("Z");
      const outstanding = (await gates.settle()).pendingIo;
      expect(outstanding).toHaveLength(1);
      expect(outstanding[0]).toMatch(/cancel/i);
      expect(gates.takeEvents().map(({ name }) => name)).toEqual(["db.release", "db.done"]);
      socket.end();
      if (!disconnect) expect((await closed).length).toBe(0);
      expect((await peer.next()).type).toBe("P");
      expect((await peer.next()).type).toBe("S");
      peer.send(Buffer.concat([Buffer.from("3100000004", "hex"), buildReadyForQuery("I")]));
      expect((await client.next()).type).toBe("1");
      expect((await client.next()).type).toBe("Z");
      expect((await gates.settle()).pendingIo).toEqual([]);
      expect(gates.takeEvents().map(({ name }) => name)).toEqual(["db.done"]);
    } finally {
      socket?.destroy();
      request.destroy();
    }
  });
});
