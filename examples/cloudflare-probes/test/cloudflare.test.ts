// Spike S4's acceptance (plan §18, "the probes agree on both sides"): the unmodified probe app
// and wrangler.toml under @anomaly/tear-cloudflare agree 10/10 with golden/workerd.json and with a live
// workerd run, and the two planted bugs fail on the emulated side as they do on workerd.

import { afterAll, expect, test } from "bun:test"
import { globalHooksInstalled } from "@anomaly/tear/host/effect"
import { raw } from "@anomaly/tear/host/system"
import golden from "../golden/workerd.json"
import { cloudflareTarget, openCloudflare } from "../src/cloudflare.ts"
import { checkProbe, diffGolden, driverTarget, probeIds, type GoldenFile, type ProbeId, type ProbeRun, type ProbeTarget } from "../src/target.ts"
import type { Transform } from "../src/workerd.ts"
import { workerdTarget } from "../src/workerd.ts"
import { childProcesses } from "./processes.ts"

const recorded = golden as unknown as GoldenFile

// Wall-clock time from the raw clock: patched globals virtualize performance.now while a trial is open.
async function timed(target: ProbeTarget, id: ProbeId): Promise<ProbeRun & { wallMs: number }> {
  const start = raw.performanceNow()
  const run = await target.runTrace(id)
  return { ...run, wallMs: raw.performanceNow() - start }
}

const runs: ProbeRun[] = []
interface Timing {
  probe: ProbeId
  workerd: ProbeRun & { wallMs: number }
  cloudflare: ProbeRun & { wallMs: number }
}
const timings: Timing[] = []

for (const id of probeIds) {
  test(`@anomaly/tear-cloudflare agrees with golden and live workerd: ${id}`, async () => {
    const emulated = await timed(cloudflareTarget, id)
    expect(globalHooksInstalled()).toBe(false)
    const real = await timed(workerdTarget, id)
    runs.push(emulated)
    timings.push({ probe: id, workerd: real, cloudflare: emulated })
    // Timings are wall-clock on both sides, even while the emulated side's globals are patched.
    expect(emulated.bootMs).toBeGreaterThanOrEqual(0)
    expect(emulated.runMs).toBeLessThanOrEqual(emulated.wallMs)
    expect(checkProbe(emulated.trace)).toEqual([])
    expect(emulated.trace).toEqual(recorded.traces[id])
    expect(emulated.trace).toEqual(real.trace)
  }, 30_000)
}

test("@anomaly/tear-cloudflare agrees with golden 10/10", () => {
  expect(runs.map((r) => r.trace.probe)).toEqual(probeIds)
  expect(diffGolden(runs, recorded)).toEqual([])
})

test("@anomaly/tear-cloudflare gives the same traces on every run", async () => {
  for (const id of probeIds) {
    const again = await cloudflareTarget.runTrace(id)
    expect(again.trace).toEqual(runs.find((r) => r.trace.probe === id)!.trace)
  }
})

// The same planted bugs as test/workerd.test.ts, in the app @anomaly/tear-cloudflare loads.
const planted = (name: string, ...edits: [string, string][]) => {
  const transform: Transform = (source) =>
    edits.reduce((out, [from, to]) => {
      if (!out.includes(from)) throw new Error(`${name}: pattern not found: ${from}`)
      return out.replace(from, to)
    }, source)
  return driverTarget(name, () => openCloudflare(transform))
}

test("@anomaly/tear-cloudflare: probes catch a transaction that doesn't roll back", async () => {
  const target = planted("no-rollback", [
    "await storage.transaction(async (txn) =>",
    "await ((fn: any) => fn(storage))(async (txn: DurableObjectTransaction) =>",
  ])
  const run = await target.runTrace("storage-transaction")
  expect(checkProbe(run.trace)).toContain("a thrown transaction commits neither key")
  expect(diffGolden([run], recorded)).toContain("storage-transaction: trace differs from golden")
}, 30_000)

test("@anomaly/tear-cloudflare: probes catch a critical section without blockConcurrencyWhile", async () => {
  const target = planted(
    "no-gate",
    ["await this.ctx.blockConcurrencyWhile(async () => {", "await (async () => {"],
    ['this.log.push("A:exit")\n        })', 'this.log.push("A:exit")\n        })()'],
  )
  const run = await target.runTrace("input-gate-holds")
  expect(checkProbe(run.trace)).toContain("B enters only after blockConcurrencyWhile ends")
  expect(diffGolden([run], recorded)).toContain("input-gate-holds: trace differs from golden")
}, 30_000)

afterAll(() => {
  if (timings.length > 0) {
    const ms = (n: number) => n.toFixed(1).padStart(7)
    const row = (probe: string, w: Timing["workerd"], c: Timing["cloudflare"]) =>
      `  ${probe.padEnd(24)} | ${ms(w.bootMs)} ${ms(w.runMs)} ${ms(w.wallMs)} | ${ms(c.bootMs)} ${ms(c.runMs)} ${ms(c.wallMs)} | ${(w.wallMs / c.wallMs).toFixed(1).padStart(5)}x`
    const sum = (side: "workerd" | "cloudflare") =>
      timings.reduce((acc, t) => ({ ...acc, bootMs: acc.bootMs + t[side].bootMs, runMs: acc.runMs + t[side].runMs, wallMs: acc.wallMs + t[side].wallMs }), { ...timings[0]![side], bootMs: 0, runMs: 0, wallMs: 0 })
    console.log(
      [
        "wall-clock ms per probe: boot, run, total (boot + run + close)",
        `  ${"probe".padEnd(24)} | ${"workerd".padEnd(23)} | ${"@anomaly/tear-cloudflare".padEnd(23)} | speedup`,
        ...timings.map((t) => row(t.probe, t.workerd, t.cloudflare)),
        row("total", sum("workerd"), sum("cloudflare")),
      ].join("\n"),
    )
  }
  expect(globalHooksInstalled()).toBe(false)
  expect(childProcesses().filter((p) => p.comm.includes("workerd"))).toEqual([])
})
