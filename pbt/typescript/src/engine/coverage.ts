/** Coverage requirements (§8.4). The core decides them; this checks what `cover` is given. */

export type CoverageStatus = "met" | "insufficient" | "undecided";

/** A declared requirement and how the run met it (§8.4, §12.4). */
export interface CoverageResult {
  readonly label: string;
  /** Required share of valid runs, in percent. `0` means "at least once". */
  readonly minPercent: number;
  /** Valid runs in which the label appeared. */
  readonly runs: number;
  /** `runs` as a percentage of all valid runs. */
  readonly percent: number;
  readonly status: CoverageStatus;
}

export function validateCoverage(cover: Readonly<Record<string, number>>): [string, number][] {
  const out: [string, number][] = [];
  for (const [label, pct] of Object.entries(cover)) {
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw new RangeError("cover(" + JSON.stringify(label) + ") needs a percentage in [0, 100], got " + String(pct));
    }
    out.push([label, pct]);
  }
  return out;
}
