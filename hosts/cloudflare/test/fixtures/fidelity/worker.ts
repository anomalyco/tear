/**
 * `/<fid|bare>/<name>/<path>` goes to that object's `fetch`. `Fid` holds transactions that send
 * output, alarms rescheduled behind a closed gate, storage operations racing `sql.exec`, and
 * hibernated WebSockets whose `webSocketClose` answers a client's close (object `answer`), crashes
 * after closing (`crash`), fetches first (`slow`) or doesn't close (any other name). `Bare`
 * accepts WebSockets and has no `webSocketClose`.
 */
import type { DurableObjectNamespace, DurableObjectState, HibernatableWebSocket } from "../../../src/state.ts";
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

export class Fid {
  readonly state: DurableObjectState;
  readonly env: Env;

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
