import { ChoiceAtom, type Span, SpanKind } from "./atom.ts";
import { MAX_TAPE_ATOMS, MAX_TAPE_SPANS, PlainTape, assertWordTriples } from "./tape.ts";
import { ChoiceRng, assertU64 } from "../core/prng.ts";
import { core, u64 } from "../core/wasm.ts";

export class FilterRejectedError extends Error {
  constructor(message = "Trial rejected by assume/filter") {
    super(message);
    this.name = "FilterRejectedError";
  }
}

export class OverrunAbortError extends Error {
  constructor(message = "Choice tape atom limit exceeded") {
    super(message);
    this.name = "OverrunAbortError";
  }
}

interface OpenSpanEntry {
  idx: number;
  kind: SpanKind;
  start: number;
}

/**
 * Where a generator's draws come from (§2.6, §4.1), and the tape they make.
 *
 * Exploring, it reads a SplitMix64 stream the core generates in bulk (`rng`). Replaying, it reads
 * a tape's atoms, then the `fallback` stream or each atom's simplest value past its end. Either way
 * it records the atoms and spans drawn, which the run hands back to the core.
 */
export class ChoiceSource {
  /** The exploration stream, or `null` when replaying. */
  public readonly rng: ChoiceRng | null;
  public readonly maxAtoms: number;
  public biasEnabled: boolean;
  /** Labels recorded by `gen.label` during this draw, in order (§4.7 item 10). */
  public readonly labels: string[] = [];
  /** A run's snapshots of the constants it draws (see `drawShared`), or `null` outside a run. */
  public snapshots: WeakMap<object, unknown> | null = null;
  private readonly replay: BigUint64Array | null;
  private readonly fallback: ChoiceRng | null;
  private pos = 0;
  /** Recorded atoms as value, width, shrink-toward word triples. */
  private atoms = new BigUint64Array(48);
  private count = 0;
  private readonly spans: Span[] = [];
  private readonly openSpans: OpenSpanEntry[] = [];

  private constructor(
    rng: ChoiceRng | null,
    replay: BigUint64Array | null,
    fallback: ChoiceRng | null,
    biasEnabled: boolean,
    maxAtoms: number,
  ) {
    this.rng = rng;
    this.replay = replay;
    this.fallback = fallback;
    this.biasEnabled = biasEnabled && rng !== null;
    this.maxAtoms = maxAtoms;
  }

  /** Draws fresh choices from the SplitMix64 stream at `seed` (or `rng`). */
  static forExploration(seed: bigint | ChoiceRng, biasEnabled = true, maxAtoms = MAX_TAPE_ATOMS): ChoiceSource {
    const rng = typeof seed === "bigint" ? new ChoiceRng(seed) : seed;
    return new ChoiceSource(rng, null, null, biasEnabled, maxAtoms);
  }

  /** Replays `tape` (a tape, or its atoms as word triples), then `fallback` past its end. */
  static forReplay(
    tape: PlainTape | BigUint64Array,
    fallback?: ChoiceRng | null,
    maxAtoms = MAX_TAPE_ATOMS,
  ): ChoiceSource {
    const words = tape instanceof PlainTape ? tape.words() : tape;
    assertWordTriples(words);
    if (!(tape instanceof PlainTape)) {
      // A tape's atoms are already checked by ChoiceAtom; raw words are checked here, so a
      // replay never records a draw outside its width.
      for (let i = 0; i < words.length; i += 3) {
        checkAtom(words[i]!, words[i + 1]!, words[i + 2]!);
      }
    }
    return new ChoiceSource(null, words, fallback ?? null, false, maxAtoms);
  }

  get isExploring(): boolean {
    return this.rng !== null;
  }

  /** Atoms drawn so far. */
  get atomCount(): number {
    return this.count;
  }

  /** Spans opened so far. */
  get spanCount(): number {
    return this.spans.length;
  }

  /**
   * Begins a pre-order span at the current atom offset, returning its handle.
   *
   * A handle is the span's logical stack depth, not its index in the recorded spans, so inserting
   * a span elsewhere never invalidates a handle that is still open.
   */
  beginSpan(kind: SpanKind): number {
    if (this.spans.length >= MAX_TAPE_SPANS) {
      throw new OverrunAbortError("Tape span limit (" + String(MAX_TAPE_SPANS) + ") exceeded");
    }
    const handle = this.openSpans.length;
    const idx = this.spans.length;
    const start = this.count;
    this.spans.push({ kind, start, end: start });
    this.openSpans.push({ idx, kind, start });
    return handle;
  }

  /** Inserts an open span at a reserved pre-order index; its handle is a logical stack depth. */
  insertOpenSpanAt(idx: number, kind: SpanKind, start: number): number {
    if (this.spans.length >= MAX_TAPE_SPANS) {
      throw new OverrunAbortError("Tape span limit (" + String(MAX_TAPE_SPANS) + ") exceeded");
    }
    for (const open of this.openSpans) {
      if (open.idx >= idx) open.idx += 1;
    }
    this.spans.splice(idx, 0, { kind, start, end: start });
    const handle = this.openSpans.length;
    this.openSpans.push({ idx, kind, start });
    return handle;
  }

  /** Closes the most recently opened span. */
  endSpan(handle: number): void {
    const depth = this.openSpans.length - 1;
    if (depth < 0) {
      throw new Error("endSpan called with no open spans");
    }
    if (depth !== handle) {
      throw new Error("Mismatched endSpan handle: expected " + String(depth) + ", got " + String(handle));
    }
    const entry = this.openSpans.pop()!;
    this.spans[entry.idx] = { kind: entry.kind, start: entry.start, end: this.count };
  }

  drawAtom(width: bigint, shrinkToward = 0n): bigint {
    checkAtom(shrinkToward, width, shrinkToward);
    let value: bigint;
    if (this.replay !== null) {
      if (this.count >= this.maxAtoms) this.overrun();
      const at = 3 * this.pos;
      if (at < this.replay.length) {
        this.pos += 1;
        const v = this.replay[at]!;
        const w = this.replay[at + 1]!;
        const z = this.replay[at + 2]!;
        value = w === width && z === shrinkToward ? v : u64(core.replay_clamp(v, w, z, width, shrinkToward));
      } else if (this.fallback !== null) {
        value = this.fallback.below(width);
      } else {
        value = shrinkToward;
      }
    } else {
      if (this.count >= this.maxAtoms) this.overrun();
      value = this.rng!.below(width);
    }
    this.push(value, width, shrinkToward);
    return value;
  }

  recordExploredAtom(value: bigint, width: bigint, shrinkToward = 0n): bigint {
    checkAtom(value, width, shrinkToward);
    if (this.count >= this.maxAtoms) this.overrun();
    this.push(value, width, shrinkToward);
    return value;
  }

  /** The atoms drawn so far, as word triples (a view: copy it to keep it). */
  words(): BigUint64Array {
    return this.atoms.subarray(0, 3 * this.count);
  }

  /** The spans recorded so far. */
  spanList(): readonly Span[] {
    return this.spans;
  }

  /** The tape drawn so far. */
  get output(): PlainTape {
    const atoms: ChoiceAtom[] = [];
    for (let i = 0; i < this.count; i++) {
      atoms.push(new ChoiceAtom(this.atoms[3 * i]!, this.atoms[3 * i + 1]!, this.atoms[3 * i + 2]!));
    }
    return new PlainTape(atoms, this.spans.slice());
  }

  private push(value: bigint, width: bigint, shrinkToward: bigint): void {
    if (3 * this.count + 3 > this.atoms.length) {
      const next = new BigUint64Array(this.atoms.length * 2);
      next.set(this.atoms);
      this.atoms = next;
    }
    const at = 3 * this.count;
    this.atoms[at] = value;
    this.atoms[at + 1] = width;
    this.atoms[at + 2] = shrinkToward;
    this.count += 1;
  }

  private overrun(): never {
    throw new OverrunAbortError("Tape atom limit (" + String(this.maxAtoms) + ") exceeded");
  }
}

function checkAtom(value: bigint, width: bigint, shrinkToward: bigint): void {
  assertU64(width, "width");
  assertU64(value, "atom.value");
  assertU64(shrinkToward, "shrinkToward");
  if (width !== 0n && (value >= width || shrinkToward >= width)) {
    throw new RangeError(
      "atom value " + value.toString() + " or shrinkToward " + shrinkToward.toString() + " >= width " + width.toString(),
    );
  }
}

/** Whether two tapes, as word triples, hold the same choices. */
export function sameChoices(a: BigUint64Array, b: BigUint64Array): boolean {
  return a.length === b.length && a.every((w, i) => w === b[i]);
}
