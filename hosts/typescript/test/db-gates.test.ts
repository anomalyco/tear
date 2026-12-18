import { describe, expect, test } from "bun:test";
import { DbGates, defaultIoDeadlineMs, summarizeSql, type DbGateEvent } from "../src/db/gates.ts";
import type { SchedulerSettle } from "../src/index.ts";
import type { Schedule, ScheduleLog } from "../src/protocol.ts";
import { addressed } from "../src/schedule.ts";
import type { GatedConnection, LockProbe, LockSnapshot, StatementHandle } from "../src/db/types.ts";

/*
 * Every test here drives a fake MySQL server through `DbGates` exactly as an adapter would: one
 * submit per command, `handle.done()` on the reply, and a lock probe that reports waiters. The
 * gates decide which ready statement is sent next. Each test names the gates.ts mutation it
 * catches in its comment.
 */

class LockWaitTimeoutError extends Error {
  readonly code = "ER_LOCK_WAIT_TIMEOUT";
  constructor() {
    super("Lock wait timeout exceeded");
  }
}

interface ServerConn {
  readonly id: string;
  readonly locks: Set<string>;
  /** The lock this connection's in-flight statement waits on, if any. */
  waitingKey: string | null;
}

interface Ref {
  handle: StatementHandle;
}

interface Waiter {
  readonly client: Client;
  readonly key: string;
  readonly ref: Ref;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

interface Sent {
  readonly conn: ServerConn;
  readonly sql: string;
  readonly at: number;
}

/** A tiny row-lock server: `LOCK k` takes lock k for the connection, `COMMIT` releases and grants waiters FIFO. */
class FakeServer {
  readonly data = new Map<string, number>();
  readonly conns: ServerConn[] = [];
  /** Every statement that reached the server, in order, with the moment it did. */
  readonly sent: Sent[] = [];
  /** When set, statements reach the server and are never answered (a slow or stuck statement). */
  hang = false;
  /** Real ms a reply takes, so a statement is in flight long enough for the probe to be polled. */
  replyDelayMs = 0;
  /** How many times the gates asked the probe to interrupt a statement. */
  interrupts = 0;
  /** Called when a statement starts waiting on a lock, as its session submits it (the app's next statement). */
  onWait: ((client: Client, key: string) => void) | null = null;
  readonly probe: LockProbe;
  private readonly locks = new Map<string, ServerConn>();
  private readonly waiters = new Map<string, Waiter[]>();
  private nextConn = 0;
  private closed = false;

  constructor() {
    this.probe = {
      snapshot: async (): Promise<LockSnapshot> => {
        const waiting = new Set<string>();
        const edges: Array<readonly [string, string]> = [];
        for (const conn of this.conns) {
          if (conn.waitingKey === null) continue;
          waiting.add(conn.id);
          const holder = this.locks.get(conn.waitingKey);
          if (holder !== undefined && holder !== conn) edges.push([conn.id, holder.id]);
        }
        return { waiting, edges };
      },
      interrupt: async (serverId: string): Promise<void> => {
        this.interrupts++;
        const conn = this.conns.find((candidate) => candidate.id === serverId);
        if (conn === undefined || conn.waitingKey === null) return;
        const queue = this.waiters.get(conn.waitingKey) ?? [];
        const index = queue.findIndex((waiter) => waiter.client.conn === conn);
        if (index === -1) return;
        const [waiter] = queue.splice(index, 1);
        conn.waitingKey = null;
        queueMicrotask(() => {
          waiter!.ref.handle.done("ER_LOCK_WAIT_TIMEOUT");
          waiter!.reject(new LockWaitTimeoutError());
        });
      },
      close: (): void => {
        this.closed = true;
      },
    };
  }

  addConnection(): ServerConn {
    const conn: ServerConn = { id: `s${++this.nextConn}`, locks: new Set(), waitingKey: null };
    this.conns.push(conn);
    return conn;
  }

  send(client: Client, sql: string, ref: Ref, resolve: (value: unknown) => void, reject: (error: unknown) => void): void {
    if (this.closed) {
      reject(new Error("server closed"));
      return;
    }
    this.sent.push({ conn: client.conn, sql, at: performance.now() });
    if (this.hang) return;
    const parts = sql.trim().split(/\s+/);
    const verb = parts[0]!.toUpperCase();
    const reply = (value?: unknown): void => {
      this.replyLater(() => {
        ref.handle.done();
        resolve(value);
      });
    };
    switch (verb) {
      case "BEGIN":
      case "COMMIT":
      case "ROLLBACK":
        if (verb !== "BEGIN") this.releaseAll(client.conn, verb === "COMMIT");
        reply();
        return;
      case "RELEASE":
        // A lock-releasing statement that is not a COMMIT: an autocommit DML, a DDL or
        // `SET autocommit = 1` after an explicit transaction. The locks go when it answers,
        // as a completing statement releases them in the server.
        this.replyLater(() => {
          this.releaseAll(client.conn, true);
          ref.handle.done();
          resolve(undefined);
        });
        return;
      case "READ":
        reply(this.data.get(parts[1]!) ?? 0);
        return;
      case "WRITE":
        this.data.set(parts[1]!, Number(parts[2]));
        reply();
        return;
      case "LOCK":
      case "SELECT": {
        const key = verb === "LOCK" ? parts[1]! : parts[parts.indexOf("FROM") + 1]!;
        const holder = this.locks.get(key);
        if (holder === undefined || holder === client.conn) {
          this.locks.set(key, client.conn);
          client.conn.locks.add(key);
          reply();
          return;
        }
        client.conn.waitingKey = key;
        const queue = this.waiters.get(key) ?? [];
        queue.push({ client, key, ref, resolve, reject });
        this.waiters.set(key, queue);
        this.onWait?.(client, key);
        return;
      }
      default:
        reject(new Error(`unknown statement: ${sql}`));
    }
  }

  private replyLater(run: () => void): void {
    if (this.replyDelayMs === 0) queueMicrotask(run);
    else setTimeout(run, this.replyDelayMs);
  }

  private releaseAll(conn: ServerConn, grant: boolean): void {
    for (const key of [...conn.locks]) {
      conn.locks.delete(key);
      this.locks.delete(key);
      if (grant) this.grant(key);
    }
  }

  private grant(key: string): void {
    const queue = this.waiters.get(key);
    if (queue === undefined || queue.length === 0) return;
    const waiter = queue.shift()!;
    this.waiters.set(key, queue);
    waiter.client.conn.waitingKey = null;
    waiter.client.conn.locks.add(key);
    this.locks.set(key, waiter.client.conn);
    this.replyLater(() => {
      waiter.ref.handle.done();
      waiter.resolve(undefined);
    });
  }
}

/** An adapter-side connection: gates its commands, or (with no gates) sends straight to the server. */
class Client {
  readonly conn: ServerConn;
  readonly issued: Array<{ sql: string; handle: StatementHandle }> = [];
  private readonly server: FakeServer;
  private readonly gated: GatedConnection | null;

  constructor(server: FakeServer, gates: DbGates | null) {
    this.server = server;
    this.conn = server.addConnection();
    this.gated = gates === null ? null : gates.connection({ serverId: () => this.conn.id, probe: server.probe });
  }

  request(sql: string): { promise: Promise<unknown>; handle: StatementHandle } {
    const ref: Ref = { handle: undefined as unknown as StatementHandle };
    let settle!: { resolve: (value: unknown) => void; reject: (error: unknown) => void };
    const promise = new Promise<unknown>((resolve, reject) => {
      settle = { resolve, reject };
    });
    promise.catch(() => {});
    if (this.gated === null) {
      const handle: StatementHandle = { done: () => {}, timedOut: () => false };
      ref.handle = handle;
      this.issued.push({ sql, handle });
      this.server.send(this, sql, ref, settle.resolve, settle.reject);
    } else {
      const handle = this.gated.submit({
        sql,
        gated: true,
        send: () => this.server.send(this, sql, ref, settle.resolve, settle.reject),
        fail: (error) => settle.reject(error),
      });
      ref.handle = handle;
      this.issued.push({ sql, handle });
    }
    return { promise, handle: ref.handle };
  }

  begin(): Promise<unknown> {
    return this.request("BEGIN").promise;
  }

  commit(): Promise<unknown> {
    return this.request("COMMIT").promise;
  }

  lockForUpdate(key: string): { promise: Promise<unknown>; handle: StatementHandle } {
    return this.request(`SELECT * FROM ${key} FOR UPDATE`);
  }

  lock(key: string): Promise<unknown> {
    return this.lockForUpdate(key).promise;
  }

  read(key: string): Promise<number> {
    return this.request(`READ ${key}`).promise as Promise<number>;
  }

  write(key: string, value: number): Promise<unknown> {
    return this.request(`WRITE ${key} ${value}`).promise;
  }
}

const FAST = { pollMs: 1, ioDeadlineMs: 1_000, deadlockGraceMs: 30 } as const;

function releases(events: readonly DbGateEvent[]): string[] {
  return events.filter((event) => event.name === "db.release").map((event) => event.data.label);
}

async function idle(gates: DbGates): Promise<void> {
  const settle = await gates.settle();
  expect(settle).toMatchObject({ settled: true, reason: "idle", pendingIo: [] });
}

/** A probe that never reports a wait: these tests decide order and shape, not locks. */
const noWaitProbe = (): LockProbe => ({
  snapshot: async () => ({ waiting: new Set<string>(), edges: [] }),
  interrupt: async () => {},
  close: () => {},
});

/** Waits (briefly, on real macrotasks) until the gates have done what the test needs. */
async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("DbGates", () => {
  test("parked statements on two connections are a choice point, and the log replays the order", async () => {
    // Catches: using arrival order instead of the connection-based id (the recorded order would
    // not replay after the arrivals swap), or replaying without addressing decisions by label.
    const run = async (schedule: Schedule | undefined) => {
      const server = new FakeServer();
      const gates = new DbGates(FAST);
      gates.begin(schedule);
      const c1 = new Client(server, gates);
      const c2 = new Client(server, gates);
      const app = (async () => {
        await Promise.all([c1.begin(), c2.begin()]);
        await Promise.all([c1.commit(), c2.commit()]);
      })();
      app.catch(() => {});
      await idle(gates);
      await app;
      const trace = gates.takeEvents();
      const log = gates.log();
      gates.teardown();
      return { order: releases(trace), trace, log };
    };

    let recorded: Awaited<ReturnType<typeof run>> | null = null;
    let seed = 0n;
    for (; seed < 128n; seed++) {
      const trial = await run({ strategy: "random", seed });
      expect(trial.log.decisions.length).toBeGreaterThan(0);
      if (trial.order[0] === "c2: BEGIN") {
        recorded = trial;
        break;
      }
    }
    expect(recorded).not.toBeNull();
    expect(recorded!.order).toContain("c2: BEGIN");
    const first = recorded!.log.decisions[0]!;
    expect(first.runnable).toEqual(["1000001", "2000001"]);
    expect(first.pick).toBe(1);
    expect(recorded!.log.labels).toMatchObject({ "1000001": "c1: BEGIN", "2000001": "c2: BEGIN" });

    const replay = await run({ replay: addressed(recorded!.log) });
    expect(replay.order).toEqual(recorded!.order);
    expect(replay.trace).toEqual(recorded!.trace);
    expect(replay.log).toEqual(recorded!.log);
  });

  test("a statement blocked on a lock is noticed and the other connection's COMMIT is released", async () => {
    // Catches: not polling the probe (the trial would hang on c1's LOCK), or treating a lock
    // waiter as runnable/complete instead of only the COMMIT.
    const server = new FakeServer();
    const gates = new DbGates(FAST);
    gates.begin(undefined);
    const c1 = new Client(server, gates);
    const c2 = new Client(server, gates);
    const app = (async () => {
      await c1.begin();
      await c2.begin();
      await c2.lock("k");
      const waiting = c1.lock("k");
      const commit = c2.commit();
      await Promise.all([waiting, commit]);
      await c1.commit();
    })();
    app.catch(() => {});
    await idle(gates);
    await app;
    const trace = gates.takeEvents();
    gates.teardown();

    const waitAt = trace.findIndex(
      (event) => event.name === "db.wait" && event.data.label === "c1: SELECT k FOR UPDATE",
    );
    const commitAt = trace.findIndex((event) => event.name === "db.release" && event.data.label === "c2: COMMIT");
    expect(waitAt).toBeGreaterThan(-1);
    expect(commitAt).toBeGreaterThan(waitAt);
    expect(trace.some((event) => event.name === "db.timeout")).toBe(false);
  });

  test("a lock clause after `--` or in an executable comment still makes a waiter", async () => {
    // Catches: lexing `--1` as a line comment (MySQL reads it as `- -1`), and dropping
    // `/*!80000 FOR UPDATE */` (MySQL 8.4 executes it). Either hides the locking clause, so
    // canWaitOnLock takes a real row-lock wait for a plain read and settle reports no-quiet.
    for (const sql of ["SELECT * FROM k WHERE 1--1 FOR UPDATE", "SELECT * FROM k /*!80000 FOR UPDATE */"]) {
      const server = new FakeServer();
      const gates = new DbGates(FAST);
      gates.begin(undefined);
      const c1 = new Client(server, gates);
      const c2 = new Client(server, gates);
      try {
        await c1.begin();
        await c2.begin();
        await c1.lock("k");
        const { promise } = c2.request(sql);
        promise.catch(() => {});
        await until(() => c2.conn.waitingKey === "k", "c2 to wait on k");
        await idle(gates);
        await expect(promise).rejects.toThrow(/Lock wait timeout/);
        expect(gates.takeEvents().some((event) => event.name === "db.timeout")).toBe(true);
        await c1.commit();
      } finally {
        gates.teardown();
      }
    }
  });

  test("a wait-for cycle becomes stuck and the timeout victim sees timedOut()", async () => {
    // Catches: never running the step-3 victim pick (the trial hangs), or interrupting without
    // marking the victim's handle timedOut.
    const server = new FakeServer();
    const gates = new DbGates(FAST);
    gates.begin(undefined);
    const c1 = new Client(server, gates);
    const c2 = new Client(server, gates);
    let secondC1!: ReturnType<Client["request"]>;
    let secondC2!: ReturnType<Client["request"]>;
    const app = (async () => {
      await Promise.all([c1.begin(), c2.begin()]);
      await Promise.all([c1.lock("a"), c2.lock("b")]);
      secondC1 = c1.lockForUpdate("b");
      secondC2 = c2.lockForUpdate("a");
      await Promise.allSettled([secondC1.promise, secondC2.promise]);
    })();
    app.catch(() => {});
    await idle(gates);
    await app;
    const trace = gates.takeEvents();
    gates.teardown();

    expect(secondC1.handle.timedOut()).toBe(true);
    expect(secondC2.handle.timedOut()).toBe(true);
    expect(trace.filter((event) => event.name === "db.timeout")).toHaveLength(2);
  });

  test('onStuck "fail" reports the blocked statements instead of timing them out', async () => {
    // Catches: honouring onStuck "timeout" when "fail" was asked for, or reporting settle as
    // settled while statements still wait on locks.
    const server = new FakeServer();
    const gates = new DbGates({ ...FAST, onStuck: "fail" });
    gates.begin(undefined);
    const c1 = new Client(server, gates);
    const c2 = new Client(server, gates);
    const app = (async () => {
      await Promise.all([c1.begin(), c2.begin()]);
      await Promise.all([c1.lock("a"), c2.lock("b")]);
      await Promise.all([c1.lock("b"), c2.lock("a")]);
    })();
    app.catch(() => {});
    const settle = await gates.settle();
    const log = gates.log();
    const trace = gates.takeEvents();
    gates.teardown();

    expect(settle.settled).toBe(false);
    expect(settle.reason).toBe("io");
    expect(settle.pendingIo).toEqual([
      "c1: SELECT b FOR UPDATE waits on a lock held by c2",
      "c2: SELECT a FOR UPDATE waits on a lock held by c1",
    ]);
    // The decisions that led to the stuck step stay in the log, and the wait is an event: the
    // host reports both with the no-quiet reply.
    expect(log.decisions.length).toBeGreaterThan(0);
    expect(log.labels).toMatchObject({ "1000001": "c1: BEGIN", "2000001": "c2: BEGIN" });
    expect(trace.some((event) => event.name === "db.wait" && event.data.label === "c1: SELECT b FOR UPDATE")).toBe(true);
  });

  test("the default order is by connection then sequence, not arrival order", async () => {
    // Catches: assigning ids from arrival order: c2 arrives first here, but c1 must run first.
    const server = new FakeServer();
    const gates = new DbGates(FAST);
    gates.begin(undefined);
    const c1 = new Client(server, gates);
    const c2 = new Client(server, gates);
    const app = (async () => {
      await Promise.all([c2.begin(), c1.begin()]);
      await Promise.all([c2.commit(), c1.commit()]);
    })();
    app.catch(() => {});
    await idle(gates);
    await app;
    const trace = gates.takeEvents();
    const log = gates.log();
    gates.teardown();

    expect(releases(trace).slice(0, 2)).toEqual(["c1: BEGIN", "c2: BEGIN"]);
    expect(log.decisions[0]).toEqual({ pick: 0, runnable: ["1000001", "2000001"] });
    expect(log.labels).toMatchObject({ "1000002": "c1: COMMIT", "2000002": "c2: COMMIT" });
  });

  test("reached() gates interleave with statements", async () => {
    // Catches: keeping gates out of the parked set (they would never release), or giving them
    // ids that do not reflect registration order.
    const run = async (schedule: Schedule | undefined) => {
      const server = new FakeServer();
      const gates = new DbGates(FAST);
      gates.begin(schedule);
      const c1 = new Client(server, gates);
      const app = (async () => {
        const gate = gates.task("txn", () => gates.reached("ready"));
        const begin = gates.task("txn", () => c1.begin());
        await Promise.all([gate, begin]);
      })();
      app.catch(() => {});
      await idle(gates);
      await app;
      const trace = gates.takeEvents();
      const log = gates.log();
      gates.teardown();
      return { order: releases(trace), names: trace.map((event) => event.name), log };
    };

    const byDefault = await run(undefined);
    expect(byDefault.order).toEqual(["txn c1: BEGIN", "gate:ready"]);
    expect(byDefault.log.decisions[0]!.runnable).toEqual(["1000001", "100001000001"]);
    expect(byDefault.names).toContain("db.gate");

    const gateFirst = await run({ replay: [{ at: 0, pick: 1 }] });
    expect(gateFirst.order).toEqual(["gate:ready", "txn c1: BEGIN"]);
    expect(gateFirst.log.decisions[0]).toEqual({ pick: 1, runnable: ["1000001", "100001000001"] });
  });

  test("teardown fails queued submissions and pending gates, and is safe twice", async () => {
    // Catches: teardown leaving the queue or parked gates unresolved (their promises would hang),
    // or a second teardown throwing.
    const server = new FakeServer();
    const gates = new DbGates(FAST);
    const c1 = new Client(server, gates);
    const begin = c1.request("BEGIN");
    const lock = c1.request("LOCK k");
    const gate = gates.reached("ready");

    gates.teardown();
    gates.teardown();

    await expect(begin.promise).rejects.toThrow("trial was torn down");
    await expect(lock.promise).rejects.toThrow("trial was torn down");
    await expect(gate).rejects.toThrow("trial was torn down");
    expect(gates.takeEvents()).toEqual([]);
  });

  test("tracked I/O holds every choice point until it finishes", async () => {
    // Catches: releasing parked statements before a connection handshake (the track) is done.
    const server = new FakeServer();
    const gates = new DbGates(FAST);
    gates.begin(undefined);
    const c1 = new Client(server, gates);
    let finishHandshake!: () => void;
    const handshake = new Promise<void>((resolve) => {
      finishHandshake = resolve;
    });
    void gates.track("handshake", handshake);
    let released = false;
    const begin = c1.begin();
    begin.then(() => {
      released = true;
    }).catch(() => {});
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(released).toBe(false);
    finishHandshake();
    await idle(gates);
    await begin;
    expect(released).toBe(true);
    gates.teardown();
  });

  test("two waiters hold a release until their weights have settled", async () => {
    // Catches: releasing a parked statement as soon as two statements wait. InnoDB publishes the
    // waiters' CATS weights asynchronously (spike S5), so an immediate release can grant the freed
    // lock in a different order on different runs.
    const server = new FakeServer();
    const gates = new DbGates({ ...FAST, weightSettleMs: 150 });
    gates.begin(undefined);
    // The holder registers last, so the default order releases its COMMIT after both waiters
    // rather than before them.
    const first = new Client(server, gates);
    const second = new Client(server, gates);
    const holder = new Client(server, gates);
    const app = (async () => {
      await holder.begin();
      await holder.lock("a");
      await holder.lock("b");
      const waitA = first.lock("a");
      const waitB = second.lock("b");
      const commit = holder.commit();
      await Promise.all([waitA, waitB, commit]);
    })();
    app.catch(() => {});
    await idle(gates);
    await app;
    gates.teardown();

    const sentOf = (client: Client, sql: string): number =>
      server.sent.find((entry) => entry.conn === client.conn && entry.sql === sql)!.at;
    const newest = Math.max(sentOf(first, "SELECT * FROM a FOR UPDATE"), sentOf(second, "SELECT * FROM b FOR UPDATE"));
    expect(sentOf(holder, "COMMIT") - newest).toBeGreaterThanOrEqual(100);
  });

  test("a sibling completion does not re-stamp an old wait and throttle the holder", async () => {
    // Catches: clearing every in-flight statement's waiting flag and wait age whenever any
    // statement completes. The newest wait then looks new on every turn, so each release of the
    // holder's next statement waits weightSettleMs again: a transaction with two waiters ran at
    // ~20 statements/s and crossed tear's 10 s host call timeout (a model's two
    // concurrent deletes of one user).
    const server = new FakeServer();
    server.replyDelayMs = 5;
    // "fail" keeps the two idle waiters from being timed out while the holder is between
    // statements; the parked branch (the releases this test measures) runs before it either way.
    const gates = new DbGates({ ...FAST, weightSettleMs: 300, ioDeadlineMs: 20_000, onStuck: "fail" });
    gates.begin(undefined);
    const holder = new Client(server, gates);
    const first = new Client(server, gates);
    const second = new Client(server, gates);
    const waiting = (async () => {
      await holder.begin();
      await holder.lock("a");
      await holder.lock("b");
      await Promise.all([first.lock("a"), second.lock("b")]);
    })();
    waiting.catch(() => {});
    // Both waits are now much older than the settle window; only new waits need it.
    await new Promise((resolve) => setTimeout(resolve, 450));
    // The holder's connection always has its next statement queued, as a pipelining client's does,
    // so the gates release them one at a time while the two waits stay put.
    const started = performance.now();
    const reads: Array<Promise<number>> = [];
    for (let i = 0; i < 6; i++) reads.push(holder.read(`k${i}`));
    await Promise.all(reads);
    const elapsed = performance.now() - started;
    gates.teardown();

    // Six releases: about 1800 ms with the wait age re-stamped on every completion, a few ms
    // without. A wide threshold keeps the check honest on a loaded machine.
    expect(elapsed).toBeLessThan(600);
  });

  test("the default io deadline is half the host call timeout", () => {
    // Catches: the old 10 s default, equal to tear's call timeout, so a stuck statement becomes a
    // bare host timeout instead of a no-quiet naming it. A longer call timeout the environment
    // asks for raises the bound with it.
    expect(defaultIoDeadlineMs({})).toBe(5_000);
    expect(defaultIoDeadlineMs({ TEAR_CALL_TIMEOUT_MS: "10000" })).toBe(5_000);
    expect(defaultIoDeadlineMs({ TEAR_CALL_TIMEOUT_MS: "20000" })).toBe(10_000);
    expect(defaultIoDeadlineMs({ TEAR_CALL_TIMEOUT_MS: "2000" })).toBe(1_000);
    expect(defaultIoDeadlineMs({ TEAR_CALL_TIMEOUT_MS: "nope" })).toBe(5_000);
    expect(defaultIoDeadlineMs({ TEAR_CALL_TIMEOUT_MS: "0" })).toBe(5_000);
  });

  test("the gates use the host call timeout from the environment", async () => {
    // Catches: computing the default but not wiring it into the constructor, so a stuck statement
    // waits for the 5 s constant even when the host call times out sooner.
    const previous = process.env["TEAR_CALL_TIMEOUT_MS"];
    process.env["TEAR_CALL_TIMEOUT_MS"] = "200";
    const server = new FakeServer();
    server.hang = true;
    const gates = new DbGates({ pollMs: 1, deadlockGraceMs: 30 });
    const started = performance.now();
    try {
      gates.begin(undefined);
      const c1 = new Client(server, gates);
      c1.request("SELECT slow");
      const settle = await gates.settle();
      const elapsed = performance.now() - started;
      expect(settle).toMatchObject({ settled: false, reason: "io" });
      expect(settle.pendingIo).toEqual(["c1: SELECT"]);
      expect(elapsed).toBeGreaterThanOrEqual(50);
      expect(elapsed).toBeLessThan(1_000);
    } finally {
      gates.teardown();
      if (previous === undefined) delete process.env["TEAR_CALL_TIMEOUT_MS"];
      else process.env["TEAR_CALL_TIMEOUT_MS"] = previous;
    }
  });

  test("onStall reports only an outcome that can never settle, naming it within the io deadline", async () => {
    // Catches: leaving a hung statement to settle() alone (an act awaiting it would wait for the
    // host call timeout), reporting an idle driver as a stall, or losing the label and decisions.
    const server = new FakeServer();
    const gates = new DbGates({ ...FAST, ioDeadlineMs: 150 });
    gates.begin(undefined);
    const c1 = new Client(server, gates);
    const c2 = new Client(server, gates);
    let stalls = 0;
    let release!: (outcome: SchedulerSettle) => void;
    const stalled = new Promise<SchedulerSettle>((resolve) => {
      release = resolve;
    });
    const stop = gates.onStall((outcome) => {
      if (outcome === null) return;
      stalls++;
      release(outcome);
    });
    await c1.begin();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stalls).toBe(0);

    server.hang = true;
    const started = performance.now();
    // Two statements are parked at once, so the pick that releases the stuck SELECT is a
    // decision on the db stream, not a forced single candidate.
    c2.begin().catch(() => {});
    c1.request("SELECT slow").promise.catch(() => {});
    const out = await Promise.race([
      stalled,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
    ]);
    const elapsed = performance.now() - started;
    stop();
    expect(out).toMatchObject({ settled: false, reason: "io", pendingIo: ["c1: SELECT"] });
    expect(elapsed).toBeGreaterThanOrEqual(140);
    expect(elapsed).toBeLessThan(1_000);
    expect(gates.log().decisions.length).toBeGreaterThan(0);
    expect(gates.log().labels).toMatchObject({ "1000002": "c1: SELECT", "2000001": "c2: BEGIN" });
    expect(
      gates.takeEvents().some((event) => event.name === "db.release" && event.data.label === "c1: SELECT"),
    ).toBe(true);
    gates.teardown();
  });

  test("a wait that ends without a COMMIT gives the statement a fresh io deadline", async () => {
    // Catches: keeping a long-waiting statement's old send time once it stops waiting (its lock
    // released by an autocommit statement or a DDL, which aren't COMMITs), so it is reported as
    // unanswered the moment it runs again.
    const server = new FakeServer();
    const gates = new DbGates({ ...FAST, ioDeadlineMs: 150, weightSettleMs: 0 });
    gates.begin(undefined);
    // The waiter registers first, so the default order sends its locking read before the holder's.
    const waiter = new Client(server, gates);
    const holder = new Client(server, gates);
    let stalls = 0;
    const stop = gates.onStall(() => {
      stalls++;
    });
    await holder.begin();
    await holder.lock("k");
    await waiter.begin();
    const waiting = waiter.lockForUpdate("k").promise;
    // The holder keeps working, so the waiter is never the only thing left and isn't stuck.
    server.replyDelayMs = 5;
    const started = performance.now();
    while (performance.now() - started < 300) await holder.read("x");
    expect(gates.takeEvents().some((event) => event.name === "db.wait")).toBe(true);
    server.replyDelayMs = 100;
    (server as unknown as { releaseAll(conn: ServerConn, grant: boolean): void }).releaseAll(holder.conn, true);
    await waiting;
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop();
    expect(stalls).toBe(0);
    gates.teardown();
  });
  test("a deadlock cycle gets a short default grace", async () => {
    // Catches: keeping the 2 s wall-clock grace after MySQL's sub-5 ms deadlock break (spike S6),
    // which would stall every deadlock step for two seconds.
    const server = new FakeServer();
    const gates = new DbGates({ pollMs: 1, ioDeadlineMs: 2_000, weightSettleMs: 0 });
    gates.begin(undefined);
    const c1 = new Client(server, gates);
    const c2 = new Client(server, gates);
    const app = (async () => {
      await Promise.all([c1.begin(), c2.begin()]);
      await Promise.all([c1.lock("a"), c2.lock("b")]);
      const first = c1.lockForUpdate("b");
      const second = c2.lockForUpdate("a");
      await Promise.allSettled([first.promise, second.promise]);
    })();
    app.catch(() => {});
    const started = performance.now();
    await idle(gates);
    const elapsed = performance.now() - started;
    await app;
    const trace = gates.takeEvents();
    gates.teardown();

    expect(trace.filter((event) => event.name === "db.timeout")).toHaveLength(2);
    expect(elapsed).toBeLessThan(1_200);
  });

  test("settle with nothing to do makes no decisions", async () => {
    // Catches: the driver picking or logging anything on a read-only settle.
    const server = new FakeServer();
    const gates = new DbGates(FAST);
    gates.begin(undefined);
    new Client(server, gates);
    const before = gates.log();
    await idle(gates);
    expect(gates.log()).toEqual(before);
    gates.teardown();
  });

  test("a non-COMMIT release is probed again before quiet, so the waiter is neither raced nor killed", async () => {
    // Catches: keeping a waiting flag from before a completion that released locks without being a
    // COMMIT (an autocommit DML, a multi-statement `…; COMMIT`, a DDL, `SET autocommit = 1`,
    // `RELEASE_LOCK`, a RESET). waitQuiet would skip the next poll and call quiet with the waiter
    // already running: a parked statement was released beside it, or it was KILLed as a 1205.
    // The waiter's session submits the holder's releasing statement the moment its own statement
    // starts waiting, as an app's next statement does in the same tick; the gates then release it
    // while the waiter waits. A long poll interval makes the stale window deterministic: the wait
    // is observed once, and the next timed poll is far away when the release completes.
    const run = async (withParked: boolean) => {
      const server = new FakeServer();
      server.replyDelayMs = 20;
      const gates = new DbGates({ pollMs: 10_000, ioDeadlineMs: 2_000, deadlockGraceMs: 30, weightSettleMs: 0 });
      gates.begin(undefined);
      const holder = new Client(server, gates);
      const waiter = new Client(server, gates);
      const other = new Client(server, gates);
      await holder.request("LOCK k").promise;
      let release!: ReturnType<Client["request"]>;
      let parked: ReturnType<Client["request"]> | null = null;
      let waiterDoneAt = 0;
      let submitted!: () => void;
      const submittedRelease = new Promise<void>((resolve) => {
        submitted = resolve;
      });
      server.onWait = () => {
        release = holder.request("RELEASE");
        if (withParked) {
          parked = other.request("READ x");
          parked.promise.catch(() => {});
        }
        submitted();
      };
      const waiting = withParked ? waiter.request("SELECT * FROM k") : waiter.lockForUpdate("k");
      waiting.promise.then(() => {
        waiterDoneAt = performance.now();
      }, () => {});
      await submittedRelease;
      await release.promise;
      await new Promise((resolve) => setTimeout(resolve, 60));
      const trace = gates.takeEvents();
      const interrupts = server.interrupts;
      const sentAt = (client: Client, sql: string): number =>
        server.sent.find((entry) => entry.conn === client.conn && entry.sql === sql)!.at;
      const parkedAt = withParked ? sentAt(other, "READ x") : 0;
      gates.teardown();
      return { trace, interrupts, parkedAt, waiterDoneAt, timedOut: waiting.handle.timedOut() };
    };

    const raced = await run(true);
    // No 1205 was injected, and the parked statement waited for the waiter whose lock was
    // released rather than running beside it.
    expect(raced.trace.some((event) => event.name === "db.timeout")).toBe(false);
    expect(raced.interrupts).toBe(0);
    expect(raced.parkedAt).toBeGreaterThanOrEqual(raced.waiterDoneAt - 2);

    // With nothing parked, the stale wait is the only statement left: the old path took it for
    // stuck and KILLed it as a 1205.
    const lone = await run(false);
    expect(lone.trace.some((event) => event.name === "db.timeout")).toBe(false);
    expect(lone.interrupts).toBe(0);
    expect(lone.timedOut).toBe(false);
  });

  test("choice points are held between an act and its turn, and ids are unique across both", async () => {
    // Catches: (1) the gates picking in the gap between an act's reply and the next turn, where
    // the act's log has already been read and the turn's begin replaces the decisions, so the
    // token loses them; (2) begin() resetting connection ids inside a step, so a statement parked
    // in the act shares an id (and label map slot) with one submitted during the turn.
    const runStep = async (actSchedule: Schedule | undefined, turnSchedule: Schedule | undefined) => {
      const server = new FakeServer();
      server.replyDelayMs = 30;
      const gates = new DbGates(FAST);
      gates.beginStep();
      gates.begin(actSchedule);
      gates.resume();
      const c1 = new Client(server, gates);
      const c2 = new Client(server, gates);
      const c3 = new Client(server, gates);
      const c4 = new Client(server, gates);
      // c2's BEGIN runs; c1's stays parked when the act's window closes.
      const acted = Promise.all([c1.begin(), c2.begin()]);
      acted.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 10));
      gates.takeEvents();
      const actLog = gates.log();
      gates.pause();

      // The app starts these after the act returned but before the turn arrives: they must stay
      // parked until the turn resumes the gates.
      const gap = Promise.all([c3.read("g"), c4.read("g")]);
      gap.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 10));
      const gapDecisions = gates.log().decisions.length - actLog.decisions.length;

      // The turn begins, and only then does c2 submit its next statement: its id must not
      // repeat c2's BEGIN from the act.
      gates.begin(turnSchedule);
      const during = c2.commit();
      during.catch(() => {});
      gates.resume();
      await idle(gates);
      await Promise.all([acted, gap, during]);
      const turnEvents = gates.takeEvents();
      const turnLog = gates.log();
      gates.teardown();
      return { actLog, turnLog, gapDecisions, turnOrder: releases(turnEvents) };
    };

    const actSchedule: Schedule = { replay: [{ at: 0, pick: 1 }] };
    const first = await runStep(actSchedule, undefined);
    expect(first.gapDecisions).toBe(0);
    expect([...first.turnOrder].sort()).toEqual(["c1: BEGIN", "c2: COMMIT", "c3: READ", "c4: READ"]);
    // The act ran c2's BEGIN and left c1's parked; the turn's ids continue after both.
    expect(first.actLog.labels).toMatchObject({ "1000001": "c1: BEGIN", "2000001": "c2: BEGIN" });
    expect(first.turnLog.labels).toMatchObject({ "2000002": "c2: COMMIT" });
    // A statement parked in the act keeps its id in the turn, under the same label; no id may
    // name two different statements.
    for (const [id, label] of Object.entries(first.turnLog.labels ?? {})) {
      const before = first.actLog.labels?.[id];
      if (before !== undefined) expect(label).toBe(before);
    }

    // Replaying the turn's own decisions repeats the same order.
    const replay = await runStep(actSchedule, { replay: addressed(first.turnLog) });
    expect(replay.turnOrder).toEqual(first.turnOrder);
    expect(replay.turnLog).toEqual(first.turnLog);
  });

  test("abort fails queued submissions, stops choice points, and runs its listeners once", async () => {
    // Catches: an abort that leaves a parked submission pending (a host's close then hangs on it),
    // runs a listener twice, or lets a later submit still become a choice point.
    const server = new FakeServer();
    const gates = new DbGates(FAST);
    gates.beginStep();
    gates.begin(undefined);
    const c1 = new Client(server, gates);
    const c2 = new Client(server, gates);
    let aborted = 0;
    const stop = gates.onAbort(() => {
      aborted++;
    });
    server.hang = true;
    c1.request("SELECT slow").promise.catch(() => {});
    const queued = c2.request("SELECT queued");
    await new Promise((resolve) => setTimeout(resolve, 20));

    gates.abort();
    gates.abort();
    await expect(queued.promise).rejects.toThrow("aborted");
    await expect(c2.request("SELECT later").promise).rejects.toThrow("aborted");
    expect(aborted).toBe(1);
    expect(await gates.settle()).toMatchObject({ settled: false, reason: "teardown" });

    let late = 0;
    gates.onAbort(() => {
      late++;
    });
    expect(late).toBe(1);
    stop();
    gates.teardown();
  });

  test("onStall reports a cleared stall so a host can drop its timer", async () => {
    // Catches: reporting a stall once and never clearing it, so a host's grace timer fails an act
    // that recovered inside the grace.
    const server = new FakeServer();
    const gates = new DbGates({ ...FAST, onStuck: "fail", weightSettleMs: 0 });
    gates.beginStep();
    gates.begin(undefined);
    const holder = new Client(server, gates);
    const waiter = new Client(server, gates);
    const seen: string[] = [];
    const stop = gates.onStall((outcome) => {
      seen.push(outcome === null ? "clear" : "io");
    });
    await holder.begin();
    await holder.lock("k");
    const waiting = waiter.lock("k");
    waiting.catch(() => {});
    expect(await gates.settle()).toMatchObject({ settled: false, reason: "io" });
    expect(seen).toEqual(["io"]);

    server.replyDelayMs = 20;
    const commit = holder.commit();
    await idle(gates);
    await commit;
    await waiting;
    expect(seen).toEqual(["io", "clear"]);
    stop();
    gates.teardown();
  });

  test("a plain SELECT reported waiting is never killed as a lock-wait timeout", async () => {
    // Catches: killing the probe's false positive (an ordinary read sampled as waiting on a
    // metadata lock) and manufacturing an ER_LOCK_WAIT_TIMEOUT the app never earned.
    const server = new FakeServer();
    const gates = new DbGates({ ...FAST, ioDeadlineMs: 250 });
    gates.beginStep();
    gates.begin(undefined);
    const holder = new Client(server, gates);
    const reader = new Client(server, gates);
    await holder.request("LOCK k").promise;
    reader.request("SELECT * FROM k").promise.catch(() => {});
    const settle = await gates.settle();
    const trace = gates.takeEvents();
    const interrupts = server.interrupts;
    gates.teardown();

    expect(settle).toMatchObject({ settled: false, reason: "io" });
    expect(settle.pendingIo).toEqual(["c2: SELECT k is marked waiting but its statement takes no lock"]);
    expect(trace.filter((event) => event.name === "db.timeout")).toHaveLength(0);
    expect(interrupts).toBe(0);
  });

  test("a locking read that waits is still timed out", async () => {
    // Catches: refusing every victim, so a real row-lock wait hangs instead of becoming the
    // timeout tear chose.
    const server = new FakeServer();
    const gates = new DbGates({ ...FAST, ioDeadlineMs: 250 });
    gates.beginStep();
    gates.begin(undefined);
    const holder = new Client(server, gates);
    const waiter = new Client(server, gates);
    await holder.request("LOCK k").promise;
    const waiting = waiter.lockForUpdate("k");
    await idle(gates);
    await expect(waiting.promise).rejects.toThrow("Lock wait timeout");
    const trace = gates.takeEvents();
    gates.teardown();

    expect(waiting.handle.timedOut()).toBe(true);
    expect(trace.filter((event) => event.name === "db.timeout")).toHaveLength(1);
    expect(server.interrupts).toBe(1);
  });

  test("only a statement that is certainly a plain read is refused as a timeout victim", async () => {
    // Catches: looking only at the first token, so a CTE over DML, a multi-statement query, a
    // parenthesized locking read, CALL, FLUSH, XA or LOAD looked like a read and a real waiter
    // failed the step instead of getting tear's timeout; and treating a plain read as a waiter.
    const run = async (sql: string) => {
      const gates = new DbGates({ ...FAST, ioDeadlineMs: 30, weightSettleMs: 0 });
      gates.beginStep();
      gates.begin(undefined);
      let interrupts = 0;
      const probe: LockProbe = {
        snapshot: async () => ({ waiting: new Set(["s1"]), edges: [["s1", "s2"]] }),
        interrupt: async () => {
          interrupts++;
        },
        close: () => {},
      };
      gates.connection({ serverId: () => "s1", probe }).submit({
        sql,
        gated: true,
        send: () => {},
        fail: () => {},
      });
      const settle = await gates.settle();
      const timedOut = gates.takeEvents().filter((event) => event.name === "db.timeout").length;
      // Read before teardown, which interrupts whatever is still waiting on the probe.
      const interrupted = interrupts;
      gates.teardown();
      return { pendingIo: settle.settled ? [] : settle.pendingIo, timedOut, interrupts: interrupted };
    };

    const plain = [
      "SELECT * FROM accounts WHERE id = 1",
      "SHOW TABLES",
      "DESCRIBE accounts",
      "EXPLAIN SELECT * FROM accounts",
      "VALUES ROW(1)",
      "TABLE accounts",
      "SELECT 1; SELECT * FROM accounts",
      "WITH c AS (SELECT * FROM accounts) SELECT * FROM c",
      "(SELECT * FROM accounts)",
    ];
    for (const sql of plain) {
      const got = await run(sql);
      expect(got.timedOut, sql).toBe(0);
      expect(got.interrupts, sql).toBe(0);
      expect(got.pendingIo.join(" "), sql).toContain("takes no lock");
    }

    const locking = [
      "SELECT * FROM accounts WHERE id = 1 FOR UPDATE",
      "(SELECT * FROM accounts WHERE id = 1 FOR UPDATE)",
      "WITH c AS (SELECT 1) UPDATE accounts SET balance = 0",
      "WITH c AS (SELECT 1) SELECT * FROM accounts FOR UPDATE",
      "BEGIN; UPDATE accounts SET balance = 0",
      "SET @x = 1; SELECT * FROM accounts FOR UPDATE",
      "CALL transfer(1)",
      "FLUSH TABLES WITH READ LOCK",
      "OPTIMIZE TABLE accounts",
      "ANALYZE TABLE accounts",
      "XA START 'x'",
      "LOAD DATA INFILE 'x' INTO TABLE accounts",
      "LOCK TABLES accounts WRITE",
      "INSERT INTO accounts VALUES (1)",
      "SELECT GET_LOCK('x', 10)",
      "EXPLAIN ANALYZE UPDATE accounts SET balance = 0",
      "",
    ];
    for (const sql of locking) {
      const got = await run(sql);
      expect(got.timedOut, sql).toBe(1);
      expect(got.interrupts, sql).toBe(1);
    }
  });

  test("a db.gate lands after the connection events already buffered", async () => {
    // Catches: pushing a connection-less event straight into the trace, ahead of a db.done
    // another connection already produced in the same batch.
    const gates = new DbGates(FAST);
    gates.beginStep();
    gates.begin(undefined);
    const conn = gates.connection({ serverId: () => "s1", probe: noWaitProbe() });
    let handle!: StatementHandle;
    let sent = false;
    handle = conn.submit({
      sql: "SELECT 1",
      gated: true,
      send: () => {
        sent = true;
      },
      fail: () => {},
    });
    await until(() => sent, "the statement to be sent");
    handle.done();
    const gate = gates.reached("checkpoint");
    gate.catch(() => {});
    const names = gates.takeEvents().map((event) => event.name);
    gates.teardown();

    expect(names).toContain("db.done");
    expect(names).toContain("db.gate");
    expect(names.indexOf("db.done")).toBeLessThan(names.indexOf("db.gate"));
  });

  test("a read-only hook releases gated statements in default order without decisions", async () => {
    // Catches: leaving the gates paused while observe/check reads through the app's own pool,
    // so the read is parked and the host call hangs; and taking a choice point (or a different
    // order) for work that a read-only hook sent.
    const gates = new DbGates({ ...FAST, weightSettleMs: 0 });
    gates.beginStep();
    gates.begin(undefined);
    gates.resume();
    // A request's reply pauses the gates: the hook's reads start with nothing driving them.
    gates.pause();
    const released: string[] = [];
    const make = (name: string) =>
      gates.connection({ serverId: () => name, probe: noWaitProbe() });
    const c1 = make("s1");
    const c2 = make("s2");
    const submit = (conn: GatedConnection, sql: string) => {
      let handle!: StatementHandle;
      const done = new Promise<void>((resolve, reject) => {
        handle = conn.submit({
          sql,
          gated: true,
          send: () => {
            released.push(conn.name + ": " + sql);
            setTimeout(() => {
              handle.done();
              resolve();
            }, 1);
          },
          fail: reject,
        });
      });
      done.catch(() => {});
      return done;
    };
    // c2 arrives before c1: the default order, not arrival order, must win.
    const second = submit(c2, "SELECT 2");
    const first = submit(c1, "SELECT 1");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const before = gates.log();
    expect(released).toEqual([]);
    expect(await gates.settle()).toMatchObject({ settled: false, reason: "io" });

    gates.beginObserve();
    const settle = await gates.settle();
    const both = await Promise.race([
      Promise.all([first, second]).then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 500)),
    ]);
    expect(both).toBe(true);
    const events = gates.takeEvents();
    const after = gates.log();
    gates.endObserve();
    gates.teardown();

    expect(settle).toMatchObject({ settled: true, reason: "idle" });
    expect(released).toEqual(["c1: SELECT 1", "c2: SELECT 2"]);
    expect(events.filter((event) => event.name === "db.release")).toHaveLength(2);
    expect(after).toEqual(before);
  });

});

describe("the planted check-then-debit race", () => {
  // Catches: a gates implementation that does not order ready statements at all. Without the
  // gate's default order both debits read 100 and the balance ends at 90; with it, c1's write
  // always runs before c2's read and the balance is 80. A random schedule reproduces the lost
  // update, proving the fake server really can lose it and the gates are what prevents it.
  const debit = async (client: Client): Promise<void> => {
    await client.begin();
    const balance = await client.read("accounts");
    await client.write("accounts", balance - 10);
    await client.commit();
  };

  const gatedDebits = async (schedule: Schedule | undefined) => {
    const server = new FakeServer();
    server.data.set("accounts", 100);
    const gates = new DbGates(FAST);
    gates.begin(schedule);
    const c1 = new Client(server, gates);
    const c2 = new Client(server, gates);
    const app = Promise.all([debit(c1), debit(c2)]);
    app.catch(() => {});
    const settle = await gates.settle();
    await app;
    const value = server.data.get("accounts");
    const log: ScheduleLog = gates.log();
    gates.teardown();
    return { settle, value, log };
  };

  const ungatedDebits = async (): Promise<number> => {
    const server = new FakeServer();
    server.data.set("accounts", 100);
    const c1 = new Client(server, null);
    const c2 = new Client(server, null);
    await Promise.all([debit(c1), debit(c2)]);
    return server.data.get("accounts")!;
  };

  test("the default order prevents it, a random seed finds it, and without the gate it happens", async () => {
    for (let run = 0; run < 3; run++) {
      const trial = await gatedDebits(undefined);
      expect(trial.settle).toMatchObject({ settled: true, reason: "idle" });
      expect(trial.value).toBe(80);
      expect(trial.log.decisions.every((decision) => decision.pick === 0)).toBe(true);
    }

    let lost: Awaited<ReturnType<typeof gatedDebits>> | null = null;
    for (let seed = 0n; seed < 256n && lost === null; seed++) {
      const trial = await gatedDebits({ strategy: "random", seed });
      if (trial.value === 90) lost = trial;
    }
    expect(lost).not.toBeNull();
    expect(lost!.log.decisions.some((decision) => decision.pick !== 0)).toBe(true);

    expect(await ungatedDebits()).toBe(90);
  });
});

describe("summarizeSql", () => {
  test("names the leading keyword and first table without values or quoting", () => {
    // Catches: leaking literals or quoting into labels, which would make replays label-drift.
    const table: ReadonlyArray<readonly [string, string]> = [
      ["SELECT * FROM accounts", "SELECT accounts"],
      ["select id from accounts where id = 7", "SELECT accounts"],
      ["SELECT * FROM `accounts` FOR UPDATE", "SELECT accounts FOR UPDATE"],
      ["SELECT * FROM `t\\` FOR UPDATE", "SELECT t\\ FOR UPDATE"],
      ["SELECT * FROM `a\\`.`b` WHERE x = 'FROM nope'", "SELECT b"],
      ["SELECT * FROM `shop`.`accounts` WHERE x = 'FROM nope'", "SELECT accounts"],
      ['SELECT * FROM "weird table"', "SELECT weird table"],
      ["SELECT * FROM accounts FOR SHARE", "SELECT accounts FOR SHARE"],
      ["SELECT * FROM accounts LOCK IN SHARE MODE", "SELECT accounts LOCK IN SHARE MODE"],
      ["SELECT 1", "SELECT"],
      ["SELECT * FROM (SELECT 1) t", "SELECT"],
      ["/* hint */ select\n * from\n shop.tbl\n where note = 'x'", "SELECT tbl"],
      ["-- leading\nUPDATE accounts SET balance = balance - 10", "UPDATE accounts"],
      ["UPDATE LOW_PRIORITY accounts SET a = 'x'", "UPDATE accounts"],
      ['UPDATE "accounts" SET a = 1', "UPDATE accounts"],
      ["INSERT INTO ledger (id) VALUES (1)", "INSERT ledger"],
      ["INSERT ledger VALUES (1)", "INSERT ledger"],
      ["REPLACE INTO ledger VALUES (1)", "REPLACE ledger"],
      ["DELETE FROM holds WHERE id = 3", "DELETE holds"],
      ["DELETE QUICK FROM holds", "DELETE holds"],
      ["START TRANSACTION", "BEGIN"],
      ["BEGIN", "BEGIN"],
      ["COMMIT", "COMMIT"],
      ["ROLLBACK TO SAVEPOINT s1", "ROLLBACK"],
      ["SAVEPOINT s1", "SAVEPOINT"],
      ["SET autocommit = 0", "SET"],
      ["", "STATEMENT"],
      ["(SELECT 1)", "STATEMENT"],
    ];
    for (const [sql, summary] of table) expect(summarizeSql(sql)).toBe(summary);
  });

  test("generated statements keep their values and quotes out", () => {
    // Catches: taking the first words blindly, so a literal after the table leaks into the label.
    const tables = ["accounts", "`shop`.`ledger`", '"holds"', "`weird table`"] as const;
    const names = ["accounts", "ledger", "holds", "weird table"] as const;
    for (let i = 0; i < 48; i++) {
      const which = i % tables.length;
      const secret = `SECRET_${i}`;
      const sql = `SELECT * FROM ${tables[which]} WHERE note = '${secret}' AND id = ${i}`;
      const summary = summarizeSql(sql);
      expect(summary).toBe(`SELECT ${names[which]}`);
      expect(summary).not.toContain(secret);
      expect(summary).not.toContain("'");
      expect(summary).not.toContain("\n");
    }
  });
});
