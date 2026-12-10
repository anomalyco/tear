import { Writer } from "../core/codec.ts";
import { core, receive, send } from "../core/wasm.ts";
import { type FailureOrigin, type FailureVerdict } from "../engine/context.ts";
import { type ChoiceSource } from "../engine/source.ts";
import { type PlainTape, readInlineTape, writeSpans } from "../engine/tape.ts";
import { type Reader } from "../core/codec.ts";

/** The conformance runner's views of the core's shrinker and target archive on their own. */

function readOrigin(r: Reader): FailureOrigin {
  return { property: r.str(), operator: r.str(), verdict: r.str() as FailureVerdict };
}

function writeOrigin(w: Writer, o: FailureOrigin): void {
  w.str(o.property).str(o.operator).str(o.verdict);
}

/** A candidate's answer: the failure it found, if any, and the source it was drawn from. */
export interface Candidate<T> {
  readonly origin: FailureOrigin | null;
  readonly src: ChoiceSource;
  readonly value: T;
}

export interface ShrinkOutcome<T> {
  readonly bestTape: PlainTape;
  readonly bestValue: T;
  readonly trials: number;
  /** Secondary failures, each shrunk with a quarter of the budget (§6.4). */
  readonly secondary: { readonly origin: FailureOrigin; readonly value: T; readonly tape: PlainTape }[];
}

/** Shrinks a failure with the core's shrinker (§6.2–§6.4), running each candidate with `run`. */
export function shrinkWithCore<T>(
  tape: PlainTape,
  value: T,
  origin: FailureOrigin,
  maxTrials: number,
  run: (atoms: BigUint64Array) => Candidate<T>,
  maxStalls = 200,
): ShrinkOutcome<T> {
  const values: T[] = [value];
  const w = new Writer();
  writeSpans(w, tape.spans);
  writeOrigin(w, origin);
  w.u32(0).u32(maxTrials).u32(maxStalls);
  const handle = core.shrink_new(send(w.bytes(), tape.words()), w.length);
  try {
    while (core.shrink_next(handle) === 1) {
      const cand = run(receive().words);
      const reply = new Writer();
      writeSpans(reply, cand.src.spanList());
      reply.bool(cand.origin !== null);
      if (cand.origin !== null) {
        writeOrigin(reply, cand.origin);
        reply.u32(values.push(cand.value) - 1);
      }
      const words = cand.src.words();
      core.shrink_report(handle, send(reply.bytes(), words), reply.length);
    }
    const r = receive().msg;
    const bestTape = readInlineTape(r);
    const bestValue = values[r.u32()]!;
    const trials = r.u32();
    const secondary = [];
    for (let n = r.u32(); n > 0; n--) {
      const o = readOrigin(r);
      const v = values[r.u32()]!;
      secondary.push({ origin: o, value: v, tape: readInlineTape(r) });
    }
    return { bestTape, bestValue, trials, secondary };
  } finally {
    core.shrink_free(handle);
  }
}

export type Proposal =
  | { readonly skipped: true; readonly label: string }
  | {
      readonly skipped: false;
      readonly label: string;
      readonly atoms: BigUint64Array;
      readonly fallback: bigint;
      readonly mutSeed: bigint;
    };

/** The core's Phase 4 target archive (§5.4). */
export class CoreArchive {
  private readonly handle = core.archive_new();

  /** Merges a passing trial's scores; returns the labels whose best entry changed. */
  merge(src: ChoiceSource, seed: bigint, scores: ReadonlyMap<string, number>): string[] {
    const w = new Writer();
    writeSpans(w, src.spanList());
    w.u64(seed).u32(scores.size);
    for (const [label, score] of scores) w.str(label).f64(score);
    core.archive_merge(this.handle, send(w.bytes(), src.words()), w.length);
    const r = receive().msg;
    const changed: string[] = [];
    for (let n = r.u32(); n > 0; n--) changed.push(r.str());
    return changed;
  }

  get isEmpty(): boolean {
    return this.best().length === 0;
  }

  propose(masterSeed: bigint, step: number): Proposal | null {
    const tag = core.archive_propose(this.handle, masterSeed, step);
    if (tag === 0) return null;
    const { words, msg } = receive();
    const label = msg.str();
    if (tag === 1) return { skipped: true, label };
    return { skipped: false, label, atoms: words, fallback: msg.u64(), mutSeed: msg.u64() };
  }

  best(): { readonly label: string; readonly score: number; readonly tape: PlainTape }[] {
    core.archive_best(this.handle);
    const r = receive().msg;
    const out = [];
    for (let n = r.u32(); n > 0; n--) out.push({ label: r.str(), score: r.f64(), tape: readInlineTape(r) });
    return out;
  }

  free(): void {
    core.archive_free(this.handle);
  }
}

