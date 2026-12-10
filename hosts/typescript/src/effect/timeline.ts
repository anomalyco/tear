/** Which task and which root call produced a timeline entry. */
export interface EntrySource {
  readonly task: number | null;
  readonly root: number | null;
}

export type SchedOp = "spawned" | "held" | "released" | "done";

/** What the Effect runtime records: scheduler task lifecycle and virtual clock ticks. */
export type RuntimeEntry =
  | { readonly type: "sched"; readonly task: number; readonly op: SchedOp }
  | { readonly type: "tick" };

/**
 * Where the runtime records entries and reads the virtual time. Pass your own (for example a
 * model-based testing history that shares this clock) or use {@link VirtualTimeline}.
 */
export interface RuntimeTimeline {
  readonly nowNs: bigint;
  append(entry: RuntimeEntry, opts?: { readonly tNs?: bigint }): unknown;
}

export interface TimelineRecord {
  readonly seq: number;
  readonly tNs: bigint;
  readonly entry: RuntimeEntry;
}

/** A minimal in-memory timeline: a monotonic virtual clock and the entries appended to it. */
export class VirtualTimeline implements RuntimeTimeline {
  readonly entries: TimelineRecord[] = [];
  private now: bigint;

  /** A timeline whose clock starts at `startNs` (default 0). */
  constructor(startNs = 0n) {
    if (startNs < 0n) throw new RangeError("a timeline can't start before 0: " + startNs.toString());
    this.now = startNs;
  }

  get nowNs(): bigint {
    return this.now;
  }

  append(entry: RuntimeEntry, opts?: { readonly tNs?: bigint }): TimelineRecord {
    const tNs = opts?.tNs ?? this.now;
    if (tNs < this.now) {
      throw new RangeError("timeline time cannot move backwards to " + tNs.toString());
    }
    this.now = tNs;
    const rec = { seq: this.entries.length, tNs, entry };
    this.entries.push(rec);
    return rec;
  }
}
