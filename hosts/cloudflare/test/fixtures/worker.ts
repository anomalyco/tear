/**
 * A test Worker: `/<binding>/<name>/<path>` goes to that object's `fetch`. `Counter` and
 * `Probe` are plain classes (run under `effect({ patchBuiltins: true })`, so `fetch` is the
 * node's switch `fetch`); `Efx` is wired as Effect by the tests (`efx.ts`).
 */
import type { D1Database } from "../../src/d1.ts";
import type { KVNamespace } from "../../src/kv.ts";
import type { MessageBatch, Queue } from "../../src/queues.ts";
import type { DurableObjectNamespace, DurableObjectState, HibernatableWebSocket } from "../../src/state.ts";

/** Module state: shared by every object of a class (one isolate per class), reset with its isolate. */
let moduleCounter = 0;

/** Worker response streams the tests start, push, end or error across turns. */
const workerStreams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
const workerStreamCancels: string[] = [];
const workerEncoder = new TextEncoder();

import { log } from "./log.ts";

export { log };

interface Env {
  readonly COUNTER: DurableObjectNamespace;
  readonly PROBE: DurableObjectNamespace;
  readonly EFX: DurableObjectNamespace;
  readonly GATED: DurableObjectNamespace;
  readonly LIVE: DurableObjectNamespace;
  readonly GREETING: string;
  readonly PAYMENTS_URL: string;
  readonly KV: KVNamespace;
  readonly DB: D1Database;
  readonly JOBS: Queue;
  readonly DEAD: Queue;
}

interface Ctx {
  waitUntil(p: Promise<unknown>): void;
}

/** Top-level routes: KV, D1, queues, background work. */
async function route(url: URL, req: Request, env: Env, ctx: Ctx): Promise<Response | null> {
  const q = url.searchParams;
  switch (url.pathname) {
    case "/bad-return":
      return "not a response" as unknown as Response;
    case "/throw":
      throw new Error("worker boom");
    case "/hang":
      return await new Promise<Response>(() => {});
    case "/hang-after-unhooked":
      try {
        await fetch("http://evil.test/leak");
      } catch {
        // The adapter reports the failed request after the handler starts.
      }
      return await new Promise<Response>(() => {});
    case "/wait/timer":
      await new Promise<void>((resolve) => setTimeout(resolve, 60_000));
      return new Response("timer");
    case "/wait/fetch":
      await fetch(`${env.PAYMENTS_URL}/wait`, { method: "POST" });
      return new Response("fetch");
    case "/wait/then-hang":
      await fetch(`${env.PAYMENTS_URL}/wait`, { method: "POST" });
      return await new Promise<Response>(() => {});
    case "/kv/put-ttl":
      await env.KV.put(q.get("key")!, q.get("value")!, { expirationTtl: 60 });
      return new Response("ok");
    case "/ws/outbound-hang":
      await fetch(`${env.PAYMENTS_URL}/ws`, { headers: { Upgrade: "websocket" } });
      return await new Promise<Response>(() => {});
    case "/data-fetch": {
      try {
        const r = await fetch("data:text/plain,hello%20data");
        return new Response(await r.text());
      } catch (err) {
        return new Response(`caught:${err instanceof Error ? err.message : String(err)}`);
      }
    }
    case "/blob-fetch": {
      const url = URL.createObjectURL(new Blob(["hello blob"]));
      try {
        const r = await fetch(url);
        return new Response(await r.text());
      } catch (err) {
        return new Response(`caught:${err instanceof Error ? err.message : String(err)}`);
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    case "/forward-cf": {
      const ns = env.PROBE;
      return ns.get(ns.idFromName("p")).fetch(req);
    }
    case "/new-request-cf": {
      const ns = env.PROBE;
      return ns.get(ns.idFromName("p")).fetch(new Request("http://do.internal/new-request-cf"));
    }
    case "/fetch-url-cf": {
      const ns = env.PROBE;
      return ns.get(ns.idFromName("p")).fetch("http://do.internal/fetch-url-cf");
    }
    case "/ws/forward-cf": {
      const ns = env.PROBE;
      return ns.get(ns.idFromName("p")).fetch(req);
    }
    case "/ws/new-request-cf": {
      const ns = env.PROBE;
      const headers = new Headers({ upgrade: "websocket", connection: "Upgrade" });
      return ns.get(ns.idFromName("p")).fetch(new Request("http://do.internal/ws/new-request-cf", { headers }));
    }
    case "/module":
      moduleCounter += 1;
      return Response.json({ module: moduleCounter });
    case "/kv/put":
      await env.KV.put(q.get("key")!, q.get("value")!);
      return new Response("ok");
    case "/kv/get":
      return Response.json({ value: await env.KV.get(q.get("key")!) });
    case "/d1/now":
      return Response.json(await env.DB.prepare("select CURRENT_TIMESTAMP as ts, unixepoch() as s, random() as r").first());
    case "/q/send":
      await env.JOBS.send({ job: q.get("job") });
      return new Response("sent");
    case "/q/batch":
      await env.JOBS.sendBatch([{ body: { job: "a" } }, { body: { job: "b" } }, { body: { job: "c" } }]);
      return new Response("sent");
    case "/q/delay":
      await env.JOBS.send({ job: q.get("job") }, { delaySeconds: 30 });
      return new Response("sent");
    case "/bg/fetch":
      // Unawaited work, not passed to waitUntil: workerd may cut it once the response is sent.
      void fetch(`${env.PAYMENTS_URL}/background`, { method: "POST", body: "bg" }).then(() => log.push("bg:done"), () => log.push("bg:cut"));
      return new Response("returned");
    case "/bg/wait-until":
      ctx.waitUntil(fetch(`${env.PAYMENTS_URL}/background`, { method: "POST", body: "wu" }).then(() => log.push("wu:done")));
      return new Response("returned");
    case "/bg/stream": {
      // The unawaited fetch reaches the stream head before the Worker answers its caller.
      const r = await fetch(`${env.PAYMENTS_URL}/stream`);
      const reader = r.body?.getReader();
      if (reader !== undefined) void reader.read().catch(() => {});
      return new Response("returned");
    }
    case "/stream/start": {
      const id = q.get("id") ?? "default";
      const initial = q.get("initial");
      const error = q.get("error");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (error !== null) {
            controller.error(new Error(error));
            return;
          }
          workerStreams.set(id, controller);
          if (initial !== null) controller.enqueue(workerEncoder.encode(initial));
        },
        cancel(reason) {
          workerStreamCancels.push(`${id}:${String(reason)}`);
          workerStreams.delete(id);
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    case "/stream/push": {
      const id = q.get("id") ?? "default";
      const controller = workerStreams.get(id);
      if (controller === undefined) return new Response("no stream", { status: 404 });
      for (const text of q.getAll("text")) controller.enqueue(workerEncoder.encode(text));
      return new Response("pushed");
    }
    case "/stream/end": {
      const id = q.get("id") ?? "default";
      const controller = workerStreams.get(id);
      if (controller === undefined) return new Response("no stream", { status: 404 });
      controller.close();
      workerStreams.delete(id);
      return new Response("ended");
    }
    case "/stream/error": {
      const id = q.get("id") ?? "default";
      const controller = workerStreams.get(id);
      if (controller === undefined) return new Response("no stream", { status: 404 });
      controller.error(new Error(q.get("message") ?? "stream boom"));
      workerStreams.delete(id);
      return new Response("errored");
    }
    case "/stream/cancelled":
      return Response.json(workerStreamCancels);
    case "/stream/push-start": {
      const oldId = q.get("old") ?? "default";
      const old = workerStreams.get(oldId);
      if (old !== undefined) old.enqueue(workerEncoder.encode(q.get("text") ?? "old"));
      const newId = q.get("new") ?? "fresh";
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          workerStreams.set(newId, controller);
        },
        cancel(reason) {
          workerStreamCancels.push(`${newId}:${String(reason)}`);
          workerStreams.delete(newId);
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }
    case "/stream/sync": {
      const count = Number(q.get("count") ?? "1000");
      const size = Number(q.get("size") ?? "1");
      let n = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (n >= count) {
            controller.close();
            return;
          }
          n += 1;
          controller.enqueue(workerEncoder.encode("x".repeat(size)));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/plain" } });
    }
    case "/stream/endless": {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(workerEncoder.encode("y"));
        },
        cancel(reason) {
          workerStreamCancels.push(`endless:${String(reason)}`);
        },
      });
      return new Response(stream, { headers: { "content-type": "text/plain" } });
    }
    case "/stream/locked": {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(workerEncoder.encode("locked"));
          controller.close();
        },
      });
      const res = new Response(stream);
      const locked = stream.getReader();
      void locked;
      return res;
    }
    case "/stream/disturbed": {
      const res = new Response("already read");
      await res.text();
      return res;
    }
    case "/stream/bad-chunk": {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(123 as unknown as Uint8Array);
          controller.close();
        },
      });
      return new Response(stream);
    }
    case "/stream/bad-chunk-mid": {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(workerEncoder.encode("first"));
          controller.enqueue(123 as unknown as Uint8Array);
          controller.close();
        },
      });
      return new Response(stream);
    }
    case "/service/stream-text": {
      const r = await fetch(`${env.PAYMENTS_URL}/stream`);
      return new Response(await r.text());
    }
    case "/service/stream-reader": {
      const r = await fetch(`${env.PAYMENTS_URL}/stream`);
      const reader = r.body!.getReader();
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(decoder.decode(value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail !== "") chunks.push(tail);
      return Response.json({ chunks, text: chunks.join("") });
    }
    case "/service/stream-cancel": {
      const r = await fetch(`${env.PAYMENTS_URL}/stream`);
      const reader = r.body!.getReader();
      const { value } = await reader.read();
      await reader.cancel("done reading");
      return new Response(`got:${value === undefined ? "" : new TextDecoder().decode(value)}`);
    }
    case "/service/stream-error": {
      const r = await fetch(`${env.PAYMENTS_URL}/stream`);
      try {
        await r.text();
        return new Response("unexpected");
      } catch (err) {
        return new Response(`caught:${err instanceof Error ? err.message : String(err)}`);
      }
    }
    case "/service/stream-forward":
      return fetch(`${env.PAYMENTS_URL}/stream`);
    case "/ws/gated": {
      const ns = env.GATED;
      return ns.get(ns.idFromName(q.get("name") ?? "g")).fetch("http://do.internal/ws", { headers: req.headers });
    }
    case "/ws/counter": {
      const ns = env.PROBE;
      return ns.get(ns.idFromName(q.get("name") ?? "w")).fetch(`http://do.internal/ws?tag=${q.get("tag") ?? "t"}`, { headers: req.headers });
    }
    case "/ws/probe-auto": {
      const ns = env.PROBE;
      return ns.get(ns.idFromName(q.get("name") ?? "a")).fetch("http://do.internal/ws-auto", { headers: req.headers });
    }
    case "/ws/live": {
      const ns = env.LIVE;
      // `async` makes the object's listeners async and throwing (message, close or both).
      const mode = q.get("async");
      return ns.get(ns.idFromName(q.get("name") ?? "e")).fetch(`http://do.internal/ws${mode === null ? "" : `?async=${mode}`}`, { headers: req.headers });
    }
    case "/ws/workers": {
      const ns = env.LIVE;
      return ns.get(ns.idFromName(q.get("name") ?? "e")).fetch("http://do.internal/ws/workers", { headers: req.headers });
    }
  }
  return null;
}

export default {
  async fetch(req: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(req.url);
    const routed = await route(url, req, env, ctx);
    if (routed !== null) return routed;
    const [, binding, name, ...rest] = url.pathname.split("/");
    if (binding === "hello") return new Response(env.GREETING);
    if (binding === "unique") return Response.json({ a: env.COUNTER.newUniqueId().toString(), b: env.COUNTER.newUniqueId().toString() });
    const ns = binding === "counter" ? env.COUNTER : binding === "probe" ? env.PROBE : binding === "efx" ? env.EFX : binding === "echo" ? env.LIVE : null;
    if (ns === null || name === undefined) return new Response("no such binding", { status: 404 });
    // `?json-name=` carries a name as is, where a URL path segment would arrive percent-encoded.
    const jsonName = url.searchParams.get("json-name");
    const id = ns.idFromName(jsonName === null ? name : (JSON.parse(jsonName) as string));
    // `?by-hex` reaches the object through idFromString: an id with no name.
    const stub = ns.get(url.searchParams.has("by-hex") ? ns.idFromString(id.toString()) : id);
    const body = req.method === "GET" ? undefined : await req.text();
    return stub.fetch(`http://do.internal/${rest.join("/")}${url.search}`, { method: req.method, body });
  },

  async scheduled(event: { cron: string }): Promise<void> {
    const controller = workerStreams.get("scheduled");
    if (controller !== undefined) controller.enqueue(workerEncoder.encode(`cron:${event.cron}\n\n`));
  },

  async queue(batch: MessageBatch, env: Env): Promise<void> {
    for (const m of batch.messages) {
      const job = (m.body as { job: string }).job;
      log.push(`${batch.queue}:${job}:${m.attempts}`);
      if (job === "retry" && m.attempts === 1) m.retry();
      else if (job === "fail") throw new Error("job failed");
      else if (job === "kv") await env.KV.put("from-queue", m.id);
      else if (job.startsWith("stream:")) {
        const controller = workerStreams.get("queue");
        if (controller !== undefined) controller.enqueue(workerEncoder.encode(job.slice("stream:".length)));
      }
    }
  },
};

export class Counter {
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
    const path = new URL(req.url).pathname;
    if (path === "/set-alarm") {
      // Counter has no alarm() handler.
      return this.state.storage.setAlarm(Date.now() + 1000).then(
        () => Response.json({ ok: true }),
        (err: Error) => Response.json({ error: err.message }),
      );
    }
    if (path === "/delete-all") {
      this.state.storage.sql.exec("create table if not exists t (k text primary key)");
      try {
        this.state.storage.sql.exec("insert into t values ('a'); insert into t values ('a')");
      } catch (err) {
        log.push((err as Error).message);
      }
      await this.state.storage.put("n", 5);
      await this.state.storage.deleteAll();
      let sql: string;
      try {
        sql = JSON.stringify(this.state.storage.sql.exec("select * from t").toArray());
      } catch (err) {
        sql = (err as Error).message;
      }
      return Response.json({ n: (await this.state.storage.get("n")) ?? null, sql });
    }
    const n = ((await this.state.storage.get<number>("n")) ?? 0) + 1;
    await this.state.storage.put("n", n);
    return Response.json({ n });
  }
}

export class Probe {
  /** In-memory only: an eviction or `abort` resets it. */
  mem = 0;
  streamCtl: ReadableStreamDefaultController<Uint8Array> | null = null;
  streamCancelled: string | null = null;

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
    const tag = url.searchParams.get("tag") ?? "?";
    const storage = this.state.storage;
    if (url.pathname === "/bad-return") return "not a response" as unknown as Response;
    if (
      url.pathname === "/cf" ||
      url.pathname === "/forward-cf" ||
      url.pathname === "/new-request-cf" ||
      url.pathname === "/fetch-url-cf" ||
      url.pathname === "/ws/forward-cf" ||
      url.pathname === "/ws/new-request-cf"
    ) {
      const cf = (req as Request & { cf?: { colo?: string } }).cf;
      return Response.json({ colo: cf?.colo ?? null, hasCf: cf != null });
    }
    if (url.pathname === "/body") {
      const bodyIsNull = req.body === null;
      const text = await req.text();
      return Response.json({ bodyIsNull, text });
    }
    const pay = () => fetch(`${this.env.PAYMENTS_URL}/charge`, { method: "POST", body: tag });
    switch (url.pathname) {
      case "/enter":
        log.push(`${tag}:enter`);
        return new Response("ok");
      case "/hang":
        return await new Promise<Response>(() => {});
      case "/hang-bcw":
        await this.state.blockConcurrencyWhile(() => new Promise<void>(() => {}));
        return new Response("never");
      case "/timer":
        await new Promise<void>((resolve) => setTimeout(resolve, 60_000));
        return new Response("timer");
      case "/fetch":
        log.push(`${tag}:enter`);
        await pay();
        log.push(`${tag}:fetched`);
        return new Response("ok");
      case "/bcw-fetch":
        await this.state.blockConcurrencyWhile(async () => {
          log.push(`${tag}:enter`);
          await pay();
          log.push(`${tag}:exit`);
        });
        return new Response("ok");
      case "/storage": {
        log.push(`${tag}:enter`);
        const x = (await storage.get<number>("x")) ?? 0;
        log.push(`${tag}:got`);
        await storage.put("x", x + 1);
        log.push(`${tag}:put`);
        await pay();
        log.push(`${tag}:done`);
        return new Response("ok");
      }
      case "/sync-check": {
        let settled = false;
        const p = storage.get("x").then(() => (settled = true));
        const syncSettled = settled;
        await p;
        return Response.json({ syncSettled, settled });
      }
      case "/alarm-set":
        await storage.setAlarm(Number(url.searchParams.get("at")));
        return new Response("ok");
      case "/alarm-get":
        return Response.json({ alarm: await storage.getAlarm() });
      case "/alarm-twice":
        await storage.setAlarm(Number(url.searchParams.get("a")));
        await storage.setAlarm(Number(url.searchParams.get("b")));
        return new Response("ok");
      case "/txn": {
        await storage.transaction(async (txn) => {
          await txn.put("t", 1);
          log.push(`txn-sees:${await txn.get("t")}`);
        });
        try {
          await storage.transaction(async (txn) => {
            await txn.put("t", 2);
            await txn.put("u", 2);
            throw new Error("boom");
          });
        } catch {
          log.push("txn-threw");
        }
        return Response.json({ t: await storage.get("t"), u: (await storage.get("u")) ?? null });
      }
      case "/sql-changes":
        return Response.json(storage.sql.exec("select total_changes() as n, last_insert_rowid() as id").one());
      case "/sql": {
        storage.sql.exec("create table if not exists seats (seat text primary key, user text)");
        storage.sql.exec("insert into seats values (?, ?)", tag, "alice");
        return Response.json(storage.sql.exec("select * from seats").toArray());
      }
      case "/txn-fetch":
        // A transaction that awaits an outbound fetch, then throws: everything it wrote rolls back.
        try {
          await storage.transaction(async (txn) => {
            await txn.put("a", 1);
            log.push(`${tag}:txn-open`);
            await pay();
            throw new Error("abort");
          });
        } catch (err) {
          log.push(`${tag}:txn-${(err as Error).message}`);
        }
        return new Response("ok");
      case "/fetch-then-put":
        log.push(`${tag}:enter`);
        await pay();
        await storage.put("b", 2);
        log.push(`${tag}:put`);
        return new Response("ok");
      case "/fetch-then-txn":
        log.push(`${tag}:enter`);
        await pay();
        await storage.transaction(async (txn) => {
          await txn.put("c", 3);
        });
        log.push(`${tag}:txn-done`);
        return new Response("ok");
      case "/abort": {
        this.mem += 1;
        await storage.put("persisted", ((await storage.get<number>("persisted")) ?? 0) + 1);
        await storage.setAlarm(Number(url.searchParams.get("at")));
        this.state.abort("probe eviction");
        return new Response("not reached");
      }
      case "/module":
        moduleCounter += 1;
        return Response.json({ module: moduleCounter, mem: ++this.mem });
      case "/put-then-txn":
        // Not awaited: it completes before the transaction begins, so it survives the rollback.
        void storage.put("pre", 1);
        try {
          await storage.transaction(async (txn) => {
            await txn.put("in", 1);
            throw new Error("rollback");
          });
        } catch {
          log.push("txn-threw");
        }
        return Response.json({ pre: (await storage.get("pre")) ?? null, in: (await storage.get("in")) ?? null });
      case "/put-notify-abort":
        // A write not awaited, then a message that claims it, then the object crashes.
        void storage.put("saved", true);
        void fetch(`${this.env.PAYMENTS_URL}/notify`, { method: "POST", body: "saved" }).catch(() => {});
        this.state.abort("crash");
        return new Response("not reached");
      case "/put-respond": {
        void storage.put("x", 42);
        return new Response("responded");
      }
      case "/sql-now":
        return Response.json(
          storage.sql.exec("create table if not exists t (a); insert into t values (1); select CURRENT_TIMESTAMP as ts, datetime('now') as dt, random() as r, hex(randomblob(4)) as b").one(),
        );
      case "/alarm-fail": {
        await storage.put("failAlarm", Number(url.searchParams.get("times")));
        await storage.setAlarm(Number(url.searchParams.get("at")));
        return new Response("ok");
      }
      case "/d1": {
        const r = await this.env.DB.prepare("select ? as v").bind(tag).first("v");
        return Response.json({ v: r });
      }
      case "/kv-get":
        return Response.json({ value: await this.env.KV.get(url.searchParams.get("key")!) });
      case "/ws": {
        const pair = new (globalThis as unknown as { WebSocketPair: new () => [unknown, { serializeAttachment(v: unknown): void }] }).WebSocketPair();
        this.state.acceptWebSocket(pair[1], [url.searchParams.get("tag") ?? "t"]);
        pair[1].serializeAttachment({ n: 0 });
        return new (Response as unknown as new (b: null, i: unknown) => Response)(null, { status: 101, webSocket: pair[0] });
      }
      case "/stream/start": {
        const initial = url.searchParams.get("initial");
        this.streamCancelled = null;
        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => {
            this.streamCtl = controller;
            if (initial !== null) controller.enqueue(workerEncoder.encode(initial));
          },
          cancel: (reason) => {
            this.streamCancelled = String(reason);
            this.streamCtl = null;
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      case "/stream/push": {
        if (this.streamCtl === null) return new Response("no stream", { status: 404 });
        for (const text of url.searchParams.getAll("text")) this.streamCtl.enqueue(workerEncoder.encode(text));
        return new Response("pushed");
      }
      case "/stream/end":
        this.streamCtl?.close();
        this.streamCtl = null;
        return new Response("ended");
      case "/stream/error":
        this.streamCtl?.error(new Error(url.searchParams.get("message") ?? "stream boom"));
        this.streamCtl = null;
        return new Response("errored");
      case "/stream/cancelled":
        return Response.json({ cancelled: this.streamCancelled });
      case "/stream/sync": {
        const count = Number(url.searchParams.get("count") ?? "1000");
        const size = Number(url.searchParams.get("size") ?? "1");
        let n = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (n >= count) {
              controller.close();
              return;
            }
            n += 1;
            controller.enqueue(workerEncoder.encode("z".repeat(size)));
          },
        });
        return new Response(stream, { headers: { "content-type": "text/plain" } });
      }
      case "/ws-auto": {
        const pair = new (globalThis as unknown as { WebSocketPair: new () => [unknown, { serializeAttachment(v: unknown): void }] }).WebSocketPair();
        this.state.acceptWebSocket(pair[1], ["auto"]);
        const Pair = (globalThis as unknown as { WebSocketRequestResponsePair: new (request: string, response: string) => unknown }).WebSocketRequestResponsePair;
        this.state.setWebSocketAutoResponse(new Pair("ping", "pong") as never);
        pair[1].serializeAttachment({ n: 0 });
        return new (Response as unknown as new (b: null, i: unknown) => Response)(null, { status: 101, webSocket: pair[0] });
      }
      case "/sockets":
        return Response.json({
          all: this.state.getWebSockets().length,
          tagged: this.state.getWebSockets(url.searchParams.get("tag") ?? "t").length,
          mem: this.mem,
          attachments: this.state.getWebSockets().map((w) => w.deserializeAttachment()),
          closed: (await storage.get("closed")) ?? null,
        });
      case "/mem":
        this.mem += 1;
        return Response.json({ mem: this.mem, persisted: (await storage.get("persisted")) ?? null, alarm: await storage.getAlarm() });
      default:
        return new Response("no such path", { status: 404 });
    }
  }

  async alarm(info?: { retryCount: number; isRetry: boolean }): Promise<void> {
    log.push(`alarm:getAlarm=${await this.state.storage.getAlarm()}${info?.isRetry ? `:retry=${info.retryCount}` : ""}`);
    const fail = (await this.state.storage.get<number>("failAlarm")) ?? 0;
    if (fail > 0) {
      await this.state.storage.put("failAlarm", fail - 1);
      throw new Error("alarm failed");
    }
  }

  async webSocketMessage(ws: HibernatableWebSocket, msg: string | ArrayBuffer): Promise<void> {
    this.mem += 1;
    const a = ws.deserializeAttachment() as { n: number };
    ws.serializeAttachment({ n: a.n + 1 });
    if (msg === "close") ws.close(4000, "bye");
    else ws.send(JSON.stringify({ echo: msg, n: a.n + 1, mem: this.mem, tags: this.state.getTags(ws) }));
  }

  async webSocketClose(_ws: HibernatableWebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    log.push(`ws-close:${code}:${reason}:${wasClean}`);
    await this.state.storage.put("closed", { code, reason, wasClean });
  }
}

/**
 * An echo object that accepts with the ordinary WebSocket API: `server.accept()` on a
 * `WebSocketPair` end, its frames read with listeners (not the hibernation handlers).
 */
export class Echo {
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
    if (url.pathname === "/ws/workers") {
      // The shape the agents SDK builds: a pair end enriched before it accepts, then Workers'
      // static WebSocket methods called on it through `WebSocket.prototype`.
      const pair = new (globalThis as unknown as { WebSocketPair: new () => [unknown, LiveWebSocket] }).WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      const enriched = server as LiveWebSocket & Record<string, unknown>;
      Object.assign(enriched, { id: "live", uri: "http://do.internal/ws/workers", tags: ["room"], state: null, setState: () => undefined });
      enriched.accept();
      const proto = (globalThis as unknown as { WebSocket: { prototype: Record<string, unknown> } }).WebSocket.prototype;
      const serialize = proto["serializeAttachment"];
      const deserialize = proto["deserializeAttachment"];
      const close = proto["close"];
      if (typeof serialize !== "function" || typeof deserialize !== "function" || typeof close !== "function") throw new Error("Workers WebSocket methods are missing");
      // `agents` defines its own close on the socket and sends through the static method.
      Object.defineProperty(enriched, "close", {
        configurable: true,
        value(code?: number, reason?: string) {
          (close as (this: unknown, code?: number, reason?: string) => void).call(enriched, code, reason);
        },
      });
      (serialize as (this: unknown, value: unknown) => void).call(enriched, { probe: "ok" });
      const attachment = (deserialize as (this: unknown) => unknown).call(enriched);
      const tags = enriched["tags"] as string[];
      tags.push("added");
      const sameTags = enriched["tags"] === tags;
      enriched.addEventListener("message", (ev) => {
        const msg = (ev as MessageEvent).data as string;
        if (msg === "close-1011") {
          enriched.close(1011, "internal");
          return;
        }
        server.send(JSON.stringify({ echo: msg, attachment, tags: enriched["tags"], sameTags }));
      });
      return new (Response as unknown as new (b: null, i: unknown) => Response)(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/ws") {
      const pair = new (globalThis as unknown as { WebSocketPair: new () => [unknown, LiveWebSocket] }).WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      server.accept();
      server.addEventListener("message", (ev) => {
        const msg = (ev as MessageEvent).data as string;
        log.push(`live:message:${msg}`);
        if (msg === "close") {
          server.close(4000, "bye");
          return;
        }
        if (msg === "close-1011") {
          server.close(1011, "internal");
          return;
        }
        if (msg === "timer") {
          // A timer the listener starts belongs to the object that accepted the socket.
          log.push("live:timer:set");
          setTimeout(() => log.push("live:timer"), 1000);
          return;
        }
        server.send(`echo:${msg}`);
      });
      server.addEventListener("close", (ev) => {
        const e = ev as Event & { code: number; reason: string; wasClean: boolean };
        log.push(`live:close:${e.code}:${e.reason}:${e.wasClean}`);
      });
      // Async listeners that reject: their rejection is the event's failure, not Bun's exit.
      const asyncMode = url.searchParams.get("async");
      if (asyncMode === "message" || asyncMode === "both") {
        server.addEventListener("message", async () => {
          await Promise.resolve();
          throw new Error("async message boom");
        });
      }
      if (asyncMode === "close" || asyncMode === "both") {
        server.addEventListener("close", async () => {
          // Rejects once the close dispatch has ended: the object's timer fires it later.
          await new Promise<void>((resolve) => setTimeout(resolve, 1000));
          throw new Error("async close boom");
        });
      }
      if (asyncMode === "late") {
        // The message's rejection lands on a timer, after the close has had its own dispatch and
        // reporter; it must still be reported as the message's failure.
        server.addEventListener("message", async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 1000));
          throw new Error("late message boom");
        });
        server.addEventListener("close", () => {
          throw new Error("close boom");
        });
      }
      return new (Response as unknown as new (b: null, i: unknown) => Response)(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/sockets") {
      return Response.json({ all: this.state.getWebSockets().length });
    }
    if (url.pathname === "/ws/apis") {
      // Each order of the two accept APIs: the second one workerd rejects.
      const pair = new (globalThis as unknown as { WebSocketPair: new () => [LiveWebSocket, LiveWebSocket] }).WebSocketPair();
      const server = pair[1];
      const steps: [string, () => void][] =
        url.searchParams.get("order") === "hibernate-first"
          ? [
              ["acceptWebSocket", () => this.state.acceptWebSocket(server as unknown as HibernatableWebSocket, ["t"])],
              ["accept", () => server.accept()],
            ]
          : [
              ["accept", () => server.accept()],
              ["acceptWebSocket", () => this.state.acceptWebSocket(server as unknown as HibernatableWebSocket, ["t"])],
            ];
      const results: Record<string, string> = {};
      for (const [name, run] of steps) {
        try {
          run();
          results[name] = "ok";
        } catch (err) {
          results[name] = `${(err as Error).name}: ${(err as Error).message}`;
        }
      }
      return Response.json({ results });
    }
    if (url.pathname === "/enter") {
      log.push("live:enter");
      return new Response("ok");
    }
    if (url.pathname === "/block") {
      await this.state.blockConcurrencyWhile(async () => {
        log.push("live:block:enter");
        await fetch(`${this.env.PAYMENTS_URL}/load`, { method: "POST" });
        log.push("live:block:exit");
      });
      return new Response("ok");
    }
    return new Response("no such path", { status: 404 });
  }
}

/** The listener side of a live pair end, as the fixture uses it. */
interface LiveWebSocket extends EventTarget {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** Run as Effect when wired; a plain class otherwise (unused). */
export class Efx {
  readonly state: DurableObjectState;
  readonly env: Env;

  constructor(
    state: DurableObjectState,
    env: Env,
  ) {
    this.state = state;
    this.env = env;
  }
}

/**
 * Loads its state in its constructor, inside blockConcurrencyWhile across an outbound fetch: no
 * event (a request, a hibernated WebSocket's frame) may run before it's loaded.
 */
export class Gated {
  loaded: number | null = null;

  readonly state: DurableObjectState;
  readonly env: Env;

  constructor(
    state: DurableObjectState,
    env: Env,
  ) {
    this.state = state;
    this.env = env;
    void state.blockConcurrencyWhile(async () => {
      const res = await fetch(`${env.PAYMENTS_URL}/load`, { method: "POST" });
      this.loaded = ((await res.json()) as { n: number }).n;
    });
  }

  async fetch(_req: Request): Promise<Response> {
    const pair = new (globalThis as unknown as { WebSocketPair: new () => [unknown, unknown] }).WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    return new (Response as unknown as new (b: null, i: unknown) => Response)(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: HibernatableWebSocket, msg: string | ArrayBuffer): Promise<void> {
    ws.send(JSON.stringify({ echo: msg, loaded: this.loaded }));
  }
}
