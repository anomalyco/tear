import { type CoverageResult } from "./coverage.ts";
import { HealthCheckError, PropertyFailureError, formatValue } from "./report.ts";

/** One `collect` / `gen.label` tag's batch totals (§8.3, §12.4). */
export interface StatisticsEntry {
  readonly category: string;
  readonly tag: string;
  /** Valid runs in which the tag appeared. */
  readonly runs: number;
  /** Total occurrences across valid runs. */
  readonly hits: number;
}

/** The best `target(score, label)` score seen for one label (§5.4, §12.4). */
export interface TargetBest {
  readonly label: string;
  readonly score: number;
}

/** What failed, when `status` is `"failed"` (§12.4). */
export interface FailureSummary {
  /** The report's verdict: `AssertionFailed`, `FilterTooMuch`, `InsufficientCoverage`, ... */
  readonly verdict: string;
  readonly message: string;
  /** The minimal counterexample as printed in the report, or `null` when there is none. */
  readonly counterexample: string | null;
  /** The minimal counterexample's arguments as values (TypeScript only), or `null`. */
  readonly args: readonly unknown[] | null;
  /** `tpbt1_` replay token of the minimal counterexample, or `null`. */
  readonly token: string | null;
}

/** What a property run did (§12.4): returned by `check()` / `run()`, and attached to their errors. */
export interface PropertyReport {
  readonly status: "passed" | "failed";
  /** Master seed of the run (the token's seed when replaying). */
  readonly seed: bigint;
  /** Valid Phase 3 runs. */
  readonly runs: number;
  /** Phase 3 attempts rejected by `assume` or filters. */
  readonly rejected: number;
  readonly statistics: readonly StatisticsEntry[];
  readonly targets: readonly TargetBest[];
  /** Each declared `cover` requirement and how it was met, in declaration order (§8.4). */
  readonly coverage: readonly CoverageResult[];
  /** Declared coverage labels that no valid run hit. */
  readonly neverHit: readonly string[];
  readonly failure: FailureSummary | null;
}

/** The report's failure summary for a property failure or health check. */
export function failureSummary(err: PropertyFailureError | HealthCheckError): FailureSummary {
  const d = err.details;
  const args = d.minimalArgs ?? null;
  return {
    verdict: d.verdictLabel,
    message: d.failureCauseMessage ?? "",
    counterexample: args === null ? null : args.map((a) => formatValue(a)).join(", "),
    args,
    token: d.token ?? null,
  };
}
