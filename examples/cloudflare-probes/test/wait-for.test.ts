import { expect, test } from "bun:test"
import { checkProbe, driverTarget } from "../src/target.ts"
import { fakeDriver } from "./fake.ts"

test("waitFor times out on virtual time when an alarm never fires", async () => {
  const fake = fakeDriver({ alarmFires: false })
  const start = performance.now()
  const run = await driverTarget("fake", async () => fake.driver).runTrace("alarm-fires")
  expect(performance.now() - start).toBeLessThan(1000)
  const fired = run.trace.steps.find((s) => s.step === "state-fired")?.body as { timedOut?: boolean }
  expect(fired.timedOut).toBe(true)
  expect(checkProbe(run.trace)).toContain("the alarm ran once and is cleared")
}, 3000)

test("waitFor sees an alarm fire on virtual time", async () => {
  const fake = fakeDriver({ alarmFires: true })
  const run = await driverTarget("fake", async () => fake.driver).runTrace("alarm-fires")
  expect(checkProbe(run.trace)).toEqual([])
})
