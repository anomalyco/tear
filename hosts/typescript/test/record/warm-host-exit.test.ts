/**
 * S5-10: recorders on a warm host that never finishes. A recorder from an earlier run whose
 * directory tear cleared (another trial, or another attempt of a replay) writes nothing as the
 * process exits, and screens a killed process saved are drawn even when the next one captures none.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const INDEX = JSON.stringify(join(import.meta.dir, "../../src/record/index.ts"));
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "tear-record-warm-"));
  dirs.push(d);
  return d;
};

function run(script: string, dir: string): void {
  const proc = Bun.spawnSync(["bun", "-e", script], { stderr: "pipe", env: { ...process.env, REC_DIR: dir } });
  expect(proc.stderr.toString()).toBe("");
  expect(proc.exitCode).toBe(0);
}

const labels = (dir: string) =>
  readFileSync(join(dir, "frames.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { seq: number; tNs: string; label?: string });

describe("S5-10: a warm host without stop", () => {
  test("a terminal recorder from a cleared run writes nothing as the process exits", () => {
    const dir = tmp();
    run(
      `
      import { rmSync } from "node:fs";
      import { createTerminalSpanRecorder } from ${INDEX};
      const screen = (text) => ({ cols: 8, rows: 1, lines: [{ spans: [{ text }] }] });
      const first = createTerminalSpanRecorder(process.env.REC_DIR, { node: "tui" });
      first.capture(5n, screen("one"), "attempt 1");
      first.capture(6n, screen("two"), "attempt 1");
      // The next attempt's open clears the host's recording directory.
      rmSync(process.env.REC_DIR, { recursive: true, force: true });
      const second = createTerminalSpanRecorder(process.env.REC_DIR, { node: "tui" });
      second.capture(5n, screen("one"), "attempt 2");
    `,
      dir,
    );
    expect(labels(dir).map((l) => [l.seq, l.tNs, l.label])).toEqual([[0, "5", "attempt 2"]]);
  });

  test("a screenshot recorder from a cleared run writes nothing as the process exits", () => {
    const dir = tmp();
    run(
      `
      import { rmSync } from "node:fs";
      import { createFrameSeriesRecorder, encodePng } from ${INDEX};
      const png = encodePng(2, 2, new Uint8Array(2 * 2 * 3), 3);
      const first = createFrameSeriesRecorder(process.env.REC_DIR, { node: "web" });
      first.pushPng(5n, png, { label: "attempt 1" });
      rmSync(process.env.REC_DIR, { recursive: true, force: true });
      const second = createFrameSeriesRecorder(process.env.REC_DIR, { node: "web" });
      second.pushPng(7n, png, { label: "attempt 2" });
    `,
      dir,
    );
    expect(labels(dir).map((l) => [l.seq, l.tNs, l.label])).toEqual([[0, "7", "attempt 2"]]);
  });

  test("screens a killed process saved are drawn when the next one exits having captured none", () => {
    const dir = tmp();
    const saved = { tNs: "5", frame: { cols: 4, rows: 1, lines: [{ spans: [{ text: "old" }] }] }, label: "saved" };
    writeFileSync(join(dir, "frames.pending.jsonl"), JSON.stringify(saved) + "\n");
    run(
      `
      import { createTerminalSpanRecorder } from ${INDEX};
      createTerminalSpanRecorder(process.env.REC_DIR, { node: "tui" });
    `,
      dir,
    );
    expect(existsSync(join(dir, "frames.pending.jsonl"))).toBe(false);
    expect(labels(dir).map((l) => l.label)).toEqual(["saved"]);
  });
});
