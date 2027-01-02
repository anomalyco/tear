/**
 * `/<fid|bare>/<name>/<path>` goes to that object's `fetch`. `Fid` holds transactions that send
 * output, alarms rescheduled behind a closed gate, storage operations racing `sql.exec`, and
 * hibernated WebSockets whose `webSocketClose` answers a client's close (object `answer`), crashes
 * after closing (`crash`), fetches first (`slow`) or doesn't close (any other name). `Bare`
 * accepts WebSockets and has no `webSocketClose`.
 */
import type { DurableObjectNamespace, DurableObjectState, DurableObjectStorage, HibernatableWebSocket } from "../../../src/state.ts";
import { log } from "../log.ts";

interface Env {
  readonly FID: DurableObjectNamespace;
  readonly BARE: DurableObjectNamespace;
  readonly PAYMENTS_URL: string;
}

type Pair = new () => [unknown, unknown];
type UpgradeResponse = new (b: null, i: unknown) => Response;

function accept(state: DurableObjectState): Response {
  const pair = new (globalThis as unknown as { WebSocketPair: Pair }).WebSocketPair();
  state.acceptWebSocket(pair[1]);
  return new (Response as unknown as UpgradeResponse)(null, { status: 101, webSocket: pair[0] });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const [, binding, name, ...rest] = url.pathname.split("/");
    const ns = binding === "fid" ? env.FID : binding === "bare" ? env.BARE : null;
    if (ns === null || name === undefined) return new Response("no such binding", { status: 404 });
    const stub = ns.get(ns.idFromName(name));
    if (rest[0] === "ws") return stub.fetch("http://do.internal/ws", { headers: req.headers });
    const body = req.method === "GET" ? undefined : await req.text();
    return stub.fetch(`http://do.internal/${rest.join("/")}${url.search}`, { method: req.method, body });
  },
};

/** The alarm change `via` a storage object, inside an `inner` transaction inside a `transaction()`. */
export interface NestedAlarm {
  via: "txn" | "storage";
  then: "delete" | "set" | "nothing";
  at: string;
  inner: "transactionSync" | "transaction";
  innerEnds: "commit" | "throw";
  outerEnds: "commit" | "throw" | "rollback";
  /** When the alarm comes due: before the outer transaction, in it, or in the inner one (async only). */
  due: "before" | "during" | "inside";
}

export async function nestedAlarm(storage: DurableObjectStorage, c: NestedAlarm, untilDue: () => Promise<unknown>): Promise<void> {
  if (c.due === "before") await untilDue();
  await storage
    .transaction(async (txn) => {
      if (c.due === "during") await untilDue();
      const change = () => {
        const s = c.via === "txn" ? txn : storage;
        if (c.then === "delete") void s.deleteAlarm();
        if (c.then === "set") void s.setAlarm(Number(c.at));
        if (c.innerEnds === "throw") throw new Error("undo inner");
      };
      try {
        if (c.inner === "transactionSync") storage.transactionSync(change);
        else
          await storage.transaction(async () => {
            if (c.due === "inside") await untilDue();
            change();
          });
      } catch {
        // The inner one rolled back.
      }
      if (c.outerEnds === "throw") throw new Error("undo outer");
      if (c.outerEnds === "rollback") txn.rollback();
    })
    .catch(() => {});
}

/** One `transactionSync` case: what it returned or threw, and the rows and the key it left. */
async function txnSync(storage: DurableObjectState["storage"], name: string): Promise<unknown> {
  const add = (k: string) => storage.sql.exec("insert into s values (?)", k);
  const fail = () => {
    throw new Error("undo");
  };
  const cases: Record<string, () => unknown> = {
    commit: () => storage.transactionSync(() => (add("a"), 7)),
    throw: () => storage.transactionSync(() => (add("a"), fail())),
    constraint: () => storage.transactionSync(() => (add("a"), add("a"))),
    "inner-throws": () =>
      storage.transactionSync(() => {
        add("a");
        try {
          storage.transactionSync(() => (add("b"), fail()));
        } catch {
          add("c");
        }
      }),
    "outer-throws": () => storage.transactionSync(() => (storage.transactionSync(() => add("b")), fail())),
    // The savepoint commits when the closure returns its promise: a later rejection undoes nothing.
    async: () => storage.transactionSync(async () => (add("a"), await null, add("b"), fail())),
    "put-inside": () => storage.transactionSync(() => (void storage.put("k", 1), fail())),
    "put-before": () => {
      void storage.put("k", 1);
      storage.transactionSync(fail);
    },
    "in-transaction": () =>
      storage.transaction(async () => {
        add("a");
        try {
          storage.transactionSync(() => (add("b"), fail()));
        } catch {
          add("c");
        }
      }),
    "transaction-throws": () => storage.transaction(async () => (storage.transactionSync(() => add("a")), fail())),
    "put-after-transaction": async () => {
      await storage.transaction(async () => add("a"));
      const put = storage.put("k", 1);
      storage.transactionSync(() => void storage.delete("k"));
      await put;
    },
    "no-closure": () => storage.transactionSync(undefined as never),
  };
  storage.sql.exec("create table s (k text primary key)");
  let result: unknown;
  try {
    result = (await cases[name]!()) ?? null;
  } catch (err) {
    result = (err as Error).message;
  }
  const rows = storage.sql.exec<{ k: string }>("select k from s order by k").toArray();
  return { result, rows: rows.map((r) => r.k).join(""), k: (await storage.get("k")) ?? null };
}

/** One `ctx.storage.kv` case: what it gives, or the error it throws. */
async function kvCase(storage: DurableObjectStorage, name: string): Promise<unknown> {
  const { kv } = storage;
  const keys = (entries: Iterable<[string, unknown]>) => [...entries].map(([k]) => k).join("");
  const cases: Record<string, () => unknown> = {
    property: () => ({ ...Object.getOwnPropertyDescriptor(storage, "kv"), value: storage.kv === kv }),
    values: () => {
      const value = { at: new Date(5), map: new Map([[1, 2]]) };
      kv.put("v", value);
      value.map.clear();
      const stored = kv.get<typeof value>("v")!;
      return [stored.at.getTime(), stored.map.get(1), kv.get("none") === undefined, kv.delete("v"), kv.delete("v")];
    },
    "put undefined": () => (kv.put("u", undefined), [keys(kv.list({ prefix: "u" })), kv.get("u") === undefined]),
    "undefined key": () => (kv.put(undefined as never, "u"), [kv.get("undefined"), kv.get(undefined as never)]),
    "put an object": () => (kv as unknown as { put(entries: object): void }).put({ a: 1 }),
    "put nothing": () => (kv as unknown as { put(): void }).put(),
    "detached method": () => {
      const { get } = kv;
      return get("a");
    },
    list: () =>
      [{}, { prefix: "b" }, { start: "b", end: "d" }, { startAfter: "b" }, { limit: 2 }, { reverse: true, limit: 2 }, { reverse: true, start: "b", end: "d" }, { prefix: "b", startAfter: "b" }].map((o) => keys(kv.list(o))),
    "list limit 0": () => kv.list({ limit: 0 }),
    "list limit over 32 bits": () => kv.list({ limit: 2 ** 32 + 1 }),
    "list iterator": () => {
      const entries = kv.list();
      return ["return" in entries, "map" in entries, entries[Symbol.iterator]() === entries];
    },
    "list limit Infinity": () => kv.list({ limit: Infinity }),
    "list start and startAfter": () => kv.list({ start: "a", startAfter: "b" }),
    "write while listing": () => {
      const seen = [];
      for (const [k, v] of kv.list()) {
        seen.push(`${k}${v}`);
        if (k !== "a") continue;
        kv.put("b", "new");
        kv.delete("c");
        void storage.put("e", "new");
      }
      return seen.join();
    },
    "write after list": () => {
      const none = kv.list({ prefix: "e" });
      kv.put("e", "new");
      const seen = [...none];
      const entries = kv.list({ start: "a", limit: 2 });
      kv.delete("a");
      return [...seen, ...entries];
    },
    "break, then the rest": () => {
      const entries = kv.list();
      for (const _ of entries) break;
      return keys(entries);
    },
    "list while listing": () => {
      for (const _ of kv.list()) keys(kv.list({ prefix: "b" }));
    },
    "storage.list limit 0": () => storage.list({ limit: 0 }),
    "storage.list limit -1": () => storage.list({ limit: -1 }),
    "storage.list limit over 32 bits": () => storage.list({ limit: 2 ** 32 + 1 }),
    "storage.list limit Infinity": () => storage.list({ limit: Infinity }),
    "storage.list start and startAfter": () => storage.list({ start: "a", startAfter: "b" }),
    "storage.list limit 2": async () => [...(await storage.list({ limit: 2 })).keys()].join(""),
    "storage.list while listing": async () => {
      const entries = kv.list();
      await storage.list();
      keys(entries);
    },
    // Each sees what the other API issued before it, awaited or not.
    order: async () => {
      void storage.put("a", "put");
      const seen = [kv.get("a")];
      const got = storage.get("a");
      kv.put("a", "kv");
      const put = storage.put("a", "last");
      seen.push(await got, kv.get("a"));
      await put;
      const deleted = storage.delete("a");
      seen.push(kv.get("a") ?? null, kv.get("a") ?? null, await deleted);
      return seen;
    },
    transactionSync: () => {
      try {
        storage.transactionSync(() => {
          kv.put("a", "undone");
          kv.delete("b");
          throw new Error("undo");
        });
      } catch {
        return [kv.get("a"), kv.get("b")];
      }
    },
    transaction: async () => {
      const undone = storage
        .transaction(async (txn) => {
          kv.put("a", "undone");
          await txn.put("b", "undone");
          throw new Error(`undo ${kv.get("b")} ${(txn as { kv?: unknown }).kv}`);
        })
        .catch((err: Error) => kv.put("error", err.message));
      // It completes together with what the transaction waits for before it begins.
      await storage.get("c").then(() => kv.put("c", "before"));
      await undone;
      return [kv.get("a"), kv.get("b"), kv.get("c"), kv.get("error")];
    },
  };
  for (const k of ["a", "b", "c", "d"]) kv.put(k, k);
  await storage.sync();
  try {
    return (await cases[name]!()) ?? null;
  } catch (err) {
    return `${(err as Error).name}: ${(err as Error).message}`;
  }
}

export class Fid {
  readonly state: DurableObjectState;
  readonly env: Env;
  onAlarm: (() => Promise<void>) | null = null;

  constructor(
    state: DurableObjectState,
    env: Env,
  ) {
    this.state = state;
    this.env = env;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const q = url.searchParams;
    const storage = this.state.storage;
    const notify = (body: string) => fetch(`${this.env.PAYMENTS_URL}/notify`, { method: "POST", body });
    switch (url.pathname) {
      case "/ws":
        return accept(this.state);
      case "/sockets":
        return Response.json({ all: this.state.getWebSockets().length, closed: (await storage.get("closed")) ?? null });
      case "/enter":
        log.push("R:enter");
        return new Response("ok");
      case "/bcw":
        await this.state.blockConcurrencyWhile(async () => {
          await fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST" });
          if (q.get("abort") !== null) this.state.abort("crash");
        });
        return new Response("ok");
      case "/txn-fetch": {
        // A write, then a fetch awaited inside the open transaction, then it commits or rolls back.
        const how = q.get("how") ?? "commit";
        try {
          await storage.transaction(async (txn) => {
            await txn.put("a", 1);
            const res = await fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST" });
            log.push(`txn:fetched:${await res.text()}`);
            if (how === "rollback") txn.rollback();
            if (how === "throw") throw new Error("tx-rolled-back");
          });
        } catch (err) {
          log.push(`txn:${(err as Error).message}`);
        }
        return Response.json({ a: (await storage.get("a")) ?? null });
      }
      case "/txn-then-notify":
        // Output sent once the transaction returned waits for its commit; a crash first loses both.
        await storage.transaction(async (txn) => {
          await txn.put("saved", true);
        });
        void notify("committed").catch(() => {});
        if (q.get("crash") !== null) this.state.abort("crash");
        return new Response("ok");
      case "/txn-unawaited": {
        // A put not awaited inside the transaction: part of it, committed or undone with it.
        const how = q.get("how") ?? "commit";
        let afterRollback: string | null = null;
        try {
          await storage.transaction(async (txn) => {
            void txn.put("u", 1);
            if (how === "throw") throw new Error("tx-rolled-back");
            if (how === "rollback") {
              txn.rollback();
              afterRollback = await txn.get("u").then(
                () => "resolved",
                (err: Error) => err.message,
              );
            }
          });
        } catch (err) {
          log.push(`txn:${(err as Error).message}`);
        }
        return Response.json({ u: (await storage.get("u")) ?? null, afterRollback });
      }
      case "/alarm-set":
        await storage.setAlarm(Number(q.get("at")));
        return new Response("ok");
      case "/alarm-moves-itself":
        // The alarm's handler moves it in a transaction(), then waits there, in the inner one or the outer.
        this.onAlarm = async () => {
          const wait = () => fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST" });
          const look = async (s: { getAlarm(): Promise<number | null> }) => void log.push(`getAlarm:${await s.getAlarm()}`);
          const ends = q.get("ends");
          await storage
            .transaction(async (txn) => {
              await storage
                .transaction(async (inner) => {
                  await inner.setAlarm(Number(q.get("to")));
                  if (ends === "inner throws") {
                    await wait();
                    throw new Error("undo inner");
                  }
                })
                .catch(() => {});
              if (ends !== "inner throws") await wait();
              await look(txn);
              if (ends === "throw") throw new Error("undo");
              if (ends === "rollback") txn.rollback();
            })
            .catch(() => {});
          await look(storage);
        };
        await storage.setAlarm(Number(q.get("at")));
        return new Response("ok");
      case "/alarm-sets-next":
        // The alarm's handler sets the next one behind a closed gate, across a fetch.
        this.onAlarm = async () => {
          await this.state.blockConcurrencyWhile(async () => {
            await storage.setAlarm(Number(q.get("to")));
            await fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST" });
          });
          if (q.get("ends") === "throw") throw new Error("failed on purpose");
        };
        await storage.setAlarm(Number(q.get("at")));
        return new Response("ok");
      case "/bcw-alarm":
        // Behind a closed gate (across a fetch), the alarm is deleted or moved to `at`.
        await this.state.blockConcurrencyWhile(async () => {
          await fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST" });
          if (q.get("then") === "delete") await storage.deleteAlarm();
          else await storage.setAlarm(Number(q.get("at")));
        });
        log.push("bcw:done");
        return new Response("ok");
      case "/bcw-txn-alarm":
        // Behind a closed gate, a transaction deletes or moves the alarm, then rolls back.
        await this.state.blockConcurrencyWhile(async () => {
          await fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST" });
          try {
            await storage.transaction(async (txn) => {
              if (q.get("then") === "delete") await txn.deleteAlarm();
              else await txn.setAlarm(Number(q.get("at")));
              if (q.get("how") === "rollback") txn.rollback();
              else throw new Error("undo");
            });
          } catch {
            // Rolled back.
          }
        });
        log.push("bcw:done");
        return new Response("ok");
      case "/bcw-sync-alarm":
        // Behind a closed gate, a transactionSync deletes or moves the alarm, then commits or throws.
        await this.state.blockConcurrencyWhile(async () => {
          await fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST" });
          try {
            storage.transactionSync(() => {
              if (q.get("then") === "delete") void storage.deleteAlarm();
              else void storage.setAlarm(Number(q.get("at")));
              if (q.get("how") === "throw") throw new Error("undo");
            });
          } catch {
            // Rolled back.
          }
        });
        log.push("bcw:done");
        return new Response("ok");
      case "/bcw-moved-alarm":
        // Behind a closed gate, a transaction() moves the alarm that waits there, then awaits a fetch.
        await this.state.blockConcurrencyWhile(async () => {
          const wait = () => fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST" });
          await wait();
          await storage
            .transaction(async (txn) => {
              const at = Number(q.get("at"));
              const undo = () => {
                if (q.has("undo")) throw new Error("undo inner");
              };
              try {
                if (q.get("via") === "sync") storage.transactionSync(() => (void storage.setAlarm(at), undo()));
                else if (q.get("via") === "nested") await storage.transaction((inner) => inner.setAlarm(at).then(undo));
                else await txn.setAlarm(at);
              } catch {
                // The inner one rolled back.
              }
              await wait();
              log.push(`getAlarm:${await txn.getAlarm()}`);
              if (q.get("ends") === "throw") throw new Error("undo");
            })
            .catch(() => {});
        });
        log.push("bcw:done");
        return new Response("ok");
      case "/bcw-nested-alarm":
        // Behind a closed gate, a transaction changes the alarm in an inner one; each commits or throws.
        await this.state.blockConcurrencyWhile(async () => {
          await nestedAlarm(storage, Object.fromEntries(q) as unknown as NestedAlarm, () => fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST" }));
        });
        log.push("bcw:done");
        return new Response("ok");
      case "/txn-sync":
        return Response.json(await txnSync(storage, q.get("case")!));
      case "/kv":
        return Response.json(await kvCase(storage, q.get("case")!));
      case "/kv-bad-argument":
        // Without SQLite, that's the error, not these arguments.
        if (q.get("call") === "put") storage.kv.put("a", () => {});
        else storage.kv.list({ limit: 0 });
        return new Response("unreachable");
      case "/kv-among-others": {
        // Operations of both APIs, none awaited, and output after them; then a crash.
        const { kv } = storage;
        const op = q.get("op");
        if (op === "await put" || op === "await sync") {
          const put = storage.put("a", 1);
          const sync = storage.sync();
          void notify("saved").catch(() => {});
          kv.put("b", 1);
          await (op === "await put" ? put : sync);
          this.state.abort("crash");
        }
        if (op !== "none") kv.put("a", 1);
        void (op === "get" ? storage.get("a") : op === "setAlarm" ? storage.setAlarm(4e12) : storage.put("b", 1));
        if (op === "none") kv.get("z");
        else kv.put("c", 1);
        void notify("saved").catch(() => {});
        this.state.abort("crash");
        return new Response("ok");
      }
      case "/kv-then-notify":
        // Output that claims a write through `kv`, not confirmed yet; a crash first loses both.
        storage.kv.put("saved", storage.kv.get("saved") ?? 1);
        storage.kv.put("saved", storage.kv.get<number>("saved")! + 1);
        void notify("saved").catch(() => {});
        if (q.get("crash") === "synced") await storage.sync();
        if (q.get("crash") !== null) this.state.abort("crash");
        return new Response("ok");
      case "/abort-first":
        // A crash just before a transaction begins (the object's own, or one nested in it), or in blockConcurrencyWhile.
        if (q.get("in") === "blockConcurrencyWhile") {
          await this.state.blockConcurrencyWhile(async () => {
            try {
              this.state.abort("crash");
            } catch {}
          });
        }
        if (q.get("in") === "transaction") {
          void storage.transaction(async () => {}).catch(() => {});
          this.state.abort("crash");
        }
        await storage.transaction(async (txn) => {
          void txn.put("a", 1).then(() => this.state.abort("crash")).catch(() => {});
          await storage.transaction(async () => {});
        });
        return new Response("unreachable");
      case "/txn-sync-abort":
        storage.sql.exec("create table s (k text)");
        storage.transactionSync(() => {
          storage.sql.exec("insert into s values ('lost')");
          this.state.abort("mid-transaction");
        });
        return new Response("unreachable");
      case "/txn-sync-rows":
        return Response.json(storage.sql.exec("select k from s").toArray());
      case "/txn-ddl-then-notify":
        // A transaction that only changes the schema commits as a write too.
        await storage.transaction(async () => {
          storage.sql.exec("create table ddl_t (a)");
        });
        void notify("ddl").catch(() => {});
        if (q.get("crash") !== null) this.state.abort("crash");
        return new Response("ok");
      case "/delete-all-then-sql": {
        storage.sql.exec("create table if not exists old_t (a)");
        await storage.put("k", 1);
        const cleared = storage.deleteAll();
        storage.sql.exec("create table keep_me (a)");
        storage.sql.exec("insert into keep_me values (1)");
        await cleared;
        const tables = storage.sql
          .exec<{ name: string }>("select name from sqlite_master where type = 'table' and name not like '\\_%' escape '\\' order by name")
          .toArray()
          .map((r) => r.name);
        return Response.json({ tables, k: (await storage.get("k")) ?? null });
      }
      case "/put-then-sql": {
        // A put not awaited, then sql.exec reading a table the put's own deleteAll cleared first.
        storage.sql.exec("create table if not exists t (a)");
        storage.sql.exec("insert into t values (1)");
        const cleared = storage.deleteAll();
        const sees = storage.sql.exec("select name from sqlite_master where name = 't'").toArray().length;
        await cleared;
        return Response.json({ tableVisibleAfterDeleteAll: sees === 1 });
      }
      default:
        return new Response("no such path", { status: 404 });
    }
  }

  async alarm(): Promise<void> {
    log.push(`alarm:${Date.now()}`);
    const run = this.onAlarm;
    this.onAlarm = null;
    await run?.();
  }

  async webSocketClose(ws: HibernatableWebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    const name = this.state.id.name;
    log.push(`close:${name}:${code}:${reason}:${wasClean}`);
    if (name === "crash") {
      // Its close is held for the write; the crash drops both.
      void this.state.storage.put("closed", { code, reason });
      ws.close(code, reason);
      this.state.abort("crash");
    }
    if (name === "slow") await fetch(`${this.env.PAYMENTS_URL}/slow`, { method: "POST" });
    await this.state.storage.put("closed", { code, reason });
    if (name === "answer") ws.close(code, reason);
  }
}

export class Bare {
  readonly state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(req: Request): Promise<Response> {
    if (new URL(req.url).pathname === "/sockets") return Response.json({ all: this.state.getWebSockets().length });
    return accept(this.state);
  }
}
