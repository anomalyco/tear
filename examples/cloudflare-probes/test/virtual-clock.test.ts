import { expect, test } from "bun:test"
import { checkProbe, driverTarget } from "../src/target.ts"
import { fakeDriver } from "./fake.ts"

test("outbound-fetch waits for a multi-turn B on a virtual clock", async () => {
  const fake = fakeDriver({ turns: 3 })
  const run = await driverTarget("fake", async () => fake.driver).runTrace("outbound-fetch")
  expect(run.trace.notes.bCompletedBeforeOutboundReply).toBe(true)
  expect(checkProbe(run.trace)).toEqual([])
  // B finished within the first few slices, and the timeout stopped sleeping once it did.
  expect(fake.virtualMs()).toBeGreaterThan(0)
  expect(fake.virtualMs()).toBeLessThan(3000)
})
