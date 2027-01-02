// The probe app's operations (probes/worker.ts serves them at /_w/op and /<object>/op): what
// probes 6 and 7 and the platform model's traces send. Plain types, shared by both sides.

// One KV or D1 operation, run by the Worker.
export type WorkerOp =
  | { op: "kv.put"; key: string; value: string; metadata?: unknown; expirationTtl?: number }
  | { op: "kv.get"; key: string; type?: "text" | "json" }
  | { op: "kv.getWithMetadata"; key: string }
  | { op: "kv.delete"; key: string }
  | { op: "kv.list"; prefix?: string; limit?: number; cursor?: string }
  | { op: "d1.exec"; sql: string }
  | { op: "d1.run"; sql: string; params?: unknown[] }
  | { op: "d1.all"; sql: string; params?: unknown[] }
  | { op: "d1.first"; sql: string; params?: unknown[]; column?: string }
  | { op: "d1.raw"; sql: string; params?: unknown[] }
  | { op: "d1.batch"; statements: { sql: string; params?: unknown[] }[] }

// One Durable Object storage operation, run by the object.
export type ObjectOp =
  | { op: "get"; key: string }
  | { op: "getMany"; keys: string[] }
  | { op: "put"; key: string; value: unknown }
  | { op: "putMany"; entries: Record<string, unknown> }
  | { op: "delete"; key: string }
  | { op: "deleteMany"; keys: string[] }
  | { op: "list"; prefix?: string; limit?: number; reverse?: boolean; start?: string; end?: string }
  | { op: "deleteAll" }
  | { op: "txn"; writes: { key: string; value: unknown }[]; fail: boolean }
  | { op: "txnSync"; key: string; innerFails: boolean; fail: boolean }
  | { op: "syncKv"; key: string; value: unknown; fail: boolean }
  | { op: "setAlarm"; inMs: number }
  | { op: "getAlarm" }
  | { op: "deleteAlarm" }
  | { op: "alarmRuns" }
  | { op: "sql"; query: string; params?: (string | number | null)[] }
  | { op: "mem" }
