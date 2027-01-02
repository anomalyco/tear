// The platform model (plan §15.1): 20 seeded traces over DO storage, transactions, SQL, alarms,
// eviction, D1 and KV, each run serially on real workerd and on @anomaly/tear-cloudflare. Every trace
// must give the same results on both, step for step.

import { afterAll, expect, test } from "bun:test"
import { globalHooksInstalled } from "@anomaly/tear/host/effect"
import { openCloudflare } from "../src/cloudflare.ts"
import { generateTrace, runModelTrace, type ModelResult } from "../src/platform-model.ts"
import { stable } from "../src/target.ts"
import { openWorkerd } from "../src/workerd.ts"
import { childProcesses } from "./processes.ts"

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1)
let agreed = 0

const firstDifference = (a: ModelResult[], b: ModelResult[]) => {
  const i = a.findIndex((x, n) => stable(x) !== stable(b[n]))
  return i === -1 ? null : { emulated: a[i], workerd: b[i] }
}

for (const seed of SEEDS) {
  test(`trace ${seed}: @anomaly/tear-cloudflare and workerd agree on every step`, async () => {
    const emulated = await runModelTrace(() => openCloudflare(), seed)
    const real = await runModelTrace(() => openWorkerd(), seed)
    expect(firstDifference(emulated, real)).toBeNull()
    expect(emulated).toHaveLength(generateTrace(seed).length)
    agreed += 1
  }, 30_000)
}

test("the traces cover every kind of step", () => {
  const kinds = new Set(SEEDS.flatMap((s) => generateTrace(s).map((x) => (x.kind === "object" || x.kind === "worker" ? `${x.kind}:${x.op.op}` : x.kind))))
  for (const k of ["object:txn", "object:txnSync", "object:syncKv", "object:sql", "object:setAlarm", "object:deleteAll", "abort", "restart", "fire-alarm", "worker:d1.batch", "worker:kv.put", "worker:kv.list"]) {
    expect(kinds).toContain(k)
  }
})

test("a target that drifts from workerd is caught (negative control)", async () => {
  // A transaction whose failure doesn't roll it back, on the emulated side only.
  const seed = SEEDS.find((s) => generateTrace(s).some((x) => x.kind === "object" && x.op.op === "txn" && x.op.fail))!
  const drifted = await runModelTrace(() => openCloudflare((src) => src.replace('if (o.fail) throw new Error("planned failure")', "if (o.fail) return seen")), seed)
  const real = await runModelTrace(() => openWorkerd(), seed)
  expect(firstDifference(drifted, real)).not.toBeNull()
}, 30_000)

afterAll(() => {
  console.log(`platform model: ${agreed}/${SEEDS.length} traces agree between @anomaly/tear-cloudflare and workerd`)
  expect(globalHooksInstalled()).toBe(false)
  expect(childProcesses().filter((p) => p.comm.includes("workerd"))).toEqual([])
})
