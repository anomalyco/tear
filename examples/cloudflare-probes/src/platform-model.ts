// The platform model (plan §15.1): seeded random traces over Durable Object storage,
// transactions, SQL, alarms, eviction (a restart, ctx.abort), D1 and KV, each run serially
// against a target. Real workerd runs them one request at a time, so its own nondeterminism
// doesn't enter; a target agrees with workerd when every trace gives the same results.
//
// A trace is a list of steps; each is one request to the probe app's op routes (src/target.ts
// documents the app), or a driver action (restart, sleep until an alarm fires).

import type { ProbeDriver, ProbeTarget } from "./target.ts"
import type { ObjectOp, WorkerOp } from "./ops.ts"

export type ModelStep =
  | { kind: "object"; object: string; op: ObjectOp }
  | { kind: "worker"; op: WorkerOp }
  | { kind: "abort"; object: string }
  | { kind: "restart" }
  | { kind: "fire-alarm"; object: string }

export interface ModelResult {
  readonly step: number
  readonly what: string
  readonly status: number
  readonly body: unknown
}

// A small seeded generator (mulberry32): the same seed, the same trace, on any target.
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const OBJECTS = ["m1", "m2"]
const KEYS = ["a", "b", "c", "d"]

export function generateTrace(seed: number, length = 16): ModelStep[] {
  const r = rng(seed)
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
  const value = () => pick<unknown>([1, 2, "x", { n: 3 }, [4, 5], true, null])
  const key = () => pick(KEYS)
  const obj = () => pick(OBJECTS)
  const steps: ModelStep[] = [{ kind: "worker", op: { op: "d1.exec", sql: "create table if not exists kvt (k text primary key, v integer not null)" } }]
  for (const o of OBJECTS) steps.push({ kind: "object", object: o, op: { op: "sql", query: "create table if not exists t (k text primary key, v integer)" } })
  const gens: (() => ModelStep)[] = [
    () => ({ kind: "object", object: obj(), op: { op: "get", key: key() } }),
    () => ({ kind: "object", object: obj(), op: { op: "put", key: key(), value: value() ?? 0 } }),
    () => ({ kind: "object", object: obj(), op: { op: "delete", key: key() } }),
    () => ({ kind: "object", object: obj(), op: { op: "getMany", keys: [key(), key()] } }),
    () => ({ kind: "object", object: obj(), op: { op: "putMany", entries: { [key()]: value() ?? 1, [key()]: value() ?? 2 } } }),
    () => ({ kind: "object", object: obj(), op: { op: "deleteMany", keys: [key(), key()] } }),
    () => ({ kind: "object", object: obj(), op: { op: "list", prefix: pick([undefined, "a", "b"]), limit: pick([undefined, 2]), reverse: pick([undefined, true]) } }),
    () => ({ kind: "object", object: obj(), op: { op: "deleteAll" } }),
    () => ({ kind: "object", object: obj(), op: { op: "txn", writes: [{ key: key(), value: value() ?? 7 }, { key: key(), value: pick([null, 8]) }], fail: r() < 0.5 } }),
    () => ({ kind: "object", object: obj(), op: { op: "txnSync", key: key(), innerFails: r() < 0.5, fail: r() < 0.5 } }),
    () => ({ kind: "object", object: obj(), op: { op: "syncKv", key: key(), value: value() ?? 9, fail: r() < 0.5 } }),
    () => ({ kind: "object", object: obj(), op: { op: "setAlarm", inMs: pick([60_000, 3_600_000]) } }),
    () => ({ kind: "object", object: obj(), op: { op: "getAlarm" } }),
    () => ({ kind: "object", object: obj(), op: { op: "deleteAlarm" } }),
    () => ({ kind: "object", object: obj(), op: { op: "sql", query: "insert into t (k, v) values (?, ?)", params: [key(), Math.floor(r() * 10)] } }),
    () => ({ kind: "object", object: obj(), op: { op: "sql", query: "select k, v from t order by k" } }),
    () => ({ kind: "object", object: obj(), op: { op: "mem" } }),
    () => ({ kind: "abort", object: obj() }),
    () => ({ kind: "restart" }),
    () => ({ kind: "fire-alarm", object: obj() }),
    () => ({ kind: "worker", op: { op: "d1.run", sql: "insert into kvt (k, v) values (?, ?)", params: [key(), Math.floor(r() * 10)] } }),
    () => ({ kind: "worker", op: { op: "d1.run", sql: "insert into kvt (k, v) values (?, ?) on conflict(k) do update set v = v + excluded.v", params: [key(), 1] } }),
    () => ({ kind: "worker", op: { op: "d1.all", sql: "select * from kvt order by k" } }),
    () => ({ kind: "worker", op: { op: "d1.first", sql: "select v from kvt where k = ?", params: [key()], column: "v" } }),
    () => ({
      kind: "worker",
      op: { op: "d1.batch", statements: [{ sql: "insert into kvt (k, v) values (?, 1)", params: [key()] }, { sql: "insert into kvt (k, v) values (?, 2)", params: [key()] }] },
    }),
    () => ({ kind: "worker", op: { op: "kv.put", key: key(), value: String(value()) } }),
    () => ({ kind: "worker", op: { op: "kv.get", key: key() } }),
    () => ({ kind: "worker", op: { op: "kv.delete", key: key() } }),
    () => ({ kind: "worker", op: { op: "kv.list", prefix: pick([undefined, "a"]) } }),
  ]
  while (steps.length < length) steps.push(pick(gens)())
  return steps
}

function describe(s: ModelStep): string {
  if (s.kind === "object") return `${s.object} ${s.op.op}`
  if (s.kind === "worker") return `worker ${s.op.op}`
  if (s.kind === "abort" || s.kind === "fire-alarm") return `${s.object} ${s.kind}`
  return s.kind
}

async function call(d: ProbeDriver, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const res = await d.fetch(path, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  const text = await res.text()
  try {
    return { status: res.status, body: JSON.parse(text) }
  } catch {
    return { status: res.status, body: text }
  }
}

export async function runTrace(d: ProbeDriver, steps: readonly ModelStep[]): Promise<ModelResult[]> {
  const out: ModelResult[] = []
  for (const [i, s] of steps.entries()) {
    let r: { status: number; body: unknown }
    switch (s.kind) {
      case "object":
        r = await call(d, `/${s.object}/op`, s.op)
        break
      case "worker":
        r = await call(d, "/_w/op", s.op)
        break
      case "abort":
        r = await call(d, `/${s.object}/abort`, {})
        break
      case "restart":
        await d.restart()
        r = { status: 0, body: null }
        break
      case "fire-alarm": {
        const before = (await call(d, `/${s.object}/op`, { op: "alarmRuns" })).body as { runs: number }
        await call(d, `/${s.object}/op`, { op: "setAlarm", inMs: 50 })
        let runs = before.runs
        for (let waited = 0; runs === before.runs && waited < 5000; waited += 20) {
          await d.sleep(20)
          runs = ((await call(d, `/${s.object}/op`, { op: "alarmRuns" })).body as { runs: number }).runs
        }
        r = { status: 200, body: { fired: runs - before.runs, after: (await call(d, `/${s.object}/op`, { op: "getAlarm" })).body } }
        break
      }
    }
    out.push({ step: i, what: describe(s), ...r })
  }
  return out
}

// Runs the trace of `seed` on a fresh instance of `target`'s driver.
export async function runModelTrace(open: () => Promise<ProbeDriver>, seed: number, length?: number): Promise<ModelResult[]> {
  const d = await open()
  try {
    return await runTrace(d, generateTrace(seed, length))
  } finally {
    await d.close()
  }
}

export type { ProbeTarget }
