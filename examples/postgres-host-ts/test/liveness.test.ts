import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const STUCK = "test/fixtures/stuck.tear.ts";
const TIMEOUT = "test/fixtures/lock-timeout.tear.ts";
const SLEEP = "test/fixtures/sleep.tear.ts";
const DEADLOCK = "test/fixtures/deadlock.tear.ts";
const POSTGRES = process.env["TEAR_POSTGRES"];

interface Failure {
  kind: { kind: string; phase?: string; message?: string };
  origin?: { operator: string };
  replayToken: string;
  steps: unknown[];
}
interface Report {
  status: string;
  passed?: number;
  failure?: Failure | null;
  reproducedFailure?: boolean;
  identical?: boolean | null;
}

function usable(bin: string): boolean {
  try {
    const result = Bun.spawnSync([bin, "test", "--help"], { stdout: "pipe", stderr: "pipe" });
    return result.exitCode === 0 && result.stdout.toString().includes("*.tear.ts");
  } catch {
    return false;
  }
}

function findTear(): string | null {
  const env = process.env["TEAR_BIN"];
  if (env !== undefined && env !== "") {
    if (!existsSync(env)) throw new Error("TEAR_BIN is " + env + ", which doesn't exist");
    return usable(env) ? env : null;
  }
  const candidates = ["target/release", "target/debug"]
    .map((dir) => join(ROOT, "..", "..", dir, "tear"))
    .filter((path) => existsSync(path));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(usable) ?? null;
}

const TEAR = findTear();

function tear(file: string, args: string[]): { code: number; report: Report; elapsedMs: number } {
  const started = Date.now();
  const result = Bun.spawnSync([TEAR!, "test", file, ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const elapsedMs = Date.now() - started;
  const output = result.stdout.toString();
  try {
    return { code: result.exitCode ?? -1, report: JSON.parse(output) as Report, elapsedMs };
  } catch {
    throw new Error("tear test " + file + " " + args.join(" ") + " printed no report:\n" + output + "\n" + result.stderr.toString());
  }
}

describe.skipIf(TEAR === null || POSTGRES === undefined)(`PostgreSQL statement liveness${POSTGRES === undefined ? " (skipped: TEAR_POSTGRES is not set)" : ""}`, () => {
  test("a locked step fails as no-quiet and replays", () => {
    const found = tear(STUCK, ["--runs", "1"]);
    expect(found.code).toBe(1);
    expect(found.report.status).toBe("fail");
    const failure = found.report.failure!;
    expect(failure.kind.kind).toBe("noQuiet");
    expect(failure.origin?.operator).toBe("no-quiet");
    expect(failure.kind.message).toContain("waits on a lock held by");
    expect(failure.steps).toHaveLength(1);
    expect(found.elapsedMs).toBeLessThan(4_500);
    const replayed = tear(STUCK, ["--replay", failure.replayToken, "--twice"]);
    expect(replayed.code).toBe(1);
    expect(replayed.report.reproducedFailure).toBe(true);
    expect(replayed.report.identical).toBe(true);
  }, 120_000);

  test("the report includes the COPY refusal even when the app catches it", () => {
    const result = tear("test/fixtures/refusal.tear.ts", ["--runs", "1", "--no-shrink"]);
    expect(result.code).toBe(1);
    expect(result.report.status).toBe("fail");
    expect(result.report.failure?.kind.kind).toBe("noQuiet");
    expect(result.report.failure?.kind.message).toContain("tear: COPY is not supported; use ordinary queries instead");
  }, 120_000);

  test("the chosen lock timeout is handled by the app", () => {
    const result = tear(TIMEOUT, ["--runs", "1"]);
    expect(result.code).toBe(0);
    expect(result.report.status).toBe("pass");
    expect(result.report.passed).toBe(1);
  }, 120_000);

  test("pg_sleep finishes without a lock timeout", () => {
    const result = tear(SLEEP, ["--runs", "1", "--no-shrink"]);
    expect(result.code).toBe(0);
    expect(result.report.status).toBe("pass");
    expect(result.report.passed).toBe(1);
    expect(result.elapsedMs).toBeLessThan(9_000);
  }, 120_000);

  test("the app handles a server deadlock as 40P01", () => {
    const result = tear(DEADLOCK, ["--runs", "1"]);
    expect(result.code).toBe(0);
    expect(result.report.status).toBe("pass");
    expect(result.report.passed).toBe(1);
  }, 120_000);
});
