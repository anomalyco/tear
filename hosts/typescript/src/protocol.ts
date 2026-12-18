/**
 * Scheduling types and the protocol error, shared by every host: the wire itself (one format for a
 * single-node host and every host of a system) is `./system/protocol.ts`.
 */

/**
 * The largest PCT `depth` accepted on the wire (change points + 1): 1024, matching
 * `tear-protocol`'s `MAX_PCT_DEPTH`. Larger depths are rejected by the wire codecs and clamped by
 * host schedulers.
 */
export const MAX_PCT_DEPTH = 1024;

/**
 * One recorded deviation. With `among`, addressed by label: at the `nth` choice point whose
 * runnable tasks are named `among` (as a multiset), run `among[pick]`. Without it, addressed by
 * index: at choice point `at`, run the task at index `pick` of the default order.
 */
export interface ReplayDecision {
  at: number;
  pick: number;
  among?: string[];
  nth?: number;
}

/**
 * What a host that schedules its own tasks does during one step on one stream: decide with a
 * seeded strategy, or follow recorded decisions (every other choice point runs the default task).
 * `calls` is a concurrent round's size, sent with its first `act`.
 */
export type Schedule =
  | { strategy: "random" | "pct"; seed: bigint; depth?: number; points?: number; calls?: number }
  | { replay: ReplayDecision[]; calls?: number };

/** One choice point: runnable task ids in default order, and the index of the one that ran. */
export interface ScheduleDecision {
  pick: number;
  runnable: string[];
}

/** Scheduling decisions on one stream (a reply carries those made during its request). */
export interface ScheduleLog {
  decisions: ScheduleDecision[];
  /** Task labels by id; unlabeled tasks go by their id. */
  labels?: Record<string, string>;
  /** Scheduling points with a single runnable task. */
  forced?: number;
}

/** A malformed frame; `id` when the frame had a usable one, so the reply can say which. */
export class ProtocolError extends Error {
  readonly id?: number;

  constructor(message: string, id?: number) {
    super(message);
    this.name = "ProtocolError";
    if (id !== undefined) {
      this.id = id;
    }
  }
}
