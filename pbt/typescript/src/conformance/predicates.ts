import { TAG_RUN_INDEX, deriveSubseed } from "../core/prng.ts";
import { encodeToken } from "../core/token.ts";
import { type FailureOrigin, type FailureVerdict } from "../engine/context.ts";
import { ChoiceSource, FilterRejectedError, OverrunAbortError } from "../engine/source.ts";
import { type Candidate, shrinkWithCore } from "./core.ts";
import { encodeDslJsonValue, evalTopLevelDslGen, unwrapDslValue } from "./dsl.ts";

export function sameOrigin(a: FailureOrigin, b: FailureOrigin): boolean {
  return a.property === b.property && a.operator === b.operator && a.verdict === b.verdict;
}

/** Replays `atoms` through the generator and the failure predicate. */
export function evalCandidate(
  atoms: BigUint64Array,
  genSpec: Record<string, unknown>,
  predSpec: Record<string, unknown> | null,
): Candidate<unknown> {
  const src = ChoiceSource.forReplay(atoms);
  try {
    const value = evalTopLevelDslGen(src, genSpec);
    return { origin: predSpec ? evalFailurePredicate(value, predSpec) : null, src, value };
  } catch (err) {
    if (err instanceof FilterRejectedError || err instanceof OverrunAbortError) {
      return { origin: null, src, value: null };
    }
    throw err;
  }
}

export function evalFailurePredicate(
  rawVal: unknown,
  pred: Record<string, unknown>,
): FailureOrigin | null {
  const val = unwrapDslValue(rawVal);
  const op = String(pred.op);
  const origin: FailureOrigin = {
    property: pred.property !== undefined ? String(pred.property) : "default",
    operator: pred.operator !== undefined ? String(pred.operator) : "assertion",
    verdict: (pred.verdict !== undefined ? String(pred.verdict) : "assertionFailed") as FailureVerdict,
  };

  const asBigInt = (x: unknown): bigint =>
    typeof x === "bigint" ? x : BigInt(String(x));

  if (op === "intGe") {
    return asBigInt(val) >= asBigInt(pred.threshold) ? origin : null;
  }
  if (op === "intLe") {
    return asBigInt(val) <= asBigInt(pred.threshold) ? origin : null;
  }
  if (op === "intEq") {
    return asBigInt(val) === asBigInt(pred.value) ? origin : null;
  }
  if (op === "firstGeOrSecondGe") {
    const pair = val as [unknown, unknown];
    return asBigInt(pair[0]) >= asBigInt(pred.minFirst) ||
      asBigInt(pair[1]) >= asBigInt(pred.minSecond)
      ? origin
      : null;
  }
  if (op === "reverseNotEqual") {
    const arr = val as unknown[];
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] !== arr[arr.length - 1 - i]) {
        return origin;
      }
    }
    return null;
  }
  if (op === "arraySumGe") {
    const arr = val as number[];
    const minCount = pred.minCount !== undefined ? Number(pred.minCount) : 1;
    if (arr.length < minCount) return null;
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += Number(arr[i]!);
    return sum >= Number(pred.threshold) ? origin : null;
  }
  if (op === "pairSumGe") {
    const pair = val as [number, number];
    return Number(pair[0]) + Number(pair[1]) >= Number(pred.threshold) ? origin : null;
  }
  if (op === "coupledEqualGe") {
    const pair = val as [number, number];
    return Number(pair[0]) === Number(pair[1]) && Number(pair[0]) >= Number(pred.threshold)
      ? origin
      : null;
  }
  if (op === "hasDuplicate") {
    const arr = val as unknown[];
    return new Set(arr).size !== arr.length ? origin : null;
  }
  if (op === "notSorted") {
    const arr = val as number[];
    for (let i = 0; i + 1 < arr.length; i++) {
      if (arr[i]! > arr[i + 1]!) return origin;
    }
    return null;
  }
  if (op === "nestedTotalLenGe") {
    const arr = val as unknown[][];
    let tot = 0;
    for (let i = 0; i < arr.length; i++) tot += arr[i]!.length;
    return tot >= Number(pred.threshold) ? origin : null;
  }
  if (op === "containsSubstring") {
    return String(val).includes(String(pred.sub)) ? origin : null;
  }
  if (op === "unicodeNonAscii") {
    for (const ch of String(val)) {
      if (ch.codePointAt(0)! >= 128) return origin;
    }
    return null;
  }
  if (op === "unicodeAstral") {
    for (const ch of String(val)) {
      if (ch.codePointAt(0)! >= 0x10000) return origin;
    }
    return null;
  }
  if (op === "floatGe") {
    const f = Number(val);
    if (Number.isNaN(f)) return null;
    return f >= Number(pred.threshold) ? origin : null;
  }
  if (op === "floatIsNan") {
    return Number.isNaN(Number(val)) ? origin : null;
  }
  if (op === "recordConstraint") {
    const rec = val as Record<string, unknown>;
    const ok =
      rec.active === true &&
      Number(rec.count) >= Number(pred.minCount) &&
      Array.from(String(rec.tag)).length >= Number(pred.minTagLen);
    return ok ? origin : null;
  }
  if (op === "flatMapDiffGe") {
    const pair = val as [number, number];
    return Number(pair[0]) >= Number(pred.minLo) &&
      Number(pair[1]) - Number(pair[0]) >= Number(pred.threshold)
      ? origin
      : null;
  }
  if (op === "treeLeavesSumGe") {
    const leafSum = (node: unknown): number => {
      if (typeof node === "number") return node;
      const children = (node as { branch: unknown[] }).branch;
      let s = 0;
      for (let i = 0; i < children.length; i++) s += leafSum(children[i]);
      return s;
    };
    return leafSum(val) >= Number(pred.threshold) ? origin : null;
  }
  if (op === "deepIntSumGe") {
    const deepSum = (node: unknown): bigint => {
      if (typeof node === "number") return Number.isInteger(node) ? BigInt(node) : 0n;
      if (typeof node === "bigint") return node;
      if (Array.isArray(node)) return node.reduce((s: bigint, c) => s + deepSum(c), 0n);
      if (node !== null && typeof node === "object" && !(node instanceof Uint8Array)) {
        return Object.values(node).reduce((s: bigint, c) => s + deepSum(c), 0n);
      }
      return 0n;
    };
    return deepSum(val) >= asBigInt(pred.threshold) ? origin : null;
  }
  if (op === "bytesSumGe") {
    const bytes = val as Uint8Array;
    let sum = 0;
    for (let i = 0; i < bytes.length; i++) sum += bytes[i]!;
    return sum >= Number(pred.threshold) ? origin : null;
  }
  if (op === "multiBug") {
    const branches = pred.branches as Record<string, unknown>[];
    for (let i = 0; i < branches.length; i++) {
      const res = evalFailurePredicate(rawVal, branches[i]!);
      if (res !== null) return res;
    }
    return null;
  }
  throw new Error("Unknown failurePredicate op: " + op);
}

export function runShrinkingCase(c: Record<string, unknown>): Record<string, unknown> {
  const seed = BigInt(String(c.seed));
  const maxRuns = Number(c.maxRuns);
  const maxShrinkTrials = Number(c.maxShrinkTrials);
  const genSpec = c.generator as Record<string, unknown>;
  const predSpec = c.failurePredicate as Record<string, unknown>;

  let found: { src: ChoiceSource; origin: FailureOrigin; runSeed: bigint } | null = null;
  const maxAttempts = maxRuns * 10;
  let validRuns = 0;
  for (let attempt = 0; attempt < maxAttempts && validRuns < maxRuns; attempt++) {
    const runSeed = deriveSubseed(seed, BigInt(attempt), TAG_RUN_INDEX);
    const src = ChoiceSource.forExploration(runSeed, true);
    let val: unknown;
    try {
      val = evalTopLevelDslGen(src, genSpec);
    } catch (err) {
      if (err instanceof FilterRejectedError || err instanceof OverrunAbortError) continue;
      throw err;
    }
    const orig = evalFailurePredicate(val, predSpec);
    if (orig !== null) {
      found = { src, origin: orig, runSeed };
      break;
    }
    validRuns += 1;
  }
  if (found === null) {
    throw new Error("Planted failure not found within maxRuns=" + String(maxRuns));
  }

  // Confirmation replay (§6.5)
  const confirmed = evalCandidate(found.src.words().slice(), genSpec, predSpec);
  if (!confirmed.origin || !sameOrigin(confirmed.origin, found.origin)) {
    throw new Error("Confirmation replay diverged on deterministic fixture");
  }

  const res = shrinkWithCore(confirmed.src.output, confirmed.value, found.origin, maxShrinkTrials, (atoms) =>
    evalCandidate(atoms, genSpec, predSpec),
  );
  const genKind = String(genSpec.kind);
  return {
    minimalValue: encodeDslJsonValue(res.bestValue, genKind),
    minimalTape: res.bestTape.toJSON(),
    minimalToken: encodeToken(found.runSeed, res.bestTape),
    secondaryMinimalValues: res.secondary.map((sec) => encodeDslJsonValue(sec.value, genKind)),
  };
}
