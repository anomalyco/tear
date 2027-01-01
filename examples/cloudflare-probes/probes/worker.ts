import * as workers from "cloudflare:workers"
import type { ObjectOp, WorkerOp } from "../src/ops.ts"

// The probe app: one Worker routing to two Durable Object classes, written only
// against the Cloudflare Workers API (no tear imports). Every response body is
// deterministic: times are reported relative to the Date.now() the request read.

export interface Env {
  PROBE: DurableObjectNamespace
  ROOM: DurableObjectNamespace<Room>
  KV: KVNamespace
  DB: D1Database
  JOBS: Queue
}

// An error as the probes compare it: its message, without details that vary by SQLite build.
export function errorOf(error: unknown): { error: string } {
  const message = error instanceof Error ? error.message : String(error)
  return { error: message.replace(/ at offset \d+/, "") }
}

async function workerOp(env: Env, o: WorkerOp): Promise<unknown> {
  const stmt = (sql: string, params: unknown[] = []) => env.DB.prepare(sql).bind(...params)
  // last_row_id is the connection's last insert: after a statement that inserted nothing it
  // reflects Miniflare's own bookkeeping, so it's compared only for a row just inserted.
  const meta = (r: D1Result, sql = "") =>
    r.meta.changes > 0 && /^\s*insert/i.test(sql) && !/on\s+conflict/i.test(sql)
      ? { changes: r.meta.changes, last_row_id: r.meta.last_row_id, results: r.results }
      : { changes: r.meta.changes, results: r.results }
  try {
    switch (o.op) {
      case "kv.put":
        return { ok: await env.KV.put(o.key, o.value, { metadata: o.metadata, expirationTtl: o.expirationTtl }) ?? null }
      case "kv.get":
        return { value: await env.KV.get(o.key, (o.type ?? "text") as "text") }
      case "kv.getWithMetadata": {
        const r = await env.KV.getWithMetadata(o.key)
        return { value: r.value, metadata: r.metadata }
      }
      case "kv.delete":
        return { ok: (await env.KV.delete(o.key)) ?? null }
      case "kv.list": {
        const r = await env.KV.list({ prefix: o.prefix, limit: o.limit, cursor: o.cursor })
        return { keys: r.keys, list_complete: r.list_complete, cursor: r.list_complete ? null : r.cursor }
      }
      case "d1.exec":
        return { count: (await env.DB.exec(o.sql)).count }
      case "d1.run":
        return meta(await stmt(o.sql, o.params).run(), o.sql)
      case "d1.all":
        return meta(await stmt(o.sql, o.params).all(), o.sql)
      case "d1.first":
        return { row: o.column === undefined ? await stmt(o.sql, o.params).first() : await stmt(o.sql, o.params).first(o.column) }
      case "d1.raw":
        return { rows: await stmt(o.sql, o.params).raw({ columnNames: true }) }
      case "d1.batch":
        return { results: (await env.DB.batch(o.statements.map((s) => stmt(s.sql, s.params)))).map((r, i) => meta(r, o.statements[i]!.sql)) }
    }
  } catch (error) {
    return errorOf(error)
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const [, name, ...rest] = url.pathname.split("/")
    if (!name) return Response.json({ error: "missing object name" }, { status: 400 })
    if (name === "_w") return worker(rest.join("/"), request, env, ctx)
    const stub = env.PROBE.get(env.PROBE.idFromName(name))
    const inner = new URL("/" + rest.join("/") + url.search, "http://do.internal")
    try {
      if (url.searchParams.get("announce") === "1") {
        // Probe 4's sync point: the request is on its way to the object before the harness hears of it.
        const response = stub.fetch(new Request(inner, request))
        await fetch("http://sync.tear.test/dispatched", { method: "POST" })
        return await response
      }
      return await stub.fetch(new Request(inner, request))
    } catch (error) {
      return Response.json({ error: "stub.fetch threw", message: (error as Error).message }, { status: 500 })
    }
  },

  // Probe 8: each delivery is recorded under its own key (no read-modify-write across batches).
  async queue(batch: MessageBatch<{ id: string }>, env: Env): Promise<void> {
    for (const m of batch.messages) {
      await env.KV.put(`q:${m.body.id}:${m.attempts}`, JSON.stringify({ queue: batch.queue, body: m.body, attempts: m.attempts }))
      if (m.body.id === "retry" && m.attempts === 1) m.retry()
      else m.ack()
    }
  },
}

// What the Worker's own WebSockets saw (probe 11).
const socketLog: string[] = []

// Probe 12: read at the top of the file, where env can be read and its bindings can't be called.
const imported = workers.env as unknown as Env & { note?: string }
const kv = imported.KV
let refusedAtTop: unknown = null
try {
  await kv.get("x")
} catch (error) {
  refusedAtTop = errorOf(error)
}

export class Room extends workers.DurableObject<Env> {
  async join(name: string): Promise<unknown> {
    await this.ctx.storage.put(name, true)
    return { members: [...(await this.ctx.storage.list()).keys()], room: this.ctx.id.name, kv: typeof this.env.KV.get }
  }

  // What `super(...)` does with each of these arguments.
  construct(): Record<string, unknown> {
    const { ctx, env } = this
    const cases: Record<string, unknown[]> = {
      none: [],
      "ctx only": [ctx],
      "null env": [ctx, null],
      "null ctx": [null, env],
      "copied ctx": [{ ...ctx }, env],
      "derived ctx": [Object.create(ctx), env],
      "function env": [ctx, () => {}],
      both: [ctx, env],
    }
    const Base = workers.DurableObject as unknown as new (...args: unknown[]) => object
    const outcome = (args: unknown[]) => {
      try {
        return Object.keys(new (class extends Base {})(...args))
      } catch (error) {
        return errorOf(error)
      }
    }
    return Object.fromEntries(Object.entries(cases).map(([name, args]) => [name, outcome(args)]))
  }
}

async function worker(path: string, request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  switch (path) {
    case "op":
      return json(await workerOp(env, (await request.json()) as WorkerOp))
    case "q/send":
      await env.JOBS.send({ id: "one" })
      await env.JOBS.sendBatch([{ body: { id: "two" } }, { body: { id: "retry" } }])
      return json({ sent: 3 })
    case "q/log": {
      const keys = (await env.KV.list({ prefix: "q:" })).keys.map((k) => k.name)
      const entries = await Promise.all(keys.map(async (k) => JSON.parse((await env.KV.get(k))!)))
      return json({ count: keys.length, entries })
    }
    case "module/names":
      return json(Object.fromEntries(Object.entries(workers as Record<string, unknown>).map(([name, value]) => [name, typeof value]).sort()))
    case "module/join":
      return json(await env.ROOM.getByName("lobby").join("ann"))
    case "module/construct":
      return json(await env.ROOM.getByName("lobby").construct())
    case "module/env-write":
      imported.note = "imported"
      return json({ handler: (env as typeof imported).note, same: imported === env, keys: Object.keys(imported).sort() })
    case "module/env-read":
      return json({ note: (env as typeof imported).note, refusedAtTop, kv: await kv.get("missing") })
    case "wu": {
      // Probe 10: the response returns at once; waitUntil finishes the writes after it.
      const stub = env.PROBE.get(env.PROBE.idFromName("wu10"))
      ctx.waitUntil(stub.fetch("http://do.internal/wu/write", { method: "POST" }))
      ctx.waitUntil(env.DB.exec("create table if not exists wu (n integer)").then(() => env.KV.put("wu", "written")))
      return json({ returned: true })
    }
    case "ws": {
      // Probe 11: the Worker serves the socket itself. Nothing here uses waitUntil.
      const pair = new WebSocketPair()
      const server = pair[1]
      server.binaryType = "arraybuffer"
      server.accept()
      server.addEventListener("message", ({ data }) => {
        if (data === "close") server.close(4001, "worker bye")
        else if (data === "throw") throw new Error("planned listener failure")
        else if (data === "timer") setTimeout(() => server.send("timer fired"), 50)
        else if (data === "leftover") setTimeout(() => socketLog.push("leftover"), 200)
        else server.send(data)
      })
      server.addEventListener("close", (e) => socketLog.push(`close:${e.code}:${e.reason}:${e.wasClean}`))
      server.addEventListener("error", (e) => socketLog.push(`error:${e.message}`))
      server.send("before the 101")
      return new Response(null, { status: 101, webSocket: pair[0] })
    }
    case "ws/log":
      return json(socketLog)
  }
  return json({ error: "not found", path }, 404)
}

const json = (body: unknown, status = 200) => Response.json(body, { status })

export class Probe implements DurableObject {
  memCount = 0
  log: string[] = []

  constructor(
    readonly ctx: DurableObjectState,
    readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const storage = this.ctx.storage
    switch (url.pathname) {
      // Probe 1: storage transaction atomicity
      case "/tx/read": {
        const entries = await storage.get<number>(["a", "b"])
        return json({ a: entries.get("a") ?? null, b: entries.get("b") ?? null })
      }
      case "/tx/fail": {
        let seenInside: unknown = null
        try {
          await storage.transaction(async (txn) => {
            await txn.put("a", 1)
            await txn.put("b", 2)
            seenInside = { a: (await txn.get("a")) ?? null, b: (await txn.get("b")) ?? null }
            throw new Error("planned failure after both writes")
          })
          return json({ committed: true, seenInside })
        } catch (error) {
          return json({ committed: false, seenInside, error: (error as Error).message }, 500)
        }
      }
      case "/tx/ok": {
        await storage.transaction(async (txn) => {
          await txn.put("a", 10)
          await txn.put("b", 20)
        })
        return json({ committed: true })
      }

      // Probe 2: alarm scheduling and firing
      case "/alarm/set": {
        const delta = Number(url.searchParams.get("delta"))
        const now = Date.now()
        await storage.put("alarmSetAt", now)
        await storage.setAlarm(now + delta)
        const alarm = await storage.getAlarm()
        return json({ pending: alarm !== null, scheduledIn: alarm === null ? null : alarm - now })
      }
      case "/alarm/state": {
        const alarm = await storage.getAlarm()
        const setAt = (await storage.get<number>("alarmSetAt")) ?? null
        return json({
          pending: alarm !== null,
          scheduledIn: alarm === null || setAt === null ? null : alarm - setAt,
          alarmRuns: (await storage.get<number>("alarmRuns")) ?? 0,
          alarmSawPending: (await storage.get<boolean>("alarmSawPending")) ?? null,
        })
      }

      // Probe 3: eviction keeps storage, drops memory
      case "/evict/write": {
        this.memCount += 1
        const persisted = ((await storage.get<number>("persisted")) ?? 0) + 1
        await storage.put("persisted", persisted)
        const now = Date.now()
        await storage.put("alarmSetAt", now)
        await storage.setAlarm(now + 3_600_000)
        return json({ memCount: this.memCount, persisted })
      }
      case "/evict/read": {
        const alarm = await storage.getAlarm()
        const setAt = (await storage.get<number>("alarmSetAt")) ?? null
        return json({
          memCount: this.memCount,
          persisted: (await storage.get<number>("persisted")) ?? null,
          alarmPending: alarm !== null,
          alarmScheduledIn: alarm === null || setAt === null ? null : alarm - setAt,
        })
      }
      case "/evict/abort": {
        // ctx.abort() resets the object: the next request gets a new instance.
        this.ctx.abort("probe eviction")
        return json({ aborted: false })
      }
      case "/evict/cleanup": {
        await storage.deleteAlarm()
        return json({ alarmPending: (await storage.getAlarm()) !== null })
      }

      // Probes 4 and 5: the input gate
      case "/gate/block": {
        // Holds the gate with blockConcurrencyWhile; the outbound fetch inside
        // is the sync point where the harness dispatches a second request.
        let fetched: unknown = null
        await this.ctx.blockConcurrencyWhile(async () => {
          this.log.push("A:enter")
          const res = await fetch("http://sync.tear.test/blocked", { method: "POST" })
          fetched = await res.json()
          await storage.put("blockWrites", 1)
          await storage.put("blockWrites", 2)
          this.log.push("A:exit")
        })
        return json({ fetched, log: [...this.log] })
      }
      case "/gate/pay": {
        this.log.push("A:enter")
        const res = await fetch("http://payments.tear.test/charge", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ seat: "12A", amount: 42 }),
        })
        const receipt = await res.json()
        this.log.push("A:fetched")
        await storage.put("receipt", receipt)
        return json({ status: res.status, receipt, log: [...this.log] })
      }
      case "/gate/hit": {
        this.log.push("B:enter")
        return json({ log: [...this.log] })
      }
      case "/gate/log":
        return json({ log: [...this.log], receipt: (await storage.get("receipt")) ?? null })

      // The platform model's Durable Object operations.
      case "/op":
        return json(await this.op((await request.json()) as ObjectOp))
      case "/abort":
        this.ctx.abort("model abort")
        return json({ aborted: false })

      // Probe 9: hibernating WebSockets
      case "/ws": {
        const pair = new WebSocketPair()
        this.ctx.acceptWebSocket(pair[1], [url.searchParams.get("tag") ?? "t"])
        pair[1].serializeAttachment({ n: 0 })
        return new Response(null, { status: 101, webSocket: pair[0] })
      }
      case "/sockets":
        return json({
          all: this.ctx.getWebSockets().length,
          tagged: this.ctx.getWebSockets("room").length,
          attachments: this.ctx.getWebSockets().map((ws) => ws.deserializeAttachment()),
          closed: (await storage.get("closed")) ?? null,
        })

      // Probe 10: ctx.waitUntil in the Worker
      case "/wu/write":
        await storage.put("wu", ((await storage.get<number>("wu")) ?? 0) + 1)
        return json({ written: true })
      case "/wu/read":
        return json({ wu: (await storage.get<number>("wu")) ?? null })
    }
    return json({ error: "not found", path: url.pathname }, 404)
  }

  async alarm(): Promise<void> {
    const storage = this.ctx.storage
    await storage.put("alarmRuns", ((await storage.get<number>("alarmRuns")) ?? 0) + 1)
    await storage.put("alarmSawPending", (await storage.getAlarm()) !== null)
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.memCount += 1
    const a = ws.deserializeAttachment() as { n: number }
    ws.serializeAttachment({ n: a.n + 1 })
    if (message === "close") ws.close(4000, "bye")
    else ws.send(JSON.stringify({ echo: message, n: a.n + 1, mem: this.memCount, tags: this.ctx.getTags(ws) }))
  }

  async webSocketClose(_ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    await this.ctx.storage.put("closed", { code, reason, wasClean })
  }

  private async op(o: ObjectOp): Promise<unknown> {
    const storage = this.ctx.storage
    try {
      switch (o.op) {
        case "get":
          return { value: (await storage.get(o.key)) ?? null }
        case "getMany":
          return { values: Object.fromEntries(await storage.get(o.keys)) }
        case "put":
          await storage.put(o.key, o.value)
          return { ok: true }
        case "putMany":
          await storage.put(o.entries)
          return { ok: true }
        case "delete":
          return { deleted: await storage.delete(o.key) }
        case "deleteMany":
          return { deleted: await storage.delete(o.keys) }
        case "list":
          // Keys starting with _ are the app's bookkeeping (a wall-clock time), not the model's data.
          return { entries: [...(await storage.list({ prefix: o.prefix, limit: o.limit, reverse: o.reverse, start: o.start, end: o.end }))].filter(([k]) => !k.startsWith("_")) }
        case "deleteAll":
          await storage.deleteAll()
          return { ok: true }
        case "txn":
          try {
            const seen = await storage.transaction(async (txn) => {
              for (const w of o.writes) {
                if (w.value === null) await txn.delete(w.key)
                else await txn.put(w.key, w.value)
              }
              const seen = Object.fromEntries(await txn.get(o.writes.map((w) => w.key)))
              if (o.fail) throw new Error("planned failure")
              return seen
            })
            return { committed: true, seen }
          } catch (error) {
            return { committed: false, ...errorOf(error) }
          }
        case "txnSync": {
          // An upsert in SQL, a put not awaited, and a nested transaction: all kept or all undone.
          const add = (n: number) => storage.sql.exec("insert into t (k, v) values (?, ?) on conflict(k) do update set v = v + excluded.v", o.key, n)
          try {
            storage.transactionSync(() => {
              add(1)
              void storage.put(o.key, "txnSync")
              try {
                storage.transactionSync(() => {
                  add(10)
                  if (o.innerFails) throw new Error("planned inner failure")
                })
              } catch {
                add(100)
              }
              if (o.fail) throw new Error("planned failure")
            })
            return { committed: true }
          } catch (error) {
            return { committed: false, ...errorOf(error) }
          }
        }
        case "setAlarm": {
          const now = Date.now()
          await storage.put("_alarmSetAt", now)
          await storage.setAlarm(now + o.inMs)
          return { ok: true }
        }
        case "getAlarm": {
          const alarm = await storage.getAlarm()
          const setAt = (await storage.get<number>("_alarmSetAt")) ?? null
          return { pending: alarm !== null, inMs: alarm === null || setAt === null ? null : alarm - setAt }
        }
        case "deleteAlarm":
          await storage.deleteAlarm()
          return { ok: true }
        case "alarmRuns":
          return { runs: (await storage.get<number>("alarmRuns")) ?? 0 }
        case "sql":
          return { rows: storage.sql.exec(o.query, ...(o.params ?? [])).toArray() }
        case "mem":
          return { mem: ++this.memCount }
      }
    } catch (error) {
      return errorOf(error)
    }
  }
}

