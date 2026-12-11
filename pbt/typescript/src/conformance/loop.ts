import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeToken } from "../core/token.ts";
import { UsageError } from "../engine/context.ts";
import { sanitizeTestId } from "../engine/failure-db.ts";
import { HealthCheckError, PropertyFailureError } from "../engine/report.ts";
import { type PropertyReport } from "../engine/run-report.ts";
import { resetReplayClaims } from "../engine/replay-scope.ts";
import { ChoiceSource } from "../engine/source.ts";
import { property } from "../property.ts";
import { buildDslGen, encodeDslJsonValue, evalTopLevelDslGen } from "./dsl.ts";
import { evalFailurePredicate } from "./predicates.ts";

interface SavedEntry {
  testId: string;
  origin: { property: string; operator: string; verdict: string };
  token: string;
  flaky: boolean;
}

/** Runs a `loop` case (run loop and failure file, D30) through the real `check()`. */
export function runLoopCase(c: Record<string, unknown>): Record<string, unknown> {
  // Each conformance case is its own run (a separate host process in real use), so the
  // one-property-per-process replay claim starts clean for it.
  resetReplayClaims();
  const dir = mkdtempSync(join(tmpdir(), "tear-pbt-loop-"));
  try {
    const testId = String(c.testId);
    const file = join(dir, sanitizeTestId(testId));
    const replay = typeof c.replay === "string" ? c.replay : null;
    const profile = typeof c.profile === "string" ? c.profile : null;
    const saved = (c.saved as SavedEntry[]).map((e) => ({
      testId: e.testId !== undefined ? e.testId : testId,
      origin: e.origin,
      token: e.token,
      flaky: e.flaky,
    }));
    if (saved.length > 0) {
      const lines = saved.map((e) =>
        JSON.stringify({ v: 1, testId: e.testId, origin: e.origin, token: e.token, flaky: e.flaky, recordedAt: "" }),
      );
      writeFileSync(file, lines.join("\n") + "\n");
    }
    const readSaved = (): SavedEntry[] => {
      try {
        return readFileSync(file, "utf8")
          .split("\n")
          .filter((l) => l.trim() !== "")
          .map((l) => {
            const e = JSON.parse(l) as SavedEntry;
            return { testId: e.testId, origin: e.origin, token: e.token, flaky: e.flaky };
          });
      } catch {
        // No file: nothing saved.
        return [];
      }
    };

    const genSpec = c.generator as Record<string, unknown>;
    const assume = c.assumePredicate as Record<string, unknown> | null;
    const failure = c.failurePredicate as Record<string, unknown> | null;
    const env: Record<string, string> = {};
    if (replay !== null) env.PBT_REPLAY = replay;
    if (profile !== null) env.PBT_PROFILE = profile;

    let verdict = "passed";
    let report: PropertyReport | undefined;
    let token: string | null = null;
    // The seed the §12.2 report prints (its master seed), which §12.4 requires to equal the
    // property report's seed: a Phase 2 failure keeps the campaign seed here even though its
    // token carries the stored trial seed.
    let reportedSeed: bigint | null = null;
    try {
      report = property(buildDslGen(genSpec), (val, cx) => {
        if (assume && evalFailurePredicate(val, assume) !== null) cx.assume(false);
        const origin = failure ? evalFailurePredicate(val, failure) : null;
        if (origin) cx.fail("planted failure", origin);
      }).check({
        testId,
        seed: BigInt(String(c.seed)),
        maxRuns: Number(c.maxRuns),
        targetSteps: 0,
        maxShrinkTrials: Number(c.maxShrinkTrials),
        failureDir: dir,
        env,
      });
    } catch (err) {
      if (err instanceof PropertyFailureError) {
        verdict = err.details.verdictLabel;
        token = err.token;
        report = err.propertyReport;
        reportedSeed = err.details.seed;
      } else if (err instanceof HealthCheckError) {
        verdict = err.code;
        report = err.propertyReport;
        reportedSeed = err.details.seed;
      } else if (err instanceof UsageError && err.message.startsWith("replay tape aborted")) {
        verdict = "ReplayRejected";
      } else if (
        err instanceof UsageError &&
        (err.message.startsWith("this token") || err.message.includes("this token doesn't match"))
      ) {
        verdict = "ReplayMismatch";
      } else if (err instanceof RangeError && err.message.includes("requires PBT_REPLAY")) {
        // §5.2, raised by the library's own profile resolution.
        verdict = "MissingReplayToken";
      } else if (err instanceof RangeError && err.message.includes("Unknown PBT profile")) {
        verdict = "InvalidProfile";
      } else {
        throw err;
      }
    }
    // The §12.2 campaign seed (equal to the §12.4 report's seed); a usage error before the run
    // reports "0", and a rejected replay reports the token's own seed.
    let seed = reportedSeed ?? report?.seed ?? 0n;
    if (report === undefined && replay !== null) {
      seed = decodeToken(replay).seed;
    }
    const minimalValue =
      token === null
        ? null
        : encodeDslJsonValue(evalTopLevelDslGen(ChoiceSource.forReplay(decodeToken(token).tape), genSpec), String(genSpec.kind));
    return {
      verdict,
      seed: seed.toString(),
      runs: report?.runs ?? 0,
      rejected: report?.rejected ?? 0,
      statistics: report?.statistics ?? [],
      token,
      minimalValue,
      saved: readSaved(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
