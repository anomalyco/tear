// The plug-in point for adapter verification (plan §15, spike S4).
//
// Twelve probes drive the probe app in probes/worker.ts and record a normalized
// trace: each request's status and JSON body, plus every outbound fetch the app
// made. A target is anything that can run a probe: real workerd through
// Miniflare (src/workerd.ts), or an emulating adapter such as @anomaly/tear-cloudflare.
// A target agrees with workerd when its traces equal golden/workerd.json and
// every probe's own checks hold.
//
// Plugging in an adapter: implement ProbeDriver for it and pass it to
// driverTarget. The driver is five methods:
//
//   const emulated = driverTarget("tear-cloudflare", async () => {
//     const system = await bootCloudflare({ wrangler: "./wrangler.toml" })
//     let outbound: OutboundHandler = () => Response.json({}, { status: 502 })
//     system.onFetch((req) => outbound(req))          // fake service for outbound fetch
//     return {
//       fetch: (path, init) => system.request("worker", new Request("http://probe.test" + path, init)),
//       onOutbound: (handler) => { outbound = handler },
//       restart: () => system.evictAll(),             // memory dropped, storage kept
//       sleep: (ms) => system.advance(ms),            // virtual time on the emulated side
//       close: () => system.close(),
//     }
//   })
//   const runs = await runAllProbes(emulated)
//   expect(diffGolden(runs, golden)).toEqual([])
//
// An adapter whose scheduler decides interleavings must resolve the concurrent
// probes (4 and 5) the way the driver calls arrive: request B is only sent from
// inside the outbound handler, so the order on both sides is forced by the app's
// own I/O, not by timing. Two requirements follow for an adapter's driver:
//
// - The outbound handler calls driver.fetch (request B) while request A is still
//   suspended on its outbound fetch, and waits for B. The driver must keep
//   running turns for B during that, not hold a single-flight lock across A's
//   outbound call, or probe 5 deadlocks until its timeout.
// - sleep may advance a virtual clock and return at once: the probes wait in
//   short slices and count the time slept, so timeouts still end.
//
// Probe 3 also calls ctx.abort(reason) in the app, so the adapter's
// DurableObjectState must implement it: the request in progress fails with the
// reason, memory is dropped and storage and alarms are kept, as with env.evict.

export type ProbeId =
  | "storage-transaction"
  | "alarm-fires"
  | "eviction-keeps-storage"
  | "input-gate-holds"
  | "outbound-fetch"
  | "d1"
  | "kv"
  | "queues"
  | "hibernating-websockets"
  | "wait-until"
  | "worker-websockets"
  | "workers-module"

export const probeIds: ProbeId[] = [
  "storage-transaction",
  "alarm-fires",
  "eviction-keeps-storage",
  "input-gate-holds",
  "outbound-fetch",
  "d1",
  "kv",
  "queues",
  "hibernating-websockets",
  "wait-until",
  "worker-websockets",
  "workers-module",
]

export interface StepRecord {
  step: string
  status: number
  body: unknown
}

export interface OutboundRecord {
  method: string
  url: string
  contentType: string | null
  body: unknown
}

export interface Trace {
  probe: ProbeId
  steps: StepRecord[]
  outbound: OutboundRecord[]
  notes: Record<string, unknown>
}

export interface ProbeRun {
  trace: Trace
  bootMs: number
  runMs: number
}

export interface ProbeTarget {
  readonly name: string
  runTrace(probe: ProbeId): Promise<ProbeRun>
}

export type OutboundHandler = (request: Request) => Response | Promise<Response>

export interface ProbeDriver {
  // A request to the Worker's fetch handler; the path's first segment names the DO.
  fetch(path: string, init?: RequestInit): Promise<Response>
  // Every outbound fetch the app makes goes to the latest handler.
  onOutbound(handler: OutboundHandler): void
  // Evicts every DO: memory dropped, storage and alarms kept.
  restart(): Promise<void>
  sleep(ms: number): Promise<void>
  // A WebSocket to the Worker (an Upgrade request); its frames as frameText gives them.
  websocket(path: string): Promise<ProbeSocket>
  // Leaves every DO idle until it hibernates: memory dropped, storage and accepted WebSockets kept.
  // workerd does it after about ten idle seconds; an emulator evicts the objects.
  hibernate(): Promise<void>
  close(): Promise<void>
}

export interface ProbeSocket {
  send(data: string | Uint8Array<ArrayBuffer>): void
  close(code: number, reason: string): void
  // The next frame not read yet (or "close:<code>:<reason>"), waiting up to timeoutMs of driver.sleep.
  next(timeoutMs?: number): Promise<string>
}

// A frame as the probes compare it: its text, or "bytes:" and the bytes.
export function frameText(data: string | ArrayBuffer | Uint8Array): string {
  return typeof data === "string" ? data : `bytes:${new Uint8Array(data).join(",")}`
}

// Frames as they arrive, and next() over them, for a driver's ProbeSocket.
export class FrameQueue {
  private frames: string[] = []
  private read = 0
  push(frame: string): void {
    this.frames.push(frame)
  }
  async next(sleep: (ms: number) => Promise<void>, timeoutMs = 5000): Promise<string> {
    for (let waited = 0; this.read >= this.frames.length; waited += 20) {
      if (waited >= timeoutMs) return "timeout"
      await sleep(20)
    }
    return this.frames[this.read++]!
  }
}

// The wall clock, captured before any adapter can patch performance.now (an emulating adapter
// with patched globals answers it with its virtual clock while a trial is open).
const wallNow = performance.now.bind(performance)

export function driverTarget(name: string, open: () => Promise<ProbeDriver>): ProbeTarget {
  return {
    name,
    async runTrace(probe) {
      const bootStart = wallNow()
      const driver = await open()
      const bootMs = wallNow() - bootStart
      try {
        const runStart = wallNow()
        const trace = await probes[probe].run(driver)
        return { trace, bootMs, runMs: wallNow() - runStart }
      } finally {
        await driver.close()
      }
    },
  }
}

export async function runAllProbes(target: ProbeTarget): Promise<ProbeRun[]> {
  const runs: ProbeRun[] = []
  for (const id of probeIds) runs.push(await target.runTrace(id))
  return runs
}

export interface GoldenFile {
  recordedFrom: Record<string, string>
  traces: Record<ProbeId, Trace>
}

// Returns one line per disagreement: a trace differing from the golden one, or a
// probe check failing. Empty means the target agrees.
export function diffGolden(runs: ProbeRun[], golden: GoldenFile): string[] {
  const problems: string[] = []
  for (const { trace } of runs) {
    const expected = golden.traces[trace.probe]
    if (!expected) problems.push(`${trace.probe}: no golden trace`)
    else if (stable(trace) !== stable(expected)) problems.push(`${trace.probe}: trace differs from golden`)
    for (const failure of checkProbe(trace)) problems.push(`${trace.probe}: ${failure}`)
  }
  return problems
}

export function checkProbe(trace: Trace): string[] {
  const failures: string[] = []
  probes[trace.probe].check(trace, (ok, message) => {
    if (!ok) failures.push(message)
  })
  return failures
}

export function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  )
}

type Check = (ok: boolean, message: string) => void

interface Probe {
  run(driver: ProbeDriver): Promise<Trace>
  check(trace: Trace, assert: Check): void
}

class Recorder {
  steps = new Map<string, StepRecord>()
  outbound: OutboundRecord[] = []
  notes: Record<string, unknown> = {}

  constructor(
    readonly probe: ProbeId,
    readonly driver: ProbeDriver,
  ) {}

  async request(step: string, path: string, init?: RequestInit): Promise<StepRecord> {
    const res = await this.driver.fetch(path, init)
    const text = await res.text()
    let body: unknown = text
    try {
      body = JSON.parse(text)
    } catch {}
    const record = { step, status: res.status, body }
    if (this.steps.has(step)) throw new Error(`duplicate step ${step}`)
    this.steps.set(step, record)
    return record
  }

  async captureOutbound(request: Request) {
    const text = await request.text()
    let body: unknown = text
    try {
      body = JSON.parse(text)
    } catch {}
    const url = new URL(request.url)
    this.outbound.push({
      method: request.method,
      url: url.origin + url.pathname,
      contentType: request.headers.get("content-type"),
      body,
    })
  }

  // Polls until the body satisfies the predicate; only the final response is recorded,
  // so how many polls it took doesn't enter the trace. The timeout counts the time
  // slept as well as wall-clock time, so it also ends on a virtual clock.
  async waitFor(step: string, path: string, done: (body: any) => boolean, timeoutMs: number) {
    const start = performance.now()
    const poll = 20
    for (let waited = 0; ; waited += poll) {
      const res = await this.driver.fetch(path)
      const body = await res.json()
      if (done(body)) {
        this.steps.set(step, { step, status: res.status, body })
        return
      }
      if (waited >= timeoutMs || performance.now() - start > timeoutMs) {
        this.steps.set(step, { step, status: res.status, body: { timedOut: true, last: body } })
        return
      }
      await this.driver.sleep(poll)
    }
  }

  // A step that isn't a request (a WebSocket frame, say): its value as the body.
  record(step: string, body: unknown) {
    if (this.steps.has(step)) throw new Error(`duplicate step ${step}`)
    this.steps.set(step, { step, status: 0, body })
  }

  // A JSON POST, one operation of the probe app's op routes.
  op(step: string, path: string, op: unknown) {
    return this.request(step, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(op) })
  }

  // Steps are kept in the order the probe declared them, whatever order concurrent
  // requests completed in; the app's own event log records the real ordering.
  trace(order: string[]): Trace {
    const steps = order.map((step) => {
      const record = this.steps.get(step)
      if (!record) throw new Error(`${this.probe}: step ${step} never ran`)
      return record
    })
    return { probe: this.probe, steps, outbound: this.outbound, notes: this.notes }
  }
}

const post = { method: "POST" }
const body = (trace: Trace, step: string): any => trace.steps.find((s) => s.step === step)?.body
const status = (trace: Trace, step: string) => trace.steps.find((s) => s.step === step)?.status
const same = (a: unknown, b: unknown) => stable(a) === stable(b)

// Sleeps in short slices until the promise settles or ms have passed. One long
// sleep would win the race at once on a virtual clock, where sleep(3000) resolves
// before a multi-turn request does, and would leave a timer behind on a real one.
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  sleep: (ms: number) => Promise<void>,
  slice = 50,
): Promise<{ value: T } | "timeout"> {
  let settled: { value: T } | { error: unknown } | undefined
  promise.then(
    (value) => (settled = { value }),
    (error) => (settled = { error }),
  )
  for (let waited = 0; settled === undefined && waited < ms; waited += slice) {
    await sleep(Math.min(slice, ms - waited))
  }
  if (settled === undefined) return "timeout"
  if ("error" in settled) throw settled.error
  return settled
}

export const probes: Record<ProbeId, Probe> = {
  "storage-transaction": {
    async run(d) {
      const r = new Recorder("storage-transaction", d)
      await r.request("read-initial", "/tx/tx/read")
      await r.request("fail", "/tx/tx/fail", post)
      await r.request("read-after-fail", "/tx/tx/read")
      await r.request("ok", "/tx/tx/ok", post)
      await r.request("read-after-ok", "/tx/tx/read")
      return r.trace(["read-initial", "fail", "read-after-fail", "ok", "read-after-ok"])
    },
    check(t, assert) {
      assert(status(t, "fail") === 500, "the failing transaction reports failure")
      assert(same(body(t, "fail")?.seenInside, { a: 1, b: 2 }), "the transaction sees its own writes")
      assert(same(body(t, "read-after-fail"), { a: null, b: null }), "a thrown transaction commits neither key")
      assert(same(body(t, "read-after-ok"), { a: 10, b: 20 }), "a committed transaction persists both keys")
    },
  },

  "alarm-fires": {
    async run(d) {
      const r = new Recorder("alarm-fires", d)
      await r.request("set-60s", "/alarm/alarm/set?delta=60000", post)
      await r.request("state-60s", "/alarm/alarm/state")
      await r.request("set-120s", "/alarm/alarm/set?delta=120000", post)
      await r.request("state-120s", "/alarm/alarm/state")
      await r.request("set-50ms", "/alarm/alarm/set?delta=50", post)
      await r.waitFor("state-fired", "/alarm/alarm/state", (b) => b.alarmRuns >= 1, 10_000)
      await d.sleep(300)
      await r.request("state-later", "/alarm/alarm/state")
      return r.trace(["set-60s", "state-60s", "set-120s", "state-120s", "set-50ms", "state-fired", "state-later"])
    },
    check(t, assert) {
      assert(body(t, "state-60s")?.scheduledIn === 60000, "getAlarm returns the time set")
      assert(body(t, "state-120s")?.scheduledIn === 120000, "setAlarm replaces the pending alarm")
      const fired = body(t, "state-fired")
      assert(fired?.alarmRuns === 1 && fired?.pending === false, "the alarm ran once and is cleared")
      assert(fired?.alarmSawPending === false, "getAlarm() is null inside alarm()")
      assert(body(t, "state-later")?.alarmRuns === 1, "replaced alarms never fire")
    },
  },

  "eviction-keeps-storage": {
    async run(d) {
      const r = new Recorder("eviction-keeps-storage", d)
      await r.request("write-1", "/ev/evict/write", post)
      await r.request("write-2", "/ev/evict/write", post)
      await r.request("read-before", "/ev/evict/read")
      await d.restart()
      await r.request("read-after-restart", "/ev/evict/read")
      await r.request("write-3", "/ev/evict/write", post)
      await r.request("abort", "/ev/evict/abort", post)
      await r.request("read-after-abort", "/ev/evict/read")
      await r.request("cleanup", "/ev/evict/cleanup", post)
      return r.trace([
        "write-1",
        "write-2",
        "read-before",
        "read-after-restart",
        "write-3",
        "abort",
        "read-after-abort",
        "cleanup",
      ])
    },
    check(t, assert) {
      assert(same(body(t, "read-before"), { memCount: 2, persisted: 2, alarmPending: true, alarmScheduledIn: 3600000 }), "before eviction memory and storage agree")
      assert(same(body(t, "read-after-restart"), { memCount: 0, persisted: 2, alarmPending: true, alarmScheduledIn: 3600000 }), "a restart drops memory and keeps storage and the alarm")
      assert(same(body(t, "read-after-abort"), { memCount: 0, persisted: 3, alarmPending: true, alarmScheduledIn: 3600000 }), "ctx.abort drops memory and keeps storage and the alarm")
      assert(status(t, "abort") === 500, "ctx.abort() fails the request in progress")
      assert(body(t, "cleanup")?.alarmPending === false, "deleteAlarm clears the pending alarm")
    },
  },

  "input-gate-holds": {
    async run(d) {
      const r = new Recorder("input-gate-holds", d)
      let b: Promise<StepRecord> | undefined
      let dispatched: () => void = () => {}
      const reached = new Promise<void>((resolve) => (dispatched = resolve))
      d.onOutbound(async (request) => {
        await r.captureOutbound(request)
        if (new URL(request.url).pathname === "/dispatched") {
          // B's request to the object left the Worker before this fetch did.
          dispatched()
          return Response.json({ ok: true })
        }
        // A is inside blockConcurrencyWhile: send B, and release A only once B is on its way
        // to the object (no sleep: the Worker's own fetch is the sync point).
        b = r.request("B", "/gate4/gate/hit?announce=1")
        b.catch(() => {})
        await reached
        return Response.json({ released: true })
      })
      await r.request("A", "/gate4/gate/block", post)
      if (b) await b
      await r.request("log", "/gate4/gate/log")
      return r.trace(["A", "B", "log"])
    },
    check(t, assert) {
      assert(same(body(t, "log")?.log, ["A:enter", "A:exit", "B:enter"]), "B enters only after blockConcurrencyWhile ends")
      assert(same(body(t, "B")?.log, ["A:enter", "A:exit", "B:enter"]), "B sees A's whole critical section")
      assert(same(t.outbound.map((o) => o.url), ["http://sync.tear.test/blocked", "http://sync.tear.test/dispatched"]), "A was released only after B left the Worker")
    },
  },

  "outbound-fetch": {
    async run(d) {
      const r = new Recorder("outbound-fetch", d)
      let b: Promise<StepRecord> | undefined
      d.onOutbound(async (request) => {
        await r.captureOutbound(request)
        // A is suspended on this fetch: if the gate opens, B runs to completion before we reply.
        b = r.request("B", "/gate5/gate/hit")
        b.catch(() => {})
        const result = await withTimeout(b, 3000, (ms) => d.sleep(ms))
        r.notes.bCompletedBeforeOutboundReply = result !== "timeout"
        return Response.json({ chargeId: "ch_1", amount: 42 }, { status: 201 })
      })
      await r.request("A", "/gate5/gate/pay", post)
      if (b) await b
      await r.request("log", "/gate5/gate/log")
      return r.trace(["A", "B", "log"])
    },
    check(t, assert) {
      assert(
        same(t.outbound, [{ method: "POST", url: "http://payments.tear.test/charge", contentType: "application/json", body: { seat: "12A", amount: 42 } }]),
        "the outbound request arrives exactly as sent",
      )
      assert(body(t, "A")?.status === 201 && same(body(t, "A")?.receipt, { chargeId: "ch_1", amount: 42 }), "the outbound response comes back to the object")
      assert(t.notes.bCompletedBeforeOutboundReply === true, "B completes while A awaits the outbound fetch")
      assert(same(body(t, "log")?.log, ["A:enter", "B:enter", "A:fetched"]), "the gate opens during the outbound fetch")
    },
  },

  d1: {
    async run(d) {
      const r = new Recorder("d1", d)
      const W = "/_w/op"
      const steps: [string, unknown][] = [
        ["exec", { op: "d1.exec", sql: "create table t (id integer primary key, v text unique)\ninsert into t (v) values ('a'); insert into t (v) values ('b')" }],
        ["run", { op: "d1.run", sql: "insert into t (v) values (?)", params: ["c"] }],
        ["all", { op: "d1.all", sql: "select * from t order by id" }],
        ["first", { op: "d1.first", sql: "select * from t where id = ?", params: [2] }],
        ["first-column", { op: "d1.first", sql: "select * from t where id = ?", params: [2], column: "v" }],
        ["first-none", { op: "d1.first", sql: "select * from t where id = 99" }],
        ["first-bad-column", { op: "d1.first", sql: "select * from t", column: "nope" }],
        ["raw", { op: "d1.raw", sql: "select id, v from t where id <= 2 order by id" }],
        ["bind-bool", { op: "d1.first", sql: "select ? as x", params: [true], column: "x" }],
        ["duplicate", { op: "d1.run", sql: "insert into t (v) values (?)", params: ["a"] }],
        ["syntax", { op: "d1.all", sql: "selec 1" }],
        ["batch-fails", { op: "d1.batch", statements: [{ sql: "insert into t (v) values ('d')" }, { sql: "insert into t (v) values ('a')" }] }],
        ["after-failed-batch", { op: "d1.all", sql: "select v from t order by v" }],
        ["batch-ok", { op: "d1.batch", statements: [{ sql: "insert into t (v) values (?)", params: ["d"] }, { sql: "select count(*) as n from t" }] }],
        ["clock", { op: "d1.first", sql: "select typeof(CURRENT_TIMESTAMP) as t, typeof(unixepoch()) as u, typeof(random()) as r, length(randomblob(8)) as b" }],
      ]
      for (const [step, op] of steps) await r.op(step, W, op)
      return r.trace(steps.map(([s]) => s))
    },
    check(t, assert) {
      assert(same(body(t, "exec"), { count: 2 }), "exec runs one query per line")
      assert(body(t, "run")?.changes === 1 && body(t, "run")?.last_row_id === 3, "run reports changes and the last row id")
      assert(same(body(t, "all")?.results, [{ id: 1, v: "a" }, { id: 2, v: "b" }, { id: 3, v: "c" }]), "all returns every row")
      assert(same(body(t, "first-column"), { row: "b" }) && same(body(t, "first-none"), { row: null }), "first reads one row or column")
      assert(String(body(t, "duplicate")?.error).startsWith("D1_ERROR: UNIQUE constraint failed: t.v"), "a constraint error is a D1_ERROR")
      assert(same(body(t, "after-failed-batch")?.results, [{ v: "a" }, { v: "b" }, { v: "c" }]), "a failed batch rolls every statement back")
    },
  },

  kv: {
    async run(d) {
      const r = new Recorder("kv", d)
      const W = "/_w/op"
      const steps: [string, unknown][] = [
        ["get-missing", { op: "kv.get", key: "a" }],
        ["put-a", { op: "kv.put", key: "a", value: "1", metadata: { m: 1 } }],
        ["put-b", { op: "kv.put", key: "b", value: '{"x":2}' }],
        ["put-c", { op: "kv.put", key: "c", value: "3" }],
        ["get-a", { op: "kv.get", key: "a" }],
        ["get-b-json", { op: "kv.get", key: "b", type: "json" }],
        ["meta-a", { op: "kv.getWithMetadata", key: "a" }],
        ["meta-missing", { op: "kv.getWithMetadata", key: "zz" }],
        ["list", { op: "kv.list" }],
        ["list-page", { op: "kv.list", limit: 2 }],
        ["list-next", { op: "kv.list", limit: 2, cursor: "Yg==" }],
        ["list-prefix", { op: "kv.list", prefix: "b" }],
        ["overwrite-a", { op: "kv.put", key: "a", value: "one" }],
        ["get-a-again", { op: "kv.getWithMetadata", key: "a" }],
        ["delete-a", { op: "kv.delete", key: "a" }],
        ["get-deleted", { op: "kv.get", key: "a" }],
        ["empty-key", { op: "kv.put", key: "", value: "x" }],
        ["short-ttl", { op: "kv.put", key: "t", value: "x", expirationTtl: 10 }],
      ]
      for (const [step, op] of steps) await r.op(step, W, op)
      return r.trace(steps.map(([s]) => s))
    },
    check(t, assert) {
      assert(same(body(t, "get-a"), { value: "1" }) && same(body(t, "get-missing"), { value: null }), "get reads what put wrote, null when missing")
      assert(same(body(t, "meta-a"), { value: "1", metadata: { m: 1 } }), "metadata is kept with the value")
      assert(same(body(t, "list-page"), { keys: [{ name: "a", metadata: { m: 1 } }, { name: "b" }], list_complete: false, cursor: "Yg==" }), "list pages with a cursor")
      assert(same(body(t, "get-a-again"), { value: "one", metadata: null }), "a put without metadata drops the old metadata")
      assert(same(body(t, "get-deleted"), { value: null }), "delete removes the key")
      assert(same(body(t, "empty-key"), { error: "Key name cannot be empty." }), "an empty key is refused")
    },
  },

  queues: {
    async run(d) {
      const r = new Recorder("queues", d)
      await r.request("send", "/_w/q/send", post)
      // one, two, retry (attempt 1), then retry again (attempt 2): four deliveries.
      await r.waitFor("log", "/_w/q/log", (b) => b.count >= 4, 10_000)
      await d.sleep(300)
      await r.request("log-later", "/_w/q/log")
      return r.trace(["send", "log", "log-later"])
    },
    check(t, assert) {
      const ids = (body(t, "log-later")?.entries ?? []).map((e: any) => `${e.body.id}:${e.attempts}`).sort()
      assert(same(ids, ["one:1", "retry:1", "retry:2", "two:1"]), "every message is delivered, and a retried one again with attempts + 1")
      assert((body(t, "log-later")?.entries ?? []).every((e: any) => e.queue === "probe-jobs"), "the batch names its queue")
    },
  },

  "hibernating-websockets": {
    async run(d) {
      const r = new Recorder("hibernating-websockets", d)
      const ws = await d.websocket("/ws9/ws?tag=room")
      ws.send("hi")
      r.record("reply-1", JSON.parse(await ws.next()))
      await r.request("sockets-1", "/ws9/sockets")
      await d.hibernate()
      ws.send("again")
      r.record("reply-after-hibernation", JSON.parse(await ws.next()))
      await r.request("sockets-after-hibernation", "/ws9/sockets")
      ws.close(1000, "done")
      await r.waitFor("closed", "/ws9/sockets", (b) => b.closed !== null, 5000)
      const other = await d.websocket("/ws9/ws?tag=room")
      other.send("close")
      r.record("server-close", await other.next())
      await r.request("sockets-end", "/ws9/sockets")
      return r.trace(["reply-1", "sockets-1", "reply-after-hibernation", "sockets-after-hibernation", "closed", "server-close", "sockets-end"])
    },
    check(t, assert) {
      assert(same(body(t, "reply-1"), { echo: "hi", n: 1, mem: 1, tags: ["room"] }), "webSocketMessage gets the frame; the attachment and tags are the socket's")
      assert(same(body(t, "sockets-1"), { all: 1, tagged: 1, attachments: [{ n: 1 }], closed: null }), "getWebSockets lists the accepted socket")
      assert(same(body(t, "reply-after-hibernation"), { echo: "again", n: 2, mem: 1, tags: ["room"] }), "after hibernation: a new instance, the same socket and attachment")
      assert(same(body(t, "closed")?.closed, { code: 1000, reason: "done", wasClean: true }), "a client close reaches webSocketClose")
      assert(body(t, "server-close") === "close:4000:bye", "a server close reaches the client")
      assert(body(t, "sockets-end")?.all === 0, "closed sockets are gone")
    },
  },

  "wait-until": {
    async run(d) {
      const r = new Recorder("wait-until", d)
      await r.request("respond", "/_w/wu", post)
      await r.waitFor("object-write", "/wu10/wu/read", (b) => b.wu !== null, 5000)
      await r.op("kv-write", "/_w/op", { op: "kv.get", key: "wu" })
      return r.trace(["respond", "object-write", "kv-write"])
    },
    check(t, assert) {
      assert(same(body(t, "respond"), { returned: true }), "the response returns at once")
      assert(same(body(t, "object-write"), { wu: 1 }), "a stub request passed to waitUntil completes after the response")
      assert(same(body(t, "kv-write"), { value: "written" }), "a chain passed to waitUntil completes after the response")
    },
  },

  "worker-websockets": {
    async run(d) {
      const r = new Recorder("worker-websockets", d)
      const order: string[] = []
      const record = (step: string, value: unknown) => {
        order.push(step)
        r.record(step, value)
      }
      const log = async (step: string) => {
        order.push(step)
        await r.request(step, "/_w/ws/log")
      }
      const open = async () => {
        const ws = await d.websocket("/_w/ws")
        await ws.next()
        return ws
      }
      const a = await d.websocket("/_w/ws")
      record("before-101", await a.next())
      a.send("hi")
      record("echo", await a.next())
      a.send(new Uint8Array([1, 2, 255]))
      record("echo-binary", await a.next())
      a.send("timer")
      record("timer", await a.next())
      a.send("close")
      record("worker-close", await a.next())
      await d.sleep(50)
      await log("log-worker-close")

      const b = await open()
      const other = await open()
      b.send("leftover")
      other.send("still here")
      record("other-echo", await other.next())
      other.send("throw")
      record("throw", await other.next())
      b.close(4002, "client bye")
      record("client-close", await b.next())
      await d.sleep(500)
      await log("log-end")
      return r.trace(order)
    },
    check(t, assert) {
      assert(body(t, "before-101") === "before the 101", "a frame sent before the 101 reaches the client")
      assert(body(t, "echo") === "hi" && body(t, "echo-binary") === "bytes:1,2,255", "text and binary frames reach the listener and come back")
      assert(body(t, "timer") === "timer fired", "a listener's timer runs while the socket is open, without waitUntil")
      assert(body(t, "worker-close") === "close:4001:worker bye", "the Worker's close code and reason reach the client")
      assert(same(body(t, "log-worker-close"), ["close:4001:worker bye:true"]), "the client's answer reaches the close listener")
      assert(body(t, "client-close") === "close:4002:client bye", "a client's close is answered with its own code and reason")
      assert(same(body(t, "log-end")?.slice(1), ["error:Uncaught Error: planned listener failure", "close:4002:client bye:true"]), "a throw gives the socket an error event, and work left once the sockets closed is dropped")
    },
  },
  "workers-module": {
    async run(d) {
      const r = new Recorder("workers-module", d)
      await r.request("names", "/_w/module/names")
      await r.request("join", "/_w/module/join", post)
      await r.request("construct", "/_w/module/construct")
      await r.request("env-write", "/_w/module/env-write", post)
      await r.request("env-read", "/_w/module/env-read")
      return r.trace(["names", "join", "construct", "env-write", "env-read"])
    },
    check(t, assert) {
      assert(body(t, "names")?.DurableObject === "function", "the module exports DurableObject")
      assert(same(body(t, "join"), { members: ["ann"], room: "lobby", kv: "function" }), "a method of a DurableObject has its ctx and env")
      assert(same(body(t, "construct")?.both, ["ctx", "env"]), "DurableObject keeps ctx and env")
      assert(body(t, "construct")?.["ctx only"]?.error !== undefined, "DurableObject refuses a missing env")
      assert(body(t, "env-write")?.handler === "imported", "a change to the imported env is seen in the handler's")
      assert(body(t, "env-read")?.note === "imported", "the change is still there in the next request")
      assert(body(t, "env-read")?.refusedAtTop?.error?.startsWith("Disallowed operation"), "a KV call at the top of the file is refused")
    },
  },
}
