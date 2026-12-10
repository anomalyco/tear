import { expect } from "bun:test"

// Children of this process, from a ps invocation that works on Linux and macOS.
export function childProcesses(): { pid: number; comm: string }[] {
  const ps = Bun.spawnSync(["ps", "-ax", "-o", "pid=,ppid=,comm="])
  expect(ps.exitCode).toBe(0)
  return ps.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null && Number(m[2]) === process.pid)
    .map((m) => ({ pid: Number(m[1]), comm: m[3]! }))
}
