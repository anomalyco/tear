import { ChoiceRng, TAG_RUN_INDEX, deriveSubseed } from "../core/prng.ts";
import { decodeToken, encodeToken } from "../core/token.ts";
import { type FailureOrigin, TrialContextImpl, UsageError } from "../engine/context.ts";
import { PropertyFailureError } from "../engine/report.ts";
import { ChoiceSource, FilterRejectedError, OverrunAbortError } from "../engine/source.ts";
import { property } from "../property.ts";
import { CoreArchive, shrinkWithCore } from "./core.ts";
import {
  buildDslGen,
  encodeDslJsonValue,
  evalTopLevelDslGen,
  parseDslFloat,
  unwrapDslValue,
} from "./dsl.ts";
import { evalCandidate, evalFailurePredicate, sameOrigin } from "./predicates.ts";

export function evalTargetScore(rawVal: unknown, fnSpec: Record<string, unknown>): number {
  const val = unwrapDslValue(rawVal);
  const op = String(fnSpec.op);
  if (op === "intVal") return Number(val);
  if (op === "negAbsDiff") return -Math.abs(Number(val) - Number(fnSpec.target));
  if (op === "tupleElem") {
    const arr = val as unknown[];
    return Number(arr[Number(fnSpec.index)]);
  }
  if (op === "pairWeightedSum") {
    const pair = val as [unknown, unknown];
    return Number(fnSpec.w0) * Number(pair[0]) + Number(fnSpec.w1) * Number(pair[1]);
  }
  if (op === "stringScalarLen") {
    return Array.from(String(val)).length;
  }
  if (op === "constantScore") {
    return parseDslFloat(fnSpec.value);
  }
  throw new Error("Unknown target score op: " + op);
}

/** The trial's scores, as `target` keeps them: the best per label, with -0 as 0. */
function trialScores(val: unknown, targetsSpec: { label: string; fn: Record<string, unknown> }[]): Map<string, number> {
  const cx = new TrialContextImpl();
  for (const t of targetsSpec) cx.target(evalTargetScore(val, t.fn), t.label);
  const scores = new Map<string, number>();
  for (const [label, raw] of cx.targets) {
    const score = raw === 0 ? 0 : raw;
    const prev = scores.get(label);
    if (prev === undefined || score > prev) scores.set(label, score);
  }
  return scores;
}

export function runTargetingCase(c: Record<string, unknown>): Record<string, unknown> {
  const archive = new CoreArchive();
  try {
    return targetingCase(c, archive);
  } finally {
    archive.free();
  }
}

function targetingCase(c: Record<string, unknown>, archive: CoreArchive): Record<string, unknown> {
  const seed = BigInt(String(c.seed));
  const maxRuns = Number(c.maxRuns);
  const targetSteps = Number(c.targetSteps);
  const maxShrinkTrials = c.maxShrinkTrials !== undefined ? Number(c.maxShrinkTrials) : 1000;
  const genSpec = c.generator as Record<string, unknown>;
  const genKind = String(genSpec.kind);
  const targetsSpec = c.targets as { label: string; fn: Record<string, unknown> }[];
  const predSpec = (c.failurePredicate as Record<string, unknown> | undefined) ?? null;

  const shrinkAndFormat = (
    failedPhase: "phase3" | "phase4",
    failedStep: number,
    trialSeed: bigint,
    src: ChoiceSource,
    initOrigin: FailureOrigin,
    phase4Steps: Record<string, unknown>[],
  ): Record<string, unknown> => {
    const confirmed = evalCandidate(src.words().slice(), genSpec, predSpec);
    if (!confirmed.origin || !sameOrigin(confirmed.origin, initOrigin)) {
      throw new Error("Confirmation replay diverged in targeting case");
    }
    const shrunk = shrinkWithCore(confirmed.src.output, confirmed.value, initOrigin, maxShrinkTrials, (atoms) =>
      evalCandidate(atoms, genSpec, predSpec),
    );
    return {
      status: "failed",
      failedPhase,
      failedStep,
      phase4Steps,
      minimalValue: encodeDslJsonValue(shrunk.bestValue, genKind),
      minimalTape: shrunk.bestTape.toJSON(),
      minimalToken: encodeToken(trialSeed, shrunk.bestTape),
    };
  };

  const valueByLabel = new Map<string, unknown>();
  let validRuns = 0;
  const maxAttempts = maxRuns * 10;

  for (let attempt = 0; attempt < maxAttempts && validRuns < maxRuns; attempt++) {
    const trialSeed = deriveSubseed(seed, BigInt(attempt), TAG_RUN_INDEX);
    const src = ChoiceSource.forExploration(trialSeed, true);
    let val: unknown;
    try {
      val = evalTopLevelDslGen(src, genSpec);
    } catch (err) {
      if (err instanceof FilterRejectedError || err instanceof OverrunAbortError) continue;
      throw err;
    }
    let scores: Map<string, number>;
    try {
      scores = trialScores(val, targetsSpec);
    } catch (err) {
      if (err instanceof UsageError) return { status: "usageError" };
      throw err;
    }
    if (predSpec) {
      const orig = evalFailurePredicate(val, predSpec);
      if (orig !== null) return shrinkAndFormat("phase3", attempt, trialSeed, src, orig, []);
    }
    validRuns += 1;
    for (const label of archive.merge(src, trialSeed, scores)) valueByLabel.set(label, val);
  }

  const phase4Steps: Record<string, unknown>[] = [];
  if (!archive.isEmpty && targetSteps > 0) {
    for (let step = 0; step < targetSteps; step++) {
      const mut = archive.propose(seed, step);
      if (!mut) break;
      if (mut.skipped) {
        phase4Steps.push({ step, label: mut.label, status: "skipped" });
        continue;
      }
      const src = ChoiceSource.forReplay(mut.atoms, new ChoiceRng(mut.fallback));
      let val: unknown;
      try {
        val = evalTopLevelDslGen(src, genSpec);
      } catch (err) {
        if (err instanceof FilterRejectedError || err instanceof OverrunAbortError) {
          phase4Steps.push({ step, label: mut.label, status: "rejected" });
          continue;
        }
        throw err;
      }
      let scores: Map<string, number>;
      try {
        scores = trialScores(val, targetsSpec);
      } catch (err) {
        if (err instanceof UsageError) return { status: "usageError" };
        throw err;
      }
      if (predSpec) {
        const orig = evalFailurePredicate(val, predSpec);
        if (orig !== null) return shrinkAndFormat("phase4", step, mut.mutSeed, src, orig, phase4Steps);
      }
      phase4Steps.push({
        step,
        label: mut.label,
        status: "ok",
        value: encodeDslJsonValue(val, genKind),
        scores: Object.fromEntries(scores),
      });
      for (const label of archive.merge(src, mut.mutSeed, scores)) valueByLabel.set(label, val);
    }
  }

  const bestByLabel: Record<string, unknown> = {};
  for (const entry of archive.best()) {
    bestByLabel[entry.label] = {
      score: entry.score,
      value: encodeDslJsonValue(valueByLabel.get(entry.label), genKind),
      tape: entry.tape.toJSON(),
    };
  }
  return { status: "ok", phase4Steps, bestByLabel };
}

export function runCampaignTokenCase(campaign: Record<string, unknown>): Record<string, unknown> {
  const seed = BigInt(String(campaign.seed));
  const maxRuns = Number(campaign.maxRuns);
  const targetSteps = campaign.targetSteps !== undefined ? Number(campaign.targetSteps) : 0;
  const maxShrinkTrials =
    campaign.maxShrinkTrials !== undefined ? Number(campaign.maxShrinkTrials) : 1000;
  const genSpec = campaign.generator as Record<string, unknown>;
  const targetsSpec = (campaign.targets as { label: string; fn: Record<string, unknown> }[] | undefined) ?? [];
  const predSpec = campaign.failurePredicate as Record<string, unknown>;

  const g = buildDslGen(genSpec);
  try {
    property(g, (val, cx) => {
      for (let i = 0; i < targetsSpec.length; i++) {
        const t = targetsSpec[i]!;
        cx.target(evalTargetScore(val, t.fn), t.label);
      }
      const orig = evalFailurePredicate(val, predSpec);
      if (orig !== null) {
        cx.fail("planted campaign failure", orig);
      }
    }).check({
      testId: "campaign-token",
      seed,
      maxRuns,
      targetSteps,
      maxShrinkTrials,
      failureDir: "none",
      env: {},
    });
  } catch (err) {
    if (err instanceof PropertyFailureError && err.token) {
      const dec = decodeToken(err.token);
      return {
        valid: true,
        decoded: dec.toJSON(),
        reencoded: err.token,
      };
    }
    throw err;
  }
  throw new Error("Expected campaign token case to fail");
}
