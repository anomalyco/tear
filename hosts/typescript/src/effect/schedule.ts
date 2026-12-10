import { StepScheduler } from "../schedule.ts";
import { SplitMix64, deriveSubseed } from "./prng.ts";

/** Stream tag for a step's fallback scheduling draws ("STEP_SCH"). */
export const TAG_STEP_SCHED = 0x535445505F534348n;
export const MAX_PRIO = 1_000_000_000;

export type SchedStrategy =
  | "uniform"
  | "pct"
  | { readonly kind: "uniform" }
  | {
      readonly kind: "pct";
      readonly depth?: number;
      readonly estContendedYields?: number;
    };

export interface PickedTaskDecision {
  readonly orderedReady?: readonly number[];
  readonly chosenTaskId: number;
  readonly chosenIndex: number;
  readonly width: number;
  readonly demotedTask?: number | null;
  readonly newPriority?: number | null;
}

/** Chooses which ready task runs next at one scheduling point, and records the picks. */
export interface StepSchedPicker {
  pickTask(readyTaskIds: readonly number[]): PickedTaskDecision;
  /** The index picked at each scheduling point, in order. Replay them to reproduce the step. */
  readonly rawPicks: readonly number[];
  readonly nonZeroPicks: readonly { readonly pick: number; readonly width: number }[];
}

export interface DrainOutcome {
  readonly quiescent: boolean;
  readonly remainingTasks: number;
  readonly unservicedTimer: boolean;
}

/**
 * Thin adapter over `StepScheduler` (`src/schedule.ts`) for standalone `EffectRuntime` callers.
 * Replaces the former duplicate priority/PCT controller (T55).
 */
export class RunSchedController {
  private readonly strategy: SchedStrategy;

  constructor(strategy: SchedStrategy = "uniform") {
    this.strategy = strategy;
  }

  private isPct(): boolean {
    return this.strategy === "pct" || (typeof this.strategy === "object" && this.strategy.kind === "pct");
  }

  private pctOpts(): { depth: number; points: number } {
    if (typeof this.strategy === "object" && this.strategy.kind === "pct") {
      return {
        depth: Math.max(1, this.strategy.depth ?? 3),
        points: Math.max(1, this.strategy.estContendedYields ?? 32),
      };
    }
    return { depth: 3, points: 32 };
  }

  private wrap(steps: StepScheduler): StepSchedPicker {
    const rawPicks: number[] = [];
    const nonZeroPicks: { readonly pick: number; readonly width: number }[] = [];
    return {
      rawPicks,
      nonZeroPicks,
      pickTask(readyTaskIds: readonly number[]): PickedTaskDecision {
        if (readyTaskIds.length === 0) throw new RangeError("pickTask requires at least 1 ready task");
        const refs = Array.from(new Set(readyTaskIds)).map((id) => ({ id: String(id) }));
        const ordered = steps.order(refs);
        const chosen = steps.pick(refs);
        const chosenIndex = ordered.findIndex((r) => r.id === chosen.id);
        const w = ordered.length;
        rawPicks.push(chosenIndex);
        if (chosenIndex > 0) nonZeroPicks.push({ pick: chosenIndex, width: w });
        return {
          orderedReady: ordered.map((r) => Number(r.id)),
          chosenTaskId: Number(chosen.id),
          chosenIndex,
          width: w,
          demotedTask: chosenIndex > 0 ? Number(ordered[0]!.id) : null,
          newPriority: null,
        };
      },
    };
  }

  createExplorationStepPicker(rng: SplitMix64): StepSchedPicker {
    const steps = new StepScheduler();
    const seed = rng.nextU64();
    if (this.isPct()) {
      const { depth, points } = this.pctOpts();
      steps.begin({ strategy: "pct", seed, depth, points });
    } else {
      steps.begin({ strategy: "random", seed });
    }
    return this.wrap(steps);
  }

  createReplayStepPicker(
    picks: readonly number[],
    opts?: { readonly fallbackTrialSeed?: bigint; readonly stepIndex?: number },
  ): StepSchedPicker {
    const steps = new StepScheduler();
    let pos = 0;
    let fallbackRng: SplitMix64 | null = null;
    const rawPicks: number[] = [];
    const nonZeroPicks: { readonly pick: number; readonly width: number }[] = [];
    steps.begin(undefined);
    return {
      rawPicks,
      nonZeroPicks,
      pickTask: (readyTaskIds: readonly number[]): PickedTaskDecision => {
        if (readyTaskIds.length === 0) throw new RangeError("pickTask requires at least 1 ready task");
        const refs = Array.from(new Set(readyTaskIds)).map((id) => ({ id: String(id) }));
        const ordered = steps.order(refs);
        const w = ordered.length;
        let idx = 0;
        if (w === 1) {
          // Consume forced 0 entry from full rawPicks arrays while preserving short hand-written arrays.
          if (pos < picks.length && picks[pos] === 0) pos += 1;
        } else {
          if (pos < picks.length) {
            idx = Math.min(Math.max(0, picks[pos]!), w - 1);
            pos += 1;
          } else if (opts?.fallbackTrialSeed !== undefined) {
            fallbackRng ??= new SplitMix64(
              deriveSubseed(opts.fallbackTrialSeed, BigInt(opts.stepIndex ?? 0), TAG_STEP_SCHED),
            );
            idx = Number(fallbackRng.below(BigInt(w)));
          }
        }
        let demotedTask: number | null = null;
        if (w > 1 && idx > 0 && this.isPct()) {
          const leader = ordered[0]!.id;
          steps.demote(leader);
          demotedTask = Number(leader);
        }
        rawPicks.push(idx);
        if (idx > 0) nonZeroPicks.push({ pick: idx, width: w });
        return {
          orderedReady: ordered.map((r) => Number(r.id)),
          chosenTaskId: Number(ordered[idx]!.id),
          chosenIndex: idx,
          width: w,
          demotedTask,
          newPriority: null,
        };
      },
    };
  }
}
