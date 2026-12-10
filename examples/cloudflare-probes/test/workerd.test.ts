import { afterAll, expect, test } from "bun:test"
import golden from "../golden/workerd.json"
import { checkProbe, diffGolden, driverTarget, probeIds, type GoldenFile, type ProbeRun } from "../src/target.ts"
import { openWorkerd, versions, workerdTarget } from "../src/workerd.ts"
import { childProcesses } from "./processes.ts"

const recorded = golden as unknown as GoldenFile

test("golden/workerd.json was recorded from the installed workerd", async () => {
  expect(recorded.recordedFrom).toEqual(await versions())
})

const runs: ProbeRun[] = []

for (const id of probeIds) {
  test(`workerd agrees with golden: ${id}`, async () => {
    const run = await workerdTarget.runTrace(id)
    runs.push(run)
    console.log(`${id}: boot ${run.bootMs.toFixed(0)} ms, run ${run.runMs.toFixed(0)} ms`)
    expect(checkProbe(run.trace)).toEqual([])
    expect(run.trace).toEqual(recorded.traces[id])
  }, 30_000)
}

test("workerd agrees with golden 10/10", () => {
  expect(runs.map((r) => r.trace.probe)).toEqual(probeIds)
  expect(diffGolden(runs, recorded)).toEqual([])
})

// Negative controls: the probes must notice a target that gets the semantics wrong.
const planted = (name: string, ...edits: [string, string][]) =>
  driverTarget(name, () =>
    openWorkerd((source) =>
      edits.reduce((out, [from, to]) => {
        if (!out.includes(from)) throw new Error(`${name}: pattern not found: ${from}`)
        return out.replace(from, to)
      }, source),
    ),
  )

test("probes catch a transaction that doesn't roll back", async () => {
  const target = planted("no-rollback", [
    "await storage.transaction(async (txn) =>",
    "await ((fn: any) => fn(storage))(async (txn: DurableObjectTransaction) =>",
  ])
  const run = await target.runTrace("storage-transaction")
  expect(checkProbe(run.trace)).toContain("a thrown transaction commits neither key")
}, 30_000)

test("probes catch a critical section without blockConcurrencyWhile", async () => {
  const target = planted(
    "no-gate",
    ["await this.ctx.blockConcurrencyWhile(async () => {", "await (async () => {"],
    ['this.log.push("A:exit")\n        })', 'this.log.push("A:exit")\n        })()'],
  )
  const run = await target.runTrace("input-gate-holds")
  expect(checkProbe(run.trace)).toContain("B enters only after blockConcurrencyWhile ends")
}, 30_000)

afterAll(() => {
  expect(childProcesses().filter((p) => p.comm.includes("workerd"))).toEqual([])
})
