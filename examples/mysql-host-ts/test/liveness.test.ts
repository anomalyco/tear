/**
 * The liveness half of the example, end to end through \`tear test\` when TEAR_MYSQLD is set:
 * a step stuck on a row lock fails as \`no-quiet\` naming the blocked statement, well before the
 * host call timeout, and its token replays the stuck step identically twice; an act awaiting a
 * statement that never answers fails the same way at the I/O deadline; with the default
 * \`onStuck: "timeout"\` the waiting statement instead gets tear's lock-wait timeout.
 *
 * The two fixtures live under \`fixtures/\` because the first fails by design and \`tear test\`
 * discovery skips that directory.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const STUCK = "test/fixtures/stuck.tear.ts";
const TIMEOUT = "test/fixtures/lock-timeout.tear.ts";
const SLEEP = "test/fixtures/sleep.tear.ts";
const MYSQLD = process.env["TEAR_MYSQLD"];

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

/** Whether \`bin\` is a tear that runs single-host tests. */
function usable(bin: string): boolean {
  try {
    const r = Bun.spawnSync([bin, "test", "--help"], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 && r.stdout.toString().includes("*.tear.ts");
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
    .filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(usable) ?? null;
}

const TEAR = findTear();

function tear(file: string, args: string[]): { code: number; report: Report; elapsedMs: number } {
  const started = Date.now();
  const r = Bun.spawnSync([TEAR!, "test", file, ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const elapsedMs = Date.now() - started;
  const text = r.stdout.toString();
  try {
    return { code: r.exitCode ?? -1, report: JSON.parse(text) as Report, elapsedMs };
  } catch {
    throw new Error("tear test " + file + " " + args.join(" ") + " printed no report:\n" + text + "\n" + r.stderr.toString());
  }
}

describe.skipIf(TEAR === null || MYSQLD === undefined)("stuck statements through the real tear test", () => {
  test("a locked step fails as no-quiet naming the blocked statement, and replays", () => {
    // onStuck: "fail" is settled from the lock probe, not a timer: a regression that waits for the
    // 5 s io deadline (or the 10 s host call timeout) blows this wall-clock bound.
    const found = tear(STUCK, ["--runs", "1"]);
    expect(found.code).toBe(1);
    expect(found.report.status).toBe("fail");
    const failure = found.report.failure!;
    expect(failure.kind.kind).toBe("noQuiet");
    expect(failure.origin?.operator).toBe("no-quiet");
    expect(failure.kind.message).toContain("c2: SELECT accounts FOR UPDATE waits on a lock held by c1");
    expect(failure.steps).toHaveLength(1);
    expect(found.elapsedMs).toBeLessThan(4_500);

    const replayed = tear(STUCK, ["--replay", failure.replayToken]);
    expect(replayed.code).toBe(1);
    expect(replayed.report.reproducedFailure).toBe(true);
    expect(replayed.report.failure?.kind.kind).toBe("noQuiet");
    expect(replayed.report.failure?.kind.message).toBe(failure.kind.message);

    // Two replays in one host process must answer the same way. A wait left over from the first
    // replay's trial, or a wait reported in a different reply on a different run, makes the second
    // replay diverge (the same stuck token was not identical before the trial close barrier and the
    // scheduler flush).
    const twice = tear(STUCK, ["--replay", failure.replayToken, "--twice"]);
    expect(twice.code).toBe(1);
    expect(twice.report.identical).toBe(true);
    expect(twice.report.reproducedFailure).toBe(true);
  }, 120_000);

  test("an act awaiting a statement that never answers fails as no-quiet, and replays", () => {
    // SELECT SLEEP(20) is neither answered nor a lock wait. The act is pending the whole time, so
    // a host that only awaits its hook (and settles afterwards) reaches the 10 s call timeout;
    // the watch over the gates names the statement at the 5 s I/O deadline instead.
    const found = tear(SLEEP, ["--runs", "1", "--no-shrink"]);
    expect(found.code).toBe(1);
    expect(found.report.status).toBe("fail");
    const failure = found.report.failure!;
    expect(failure.kind.kind).toBe("noQuiet");
    expect(failure.origin?.operator).toBe("no-quiet");
    expect(failure.kind.message).toContain("c1: SELECT");
    expect(failure.steps).toHaveLength(1);
    // Includes server startup; the planted bug (no watch) waits for the 10 s call timeout.
    expect(found.elapsedMs).toBeLessThan(9_000);

    const replayed = tear(SLEEP, ["--replay", failure.replayToken]);
    expect(replayed.code).toBe(1);
    expect(replayed.report.reproducedFailure).toBe(true);
    expect(replayed.report.failure?.kind.kind).toBe("noQuiet");
    expect(replayed.report.failure?.kind.message).toBe(failure.kind.message);
  }, 120_000);

  test("the default onStuck gives the waiting statement tear's lock-wait timeout", () => {
    const passed = tear(TIMEOUT, ["--runs", "1"]);
    expect(passed.code).toBe(0);
    expect(passed.report.status).toBe("pass");
    expect(passed.report.passed).toBe(1);
  }, 120_000);
});
