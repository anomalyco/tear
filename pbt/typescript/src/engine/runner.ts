import { SpanKind } from "./atom.ts";
import {
  AMBIENT_CONTEXT,
  type PropContext,
  TrialContextImpl,
  UsageError,
  causeOptions,
  errorMessageOf,
  extractFailureOrigin,
  isInstance,
} from "./context.ts";
import { copyShared } from "./copy.ts";
import { type CoverageResult, validateCoverage } from "./coverage.ts";
import { FailureFile, resolveFailureDir } from "./failure-db.ts";
import { type FailureRunContext, ScopedFailureFile } from "./failure-scope.ts";
import {
  type PropertyOptions,
  type ResolvedRunConfig,
  definedPropertyOptions,
  resolveRunConfig,
} from "./profile.ts";
import {
  type HealthCheckCode,
  HealthCheckError,
  PropertyFailureError,
  formatEnvCommand,
} from "./report.ts";
import { type PropertyReport, failureSummary } from "./run-report.ts";
import { ChoiceSource, FilterRejectedError, OverrunAbortError, sameChoices } from "./source.ts";
import { claimReplayToken } from "./replay-scope.ts";
import { ChoiceRng } from "../core/prng.ts";
import { TokenDecodeError } from "../core/token.ts";
import { type CoreFailure, type CoreResult, CoreRun, type Need, type TrialCase, type TrialOutcome } from "../core/run.ts";
import { type Gen } from "../gen/gen-core.ts";

export interface PinnedExample<Args extends unknown[]> {
  readonly args: Args;
  readonly xfail: boolean;
}

export interface PlainPropertySpec<Args extends unknown[]> {
  readonly gens: readonly Gen<unknown>[];
  readonly fn: (...all: [...Args, PropContext]) => unknown;
  readonly examples: readonly PinnedExample<Args>[];
  readonly baseOptions: PropertyOptions;
  readonly failureOwner?: object;
  readonly failureContext?: FailureRunContext;
}

type CallResult =
  | { readonly status: "pass" }
  | { readonly status: "rejected" }
  | { readonly status: "failed"; readonly error: unknown };

export function drawAllArgs<Args extends unknown[]>(gens: readonly Gen<unknown>[], src: ChoiceSource): Args {
  const args: unknown[] = [];
  for (const g of gens) {
    const sp = src.beginSpan(SpanKind.Arg);
    try {
      args.push(g.draw(src));
    } finally {
      src.endSpan(sp);
    }
  }
  return args as Args;
}

function callProperty<Args extends unknown[]>(
  fn: (...all: [...Args, PropContext]) => unknown,
  args: Args,
  cx: TrialContextImpl,
): CallResult | Promise<CallResult> {
  return AMBIENT_CONTEXT.run(cx, () => {
    try {
      const ret = fn(...args, cx);
      if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
        // Normalize foreign promises and thenables before the driver tests instanceof Promise.
        return Promise.resolve(ret).then(
          (): CallResult => ({ status: "pass" }),
          (error: unknown): CallResult =>
            isInstance(error, FilterRejectedError) ? { status: "rejected" } : { status: "failed", error },
        );
      }
      return { status: "pass" };
    } catch (error) {
      return isInstance(error, FilterRejectedError) ? { status: "rejected" } : { status: "failed", error };
    }
  });
}

/** A pinned example's arguments for one trial, with the references between them kept. */
function copyArgs<Args extends unknown[]>(args: Args): Args {
  const seen = new Map<object, unknown>();
  return args.map((a) => copyShared(a, seen)) as Args;
}

const NO_WORDS = new BigUint64Array(0);

/**
 * Drives one property run in the core: draws and runs each trial it asks for, keeps the failing
 * trials' arguments and errors, reads and writes the failure file, and turns the result into the
 * report or the error `check()` throws.
 */
class PropertyDriver<Args extends unknown[]> {
  private readonly run: CoreRun;
  private readonly file: ScopedFailureFile;
  /** Failing trials' arguments, choices (none for an example) and errors; the core refers to them by index. */
  private readonly kept: { readonly args: Args; readonly src: ChoiceSource | null; readonly error: unknown }[] = [];
  /** This run's copies of the constants it draws. */
  private readonly snapshots = new WeakMap<object, unknown>();
  private usageError: unknown = undefined;
  /** Failing trials that drew their arguments: the failure found, its confirmation, then shrink candidates. */
  private drawnFailures = 0;
  private readonly t0 = performance.now();
  private readonly spec: PlainPropertySpec<Args>;
  private readonly cfg: ResolvedRunConfig;

  constructor(spec: PlainPropertySpec<Args>, cfg: ResolvedRunConfig, coverage: [string, number][]) {
    this.spec = spec;
    this.cfg = cfg;
    this.file = new ScopedFailureFile(
      new FailureFile(cfg.testId, resolveFailureDir(cfg.failureDir, cfg.envFailureDir)),
      cfg.testId,
      cfg.testFile,
      spec.failureContext,
      spec.failureOwner ?? spec,
    );
    this.run = new CoreRun({
      testId: cfg.testId,
      testFile: cfg.testFile,
      profile: {
        name: cfg.profileName,
        maxRuns: cfg.maxRuns,
        targetSteps: cfg.targetSteps,
        maxShrinkTrials: cfg.maxShrinkTrials,
        maxShrinkStalls: cfg.maxShrinkStalls,
        slowCaseMs: cfg.slowCaseMs,
        totalGenerationTimeoutMs: cfg.totalGenerationTimeoutMs,
      },
      seed: cfg.seed,
      replay: cfg.replayToken,
      examples: spec.examples.map((ex) => ex.xfail),
      coverage,
      suppressed: cfg.suppressedChecks,
      showStats: cfg.showStats,
    });
  }

  /** Runs synchronously until a property returns a Promise, then continues asynchronously. */
  start(): PropertyReport | Promise<PropertyReport> {
    let async = false;
    try {
      for (;;) {
        const need = this.run.next();
        if (need.tag === "done") return this.finish(need.result);
        const pending = this.answer(need);
        if (pending !== undefined) {
          async = true;
          return pending.then(
            () => this.continueAsync(),
            (err: unknown) => {
              this.run.free();
              throw err;
            },
          );
        }
      }
    } finally {
      if (!async) this.run.free();
    }
  }

  private async continueAsync(): Promise<PropertyReport> {
    try {
      for (;;) {
        const need = this.run.next();
        if (need.tag === "done") return this.finish(need.result);
        await this.answer(need);
      }
    } finally {
      this.run.free();
    }
  }

  private answer(need: Exclude<Need, { tag: "done" }>): void | Promise<void> {
    switch (need.tag) {
      case "trial":
        return this.trial(need.trial);
      case "loadFailures":
        return this.run.reportFailures(this.file.load());
      case "saveFailures":
        return this.run.reportSaved(this.file.save(need.entries));
      case "timestamp":
        return this.run.reportTimestamp(new Date().toISOString());
      case "warn":
        console.warn(need.text);
        return this.run.reportDone();
      case "print":
        console.log(need.text.trimEnd());
        return this.run.reportDone();
    }
  }

  private trial(c: TrialCase): void | Promise<void> {
    const startedMs = performance.now() - this.t0;
    let src: ChoiceSource | null = null;
    let args: Args;
    if (c.kind === "example") {
      args = this.spec.examples[c.index]!.args;
    } else {
      src =
        c.kind === "explore"
          ? ChoiceSource.forExploration(new ChoiceRng(c.seed, c.words, c.next), true)
          : ChoiceSource.forReplay(c.atoms, c.fallback === null ? null : new ChoiceRng(c.fallback));
      src.snapshots = this.snapshots;
      try {
        args = drawAllArgs<Args>(this.spec.gens, src);
      } catch (err) {
        if (isInstance(err, FilterRejectedError)) return this.report(src, null, { kind: "filtered" }, startedMs);
        if (isInstance(err, OverrunAbortError)) return this.report(src, null, { kind: "tooLarge" }, startedMs);
        // A confirmed failure is being shrunk: a candidate that can't be drawn isn't a simpler failure.
        if (this.drawnFailures > 1) return this.report(src, null, { kind: "filtered" }, startedMs);
        // Exploration and targeting draw from the seed; a saved or explicit replay doesn't.
        if (c.kind === "explore" || c.fallback !== null) {
          throw new Error(
            `Generator threw: ${errorMessageOf(err)}\n  Replay seed:      ${formatEnvCommand("PBT_SEED", this.cfg.seed.toString(), this.cfg.testCommand)}`,
            causeOptions(err),
          );
        }
        throw err;
      }
    }
    const cx = new TrialContextImpl();
    const res = callProperty(this.spec.fn, src === null ? copyArgs(args) : args, cx);
    if (res instanceof Promise) return res.then((r) => this.called(r, args, src, cx, startedMs));
    this.called(res, args, src, cx, startedMs);
  }

  private called(res: CallResult, args: Args, src: ChoiceSource | null, cx: TrialContextImpl, startedMs: number): void {
    let outcome: TrialOutcome;
    if (res.status === "pass") {
      outcome = { kind: "passed" };
    } else if (res.status === "rejected") {
      outcome = { kind: "rejected" };
    } else if (isInstance(res.error, UsageError)) {
      this.usageError = res.error;
      outcome = { kind: "usage", message: errorMessageOf(res.error) };
    } else {
      if (src !== null) this.drawnFailures += 1;
      const value = this.kept.push({ args, src, error: res.error }) - 1;
      outcome = {
        kind: "failed",
        origin: extractFailureOrigin(res.error, this.cfg.propertyId),
        message: errorMessageOf(res.error),
        value,
      };
    }
    this.report(src, cx, outcome, startedMs);
  }

  private report(src: ChoiceSource | null, cx: TrialContextImpl | null, outcome: TrialOutcome, startedMs: number): void {
    // The core reads a passing exploration trial's tape only for its target scores, so a trial
    // without scores reports no tape. Its labels still count toward statistics and coverage.
    const sendTape = src !== null && !(src.isExploring && outcome.kind === "passed" && (cx?.targets.length ?? 0) === 0);
    this.run.reportTrial({
      outcome,
      words: sendTape ? src.words() : NO_WORDS,
      atoms: sendTape ? src.atomCount : 0,
      spans: sendTape ? src.spanList() : [],
      labels: src?.labels ?? [],
      events: cx?.events ?? [],
      targets: cx?.targets ?? [],
      startedMs,
      endedMs: performance.now() - this.t0,
    });
  }

  private finish(result: CoreResult): PropertyReport {
    this.file.finish(result.failure === null);
    const coverage = result.coverage as CoverageResult[];
    const report: PropertyReport = {
      status: "passed",
      seed: result.seed,
      runs: result.runs,
      rejected: result.rejected,
      statistics: result.statistics,
      targets: result.targets,
      coverage,
      neverHit: coverage.filter((c) => c.runs === 0).map((c) => c.label),
      failure: null,
    };
    if (result.failure === null) return report;
    const err = this.failureError(result.failure);
    if (err instanceof PropertyFailureError || err instanceof HealthCheckError) {
      err.propertyReport = { ...report, status: "failed", failure: failureSummary(err) };
    }
    throw err;
  }

  /**
   * The arguments a failing trial's body was given, drawn again from its choices as `regenerate`
   * does: the body may have changed the ones it ran with. Generators that don't repeat their
   * choices can't rebuild the value, so those keep the arguments they have.
   */
  private givenArgs({ args, src }: { readonly args: Args; readonly src: ChoiceSource | null }): Args {
    if (src === null) return args;
    try {
      const again = ChoiceSource.forReplay(src.words());
      again.snapshots = this.snapshots;
      const given = drawAllArgs<Args>(this.spec.gens, again);
      return sameChoices(src.words(), again.words()) ? given : args;
    } catch {
      return args;
    }
  }

  private failureError(f: CoreFailure): unknown {
    if (f.kind === "usage") {
      if (f.label === "InvalidReplayToken") return new TokenDecodeError(f.message);
      return this.usageError ?? new UsageError(f.message);
    }
    const cfg = this.cfg;
    const kept = f.value === null ? undefined : this.kept[f.value];
    const example = f.example === null ? undefined : this.spec.examples[f.example];
    const details = {
      testName: cfg.testName,
      propertyId: f.origin?.property ?? cfg.propertyId,
      propertyTitle: cfg.propertyTitle,
      verdictLabel: f.label,
      seed: f.seed,
      minimalArgs: kept === undefined ? example?.args : this.givenArgs(kept),
      savedPath: f.savedTo,
      token: f.token,
      testCommand: cfg.testCommand,
      maxValueChars: cfg.maxValueChars,
      statisticsTable: f.statsTable?.trimEnd() ?? null,
    };
    if (f.kind === "health") {
      const message =
        f.label === "UnexpectedPass" && f.example !== null
          ? "Explicit xfailExample #" + String(f.example + 1) + " passed unexpectedly"
          : f.message;
      return new HealthCheckError(f.label as HealthCheckCode, { ...details, failureCauseMessage: message }, kept?.error);
    }
    const shrunk = f.example === null && cfg.replayToken === null;
    return new PropertyFailureError(
      f.origin!,
      {
        ...details,
        ...(shrunk
          ? {
              initialAtoms: f.initialAtoms,
              minimalAtoms: f.minimalAtoms,
              shrinkTrials: f.shrinkTrials,
              shrinkElapsedSec: f.shrinkElapsedMs / 1000,
            }
          : {}),
        failureCauseMessage:
          f.example !== null ? "Explicit example #" + String(f.example + 1) + " failed: " + f.message : f.message,
        secondaryFailures: f.secondary.map((s) => ({
          origin: s.origin,
          minimalArgs: this.givenArgs(this.kept[s.value]!),
          token: s.token,
          errorMessage: s.message,
        })),
      },
      kept?.error,
    );
  }
}

/**
 * Runs the property and returns its report (§12.4), or a Promise of it when the callback is async.
 * Failures throw, with the report attached as `err.propertyReport`.
 */
export function executePlainProperty<Args extends unknown[]>(
  spec: PlainPropertySpec<Args>,
  opts?: PropertyOptions,
): PropertyReport | Promise<PropertyReport> {
  const definedOpts = definedPropertyOptions(opts);
  const cfg = resolveRunConfig({ ...spec.baseOptions, ...definedOpts });
  if (cfg.replayToken !== null && cfg.replayFromEnv) {
    claimReplayToken(cfg.replayToken, cfg.testId, cfg.testFile);
  }
  const coverage = validateCoverage({ ...spec.baseOptions.cover, ...definedOpts.cover });
  return new PropertyDriver(spec, cfg, coverage).start();
}

export async function executePlainPropertyAsync<Args extends unknown[]>(
  spec: PlainPropertySpec<Args>,
  opts?: PropertyOptions,
): Promise<PropertyReport> {
  return await executePlainProperty(spec, opts);
}
