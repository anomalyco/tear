import { expect, test } from "bun:test"
import { childProcesses } from "./processes.ts"

test("the process check sees a real child, so it can't pass vacuously", () => {
  const child = Bun.spawn(["sleep", "5"])
  try {
    expect(childProcesses().map((p) => p.pid)).toContain(child.pid)
  } finally {
    child.kill()
  }
})
