import { expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { openWorkerd } from "../src/workerd.ts"
import { childProcesses } from "./processes.ts"

const persistDirs = () => readdirSync(tmpdir()).filter((name) => name.startsWith("tear-cf-probes-")).sort()

test("a boot that fails before Miniflare starts leaves no persistence directory", async () => {
  const before = persistDirs()
  await expect(
    openWorkerd(() => {
      throw new Error("planted transform failure")
    }),
  ).rejects.toThrow("planted transform failure")
  expect(persistDirs()).toEqual(before)
})

test("a worker that fails to start leaves no persistence directory and no workerd", async () => {
  const before = persistDirs()
  await expect(openWorkerd((source) => 'throw new Error("planted boot failure")\n' + source)).rejects.toThrow()
  expect(persistDirs()).toEqual(before)
  expect(childProcesses().filter((p) => p.comm.includes("workerd"))).toEqual([])
}, 30_000)
