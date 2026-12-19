/**
 * The three component tests under the real `tear test` (one `.tear.tsx` per component, each one
 * page in headless Chromium): the fixed components pass, and each planted bug is found, shrinks to
 * a short sequence and replays from the token the run prints. Needs a `tear` binary: `TEAR_BIN`,
 * else `target/release/tear` or `target/debug/tear` at the repository root; skipped without one.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import combobox from "../tests/combobox.tear.tsx";
import editor from "../tests/editor.tear.tsx";
import modal from "../tests/modal.tear.tsx";

const dir = fileURLToPath(new URL("..", import.meta.url));
const root = fileURLToPath(new URL("../../..", import.meta.url));
const ext = process.platform === "win32" ? ".exe" : "";
const tear = [process.env["TEAR_BIN"], `${root}target/release/tear${ext}`, `${root}target/debug/tear${ext}`].find(
  (candidate) => candidate !== undefined && existsSync(candidate),
);

interface Failure {
  origin?: { operator?: string };
  kind: { kind: string; phase?: string; name?: string };
  replayToken: string;
  steps: { tag: string }[];
}

interface Report {
  status: string;
  failure?: Failure | null;
  twice?: { same: boolean };
  /** A replay's steps, at the top of the report. */
  steps?: { tag: string }[];
}

function tearTest(file: string, ...args: string[]): { code: number | null; out: string; report: Report | null } {
  const run = Bun.spawnSync([tear!, "test", file, ...args, "--json"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  const out = run.stdout.toString();
  let report: Report | null = null;
  try {
    report = JSON.parse(out) as Report;
  } catch {
    // No report: the caller shows what was printed.
  }
  return { code: run.exitCode, out: out + run.stderr.toString(), report };
}

/** The one browser host a component test declares, with the fields its declaration sets. */
function hostOf(t: { readonly hosts: Record<string, unknown> }): { kind?: string; build?: string } {
  return t.hosts["ui"] as { kind?: string; build?: string };
}

const CASES = [
  { file: "tests/editor.tear.tsx", id: "rich-editor", bug: "stale-dirty", operator: "assert:dirty-tracks-text", steps: 2, runs: "10", seed: "1" },
  { file: "tests/combobox.tear.tsx", id: "async-search-combobox", bug: "stale-response", operator: "assert:shown-for", steps: 3, runs: "10", seed: "1" },
  { file: "tests/modal.tear.tsx", id: "multi-step-modal", bug: "cancel-race", operator: "assert:items", steps: 7, runs: "20", seed: "4" },
];

describe("the component declarations", () => {
  test("one component per file: a test with a browser host and a mount", () => {
    expect(editor.kind).toBe("tear-test");
    expect(editor.id).toBe("rich-editor");
    expect(editor.bug).toBe("stale-dirty");
    expect(Object.keys(editor.hosts)).toEqual(["ui"]);
    expect(hostOf(editor).kind).toBe("tear-browser-host");
    expect(hostOf(editor).build).toBeUndefined();
    expect(editor.services).toBeUndefined();

    expect(combobox.id).toBe("async-search-combobox");
    expect(combobox.bug).toBe("stale-response");
    expect(Object.keys(combobox.hosts)).toEqual(["ui"]);
    expect(hostOf(combobox).build).toBe("vite");
    expect(combobox.services).toEqual(["search"]);

    expect(modal.id).toBe("multi-step-modal");
    expect(modal.bug).toBe("cancel-race");
    expect(Object.keys(modal.hosts)).toEqual(["ui"]);
    expect(hostOf(modal).build).toBe("vite");
    expect(modal.services).toEqual(["api"]);
  });
});

describe.skipIf(tear === undefined)("the component tests under the real tear test", () => {
  for (const c of CASES) {
    test(
      `${c.id}: the fixed component passes twice the same, and ${c.bug} is found, shrunk and replayed`,
      () => {
        const fixed = tearTest(c.file, "--runs", "10", "--twice");
        expect(fixed.report?.status).toBe("pass");
        expect(fixed.report?.twice?.same).toBe(true);
        expect(fixed.code).toBe(0);

        const found = tearTest(c.file, "--plant-bug", "--runs", c.runs, "--seed", c.seed);
        expect(found.report?.status).toBe("fail");
        expect(found.code).toBe(1);
        const failure = found.report?.failure;
        expect(failure?.origin?.operator).toBe(c.operator);
        expect(failure?.kind.kind).toBe("assert");
        expect(failure?.kind.phase).toBe("check");
        expect(failure?.steps).toHaveLength(c.steps);
        const token = failure!.replayToken;

        for (let i = 0; i < 2; i++) {
          const replay = tearTest(c.file, c.id, "--plant-bug", "--replay", token);
          expect(replay.code).toBe(1);
          expect(replay.report?.status).toBe("fail");
          expect(replay.report?.failure?.origin?.operator).toBe(c.operator);
          expect(replay.report?.steps?.map((s) => s.tag)).toEqual(failure!.steps.map((s) => s.tag));
        }
      },
      300_000,
    );
  }
});
