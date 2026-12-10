import { expect, test } from "bun:test"
import { withTimeout } from "../src/target.ts"

const turns = async <T>(n: number, value: T) => {
  for (let i = 0; i < n; i++) await Promise.resolve()
  return value
}

test("an immediate virtual sleep doesn't beat a promise settling a few turns later", async () => {
  let sleeps = 0
  const result = await withTimeout(turns(3, "b"), 3000, async () => {
    sleeps += 1
  })
  expect(result).toEqual({ value: "b" })
  expect(sleeps).toBeGreaterThan(0)
  expect(sleeps).toBeLessThan(60)
})

test("a promise that never settles times out after ms of slices", async () => {
  const slept: number[] = []
  const result = await withTimeout(new Promise(() => {}), 120, async (ms) => {
    slept.push(ms)
  })
  expect(result).toBe("timeout")
  expect(slept).toEqual([50, 50, 20])
})

test("a rejection is rethrown, not reported as a timeout", async () => {
  const failing = turns(2, 0).then(() => {
    throw new Error("B failed")
  })
  await expect(withTimeout(failing, 3000, async () => {})).rejects.toThrow("B failed")
})

test("on a real clock it returns as soon as the promise settles", async () => {
  const start = performance.now()
  const result = await withTimeout(Bun.sleep(10).then(() => "b"), 3000, (ms) => Bun.sleep(ms))
  expect(result).toEqual({ value: "b" })
  expect(performance.now() - start).toBeLessThan(500)
})
