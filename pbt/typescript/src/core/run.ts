import { Reader, Writer } from "./codec.ts";
import { core, receive, send } from "./wasm.ts";
import { type FailureOrigin, type FailureVerdict } from "../engine/context.ts";
import { type HealthCheckCode } from "../engine/report.ts";
import { writeSpans } from "../engine/tape.ts";
import { type Span } from "../engine/atom.ts";

/** A saved failure, as `.tear-failures/<test>.jsonl` holds it (§8.1). */
export interface FailureDbEntry {
  readonly v: 1;
  readonly testId: string;
  readonly origin: FailureOrigin;
  readonly token: string;
  readonly flaky: boolean;
  readonly recordedAt: string;
  /** The normalized test file that saved the failure; absent on legacy entries. */
  readonly testFile?: string | null;
  /** The describe path of the property, when the runner exposes one. */
  readonly describePath?: string;
}

export const HEALTH_CHECKS: readonly HealthCheckCode[] = [
  "FilterTooMuch",
  "DataTooLarge",
  "TooSlow",
  "FlakyFailure",
  "UnexpectedPass",
  "InsufficientCoverage",
];

/** What a run is told before it starts (`RunConfig` in the core). */
export interface CoreRunConfig {
  readonly testId: string;
  readonly testFile: string | null;
  readonly profile: {
    readonly name: string;
    readonly maxRuns: number;
    readonly targetSteps: number;
    readonly maxShrinkTrials: number;
    readonly maxShrinkStalls: number;
    readonly slowCaseMs: number | null;
    readonly totalGenerationTimeoutMs: number | null;
  };
  readonly seed: bigint;
  readonly replay: string | null;
  /** Per pinned example: whether it's an expected failure. */
  readonly examples: readonly boolean[];
  readonly coverage: readonly (readonly [string, number])[];
  readonly suppressed: ReadonlySet<HealthCheckCode>;
  readonly showStats: boolean;
}

/** A trial the run asks for. */
export type TrialCase =
  | { readonly kind: "example"; readonly index: number }
  | { readonly kind: "explore"; readonly seed: bigint; readonly words: BigUint64Array; readonly next: bigint }
  | { readonly kind: "replay"; readonly atoms: BigUint64Array; readonly fallback: bigint | null };

export type Need =
  | { readonly tag: "trial"; readonly trial: TrialCase }
  | { readonly tag: "loadFailures" }
  | { readonly tag: "saveFailures"; readonly entries: FailureDbEntry[] }
  | { readonly tag: "timestamp" }
  | { readonly tag: "warn"; readonly text: string }
  | { readonly tag: "print"; readonly text: string }
  | { readonly tag: "done"; readonly result: CoreResult };

/** What a trial ended with. */
export type TrialOutcome =
  | { readonly kind: "passed" }
  | { readonly kind: "rejected" }
  | { readonly kind: "usage"; readonly message: string }
  | { readonly kind: "failed"; readonly origin: FailureOrigin; readonly message: string; readonly value: number }
  | { readonly kind: "filtered" }
  | { readonly kind: "tooLarge" };

export interface TrialReport {
  readonly outcome: TrialOutcome;
  /** The drawn atoms as word triples, and how many atoms. */
  readonly words: BigUint64Array;
  readonly atoms: number;
  readonly spans: readonly Span[];
  readonly labels: readonly string[];
  readonly events: readonly (readonly [string, string])[];
  readonly targets: readonly (readonly [string, number])[];
  readonly startedMs: number;
  readonly endedMs: number;
}

export interface CoreSecondary {
  readonly origin: FailureOrigin;
  readonly message: string;
  readonly value: number;
  readonly token: string;
}

export interface CoreFailure {
  readonly kind: "property" | "health" | "usage";
  readonly example: number | null;
  readonly label: string;
  readonly message: string;
  readonly seed: bigint;
  readonly origin: FailureOrigin | null;
  readonly value: number | null;
  readonly initialAtoms: number;
  readonly minimalAtoms: number;
  readonly shrinkTrials: number;
  readonly shrinkElapsedMs: number;
  readonly token: string | null;
  readonly secondary: readonly CoreSecondary[];
  readonly savedTo: string | null;
  readonly statsTable: string | null;
}

export interface CoreResult {
  readonly seed: bigint;
  readonly runs: number;
  readonly rejected: number;
  readonly statistics: { category: string; tag: string; runs: number; hits: number }[];
  readonly targets: { label: string; score: number }[];
  readonly coverage: { label: string; minPercent: number; runs: number; percent: number; status: string }[];
  readonly failure: CoreFailure | null;
}

const NEED_TAGS = ["done", "trial", "loadFailures", "saveFailures", "timestamp", "warn", "print"] as const;
const OUTCOME_CODES: Record<TrialOutcome["kind"], number> = {
  passed: 0,
  rejected: 1,
  usage: 2,
  failed: 3,
  filtered: 4,
  tooLarge: 5,
};

function readOrigin(r: Reader): FailureOrigin {
  return { property: r.str(), operator: r.str(), verdict: r.str() as FailureVerdict };
}

function writeOrigin(w: Writer, o: FailureOrigin): void {
  w.str(o.property).str(o.operator).str(o.verdict);
}

function readEntries(r: Reader): FailureDbEntry[] {
  const n = r.u32();
  const out: FailureDbEntry[] = [];
  for (let i = 0; i < n; i++) {
    out.push({ v: 1, testId: r.str(), origin: readOrigin(r), token: r.str(), flaky: r.bool(), recordedAt: r.str() });
  }
  return out;
}

function readResult(r: Reader): CoreResult {
  const seed = r.u64();
  const runs = r.u32();
  const rejected = r.u32();
  const statistics = [];
  for (let n = r.u32(); n > 0; n--) statistics.push({ category: r.str(), tag: r.str(), runs: r.u32(), hits: r.u32() });
  const targets = [];
  for (let n = r.u32(); n > 0; n--) targets.push({ label: r.str(), score: r.f64() });
  const coverage = [];
  for (let n = r.u32(); n > 0; n--) {
    coverage.push({ label: r.str(), minPercent: r.f64(), runs: r.u32(), percent: r.f64(), status: r.str() });
  }
  let failure: CoreFailure | null = null;
  if (r.bool()) {
    const kind = (["property", "health", "usage"] as const)[r.u8()]!;
    const example = r.optU32();
    const label = r.str();
    const message = r.str();
    const fseed = r.u64();
    const origin = r.bool() ? readOrigin(r) : null;
    const value = r.optU32();
    const initialAtoms = r.u32();
    const minimalAtoms = r.u32();
    const shrinkTrials = r.u32();
    const shrinkElapsedMs = Number(r.u64());
    const token = r.optStr();
    const secondary: CoreSecondary[] = [];
    for (let n = r.u32(); n > 0; n--) {
      secondary.push({ origin: readOrigin(r), message: r.str(), value: r.u32(), token: r.str() });
    }
    failure = {
      kind,
      example,
      label,
      message,
      seed: fseed,
      origin,
      value,
      initialAtoms,
      minimalAtoms,
      shrinkTrials,
      shrinkElapsedMs,
      token,
      secondary,
      savedTo: r.optStr(),
      statsTable: r.optStr(),
    };
  }
  return { seed, runs, rejected, statistics, targets, coverage, failure };
}

const writer = new Writer();

/** A property run in the core (`PropertyRun`), driven one need at a time. */
export class CoreRun {
  private handle: number;

  constructor(cfg: CoreRunConfig) {
    const w = writer.reset();
    const p = cfg.profile;
    w.str(cfg.testId).optStr(cfg.testFile).str(p.name).u32(p.maxRuns).u32(p.targetSteps).u32(p.maxShrinkTrials).u32(p.maxShrinkStalls);
    w.optU64(p.slowCaseMs === null ? null : BigInt(Math.max(0, Math.floor(p.slowCaseMs))));
    w.optU64(p.totalGenerationTimeoutMs === null ? null : BigInt(Math.max(0, Math.floor(p.totalGenerationTimeoutMs))));
    w.u64(cfg.seed).optStr(cfg.replay);
    w.u32(cfg.examples.length);
    for (const xfail of cfg.examples) w.bool(xfail);
    w.u32(cfg.coverage.length);
    for (const [label, pct] of cfg.coverage) w.str(label).f64(pct);
    w.u32(cfg.suppressed.size);
    for (const code of cfg.suppressed) w.u8(HEALTH_CHECKS.indexOf(code));
    w.bool(cfg.showStats);
    send(w.bytes());
    this.handle = core.run_new(w.length);
  }

  /** Runs until the run needs something; frees the run when it's done. */
  next(): Need {
    const tag = NEED_TAGS[core.run_next(this.handle)]!;
    // A trial need's message is read here, before any other call into the module, so it is not
    // copied. Its words are still copied: the trial keeps them.
    const { words, msg } = receive(tag === "trial");
    switch (tag) {
      case "done":
        this.free();
        return { tag, result: readResult(msg) };
      case "trial": {
        const kind = msg.u8();
        if (kind === 0) return { tag, trial: { kind: "example", index: msg.u32() } };
        if (kind === 1) return { tag, trial: { kind: "explore", seed: msg.u64(), next: msg.u64(), words } };
        const hasFallback = msg.bool();
        const state = msg.u64();
        return { tag, trial: { kind: "replay", atoms: words, fallback: hasFallback ? state : null } };
      }
      case "saveFailures":
        return { tag, entries: readEntries(msg) };
      case "warn":
      case "print":
        return { tag, text: msg.str() };
      default:
        return { tag };
    }
  }

  reportTrial(t: TrialReport): void {
    const w = writer.reset();
    const o = t.outcome;
    w.u8(OUTCOME_CODES[o.kind]);
    if (o.kind === "usage") w.str(o.message);
    if (o.kind === "failed") {
      writeOrigin(w, o.origin);
      w.str(o.message).u32(o.value);
    }
    writeSpans(w, t.spans);
    w.u32(t.labels.length);
    for (const l of t.labels) w.str(l);
    w.u32(t.events.length);
    for (const [c, tag] of t.events) w.str(c).str(tag);
    w.u32(t.targets.length);
    for (const [label, score] of t.targets) w.str(label).f64(score);
    w.u64(BigInt(Math.max(0, Math.floor(t.startedMs)))).u64(BigInt(Math.max(0, Math.floor(t.endedMs))));
    const count = send(w.bytes(), t.words, 3 * t.atoms);
    core.run_report(this.handle, count, w.length);
  }

  reportFailures(entries: readonly FailureDbEntry[] | null): void {
    const w = writer.reset().bool(entries !== null);
    if (entries !== null) {
      w.u32(entries.length);
      for (const e of entries) {
        w.str(e.testId);
        writeOrigin(w, e.origin);
        w.str(e.token).bool(e.flaky).str(e.recordedAt);
      }
    }
    this.report(w);
  }

  reportSaved(path: string | null): void {
    this.report(writer.reset().optStr(path));
  }

  reportTimestamp(iso: string): void {
    this.report(writer.reset().str(iso));
  }

  reportDone(): void {
    this.report(writer.reset());
  }

  /** Ends the run early (a generator threw, or the caller gave up). */
  free(): void {
    if (this.handle !== 0) core.run_free(this.handle);
    this.handle = 0;
  }

  private report(w: Writer): void {
    send(w.bytes());
    core.run_report(this.handle, 0, w.length);
  }
}
