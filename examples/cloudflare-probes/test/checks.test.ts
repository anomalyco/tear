import { expect, test } from "bun:test"
import golden from "../golden/workerd.json"
import { checkProbe, type GoldenFile, type Trace } from "../src/target.ts"

const traces = (golden as unknown as GoldenFile).traces

function edit(trace: Trace, step: string, change: (s: { status: number; body: any }) => void): Trace {
  const copy = structuredClone(trace)
  change(copy.steps.find((s) => s.step === step)!)
  return copy
}

test("the golden traces pass every check", () => {
  for (const trace of Object.values(traces)) expect(checkProbe(trace)).toEqual([])
})

test("checks catch an alarm still pending inside alarm()", () => {
  const trace = edit(traces["alarm-fires"], "state-fired", (s) => (s.body.alarmSawPending = true))
  expect(checkProbe(trace)).toContain("getAlarm() is null inside alarm()")
})

test("checks catch ctx.abort() not failing the request in progress", () => {
  const trace = edit(traces["eviction-keeps-storage"], "abort", (s) => (s.status = 200))
  expect(checkProbe(trace)).toContain("ctx.abort() fails the request in progress")
})

test("checks catch cloudflare:workers behaving otherwise", () => {
  const broken = (step: string, change: (s: { status: number; body: any }) => void) => checkProbe(edit(traces["workers-module"], step, change))
  expect(broken("names", (s) => delete s.body.DurableObject)).toContain("the module exports DurableObject")
  expect(broken("join", (s) => (s.body.room = null))).toContain("a method of a DurableObject has its ctx and env")
  expect(broken("construct", (s) => (s.body.both = ["ctx"]))).toContain("DurableObject keeps ctx and env")
  expect(broken("construct", (s) => (s.body["ctx only"] = ["ctx", "env"]))).toContain("DurableObject refuses a missing env")
  expect(broken("env-write", (s) => delete s.body.handler)).toContain("a change to the imported env is seen in the handler's")
  expect(broken("env-read", (s) => delete s.body.note)).toContain("the change is still there in the next request")
  expect(broken("env-read", (s) => (s.body.refusedAtTop = null))).toContain("a KV call at the top of the file is refused")
})

test("checks catch deleteAlarm leaving the alarm pending", () => {
  const trace = edit(traces["eviction-keeps-storage"], "cleanup", (s) => (s.body.alarmPending = true))
  expect(checkProbe(trace)).toContain("deleteAlarm clears the pending alarm")
})
