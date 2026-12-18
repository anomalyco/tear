import { SplitMix64 } from "./effect/prng.ts";
import { MAX_PCT_DEPTH, type ReplayDecision, type Schedule, type ScheduleDecision, type ScheduleLog } from "./protocol.ts";
export { MAX_PCT_DEPTH } from "./protocol.ts";

/** A runnable task as the host's runtime reports it: an opaque id, and an optional stable label. */
export interface TaskRef {
  readonly id: string;
  readonly label?: string;
}

export interface StepSchedulerOptions {
  /** PCT: choice points to expect when the schedule has no `points` (default 8). */
  readonly pctExpectedPoints?: number;
  /** PCT depth when the schedule has no `depth` (default 2: one change point). */
  readonly pctDepth?: number;
}

/** Cheap scheduler progress counters, without cloning a `ScheduleLog`. */
export interface SchedulerProgress {
  readonly decisions: number;
  readonly forced: number;
}

interface ReplayIndex {
  readonly byAt: Map<number, number[]>;
  readonly byLabel: Map<string, Map<number, number[]>>;
  readonly hasLabels: boolean;
}

interface IdKey {
  readonly numeric: boolean;
  readonly trimmed: string;
  readonly rawLength: number;
}

const MAX_LOGGED_DECISIONS = 4_096;

const nameOf = (t: TaskRef): string => t.label ?? t.id;

const NUMERIC_ID = /^[0-9]+$/;

function idKey(id: string): IdKey {
  if (NUMERIC_ID.test(id)) {
    let start = 0;
    while (start < id.length && id.charCodeAt(start) === 48) start++;
    return { numeric: true, trimmed: id.slice(start), rawLength: id.length };
  }
  return { numeric: false, trimmed: id, rawLength: id.length };
}

function compareKeys(a: IdKey, b: IdKey): number {
  if (a.numeric && b.numeric) {
    const al = a.trimmed.length;
    const bl = b.trimmed.length;
    if (al !== bl) return al < bl ? -1 : 1;
    if (a.trimmed !== b.trimmed) return a.trimmed < b.trimmed ? -1 : 1;
    return a.rawLength - b.rawLength;
  }
  if (a.numeric !== b.numeric) return a.numeric ? -1 : 1;
  return a.trimmed < b.trimmed ? -1 : a.trimmed > b.trimmed ? 1 : 0;
}

function buildReplayIndex(replay: readonly ReplayDecision[]): ReplayIndex {
  const byAt = new Map<number, number[]>();
  const byLabel = new Map<string, Map<number, number[]>>();
  let hasLabels = false;
  replay.forEach((d, i) => {
    if (d.among !== undefined) {
      hasLabels = true;
      const key = [...d.among].sort().join("\u0000");
      const nth = d.nth ?? 1;
      let byNth = byLabel.get(key);
      if (byNth === undefined) {
        byNth = new Map();
        byLabel.set(key, byNth);
      }
      let list = byNth.get(nth);
      if (list === undefined) {
        list = [];
        byNth.set(nth, list);
      }
      list.push(i);
    } else {
      let list = byAt.get(d.at);
      if (list === undefined) {
        list = [];
        byAt.set(d.at, list);
      }
      list.push(i);
    }
  });
  return { byAt, byLabel, hasLabels };
}

/**
 * Decides which runnable task runs at each scheduling point of one step, following the step's
 * `Schedule` from tear, and records the decisions as a `ScheduleLog`. The same rule and the same
 * seeded draws as `tear_host::StepScheduler` in Rust.
 *
 * The default order is numeric-only ids first in numeric order (equal values broken by raw
 * length, so "0" sorts before "00"), then other ids lexicographically, with demoted tasks after
 * the rest in the order they were demoted. Pick 0 runs the first task in that order. A pick `i > 0`
 * runs the `i`-th task and demotes the one that would have run, so a single deviation is a
 * priority change point that lasts for the rest of the step, as in PCT.
 *
 * - no schedule, or a replay without a matching decision: pick 0;
 * - `random`: pick 0 with probability 1/2, otherwise one of the others uniformly;
 * - `pct`: pick 0, except at `depth - 1` change points drawn among the first `points` choice
 *   points, where one of the others runs; depth is capped at `MAX_PCT_DEPTH`;
 * - replay: a decision with `among` applies at the `nth` choice point whose runnable tasks have
 *   those names and runs `among[pick]`; one without `among` applies at choice point `at`.
 */
export class StepScheduler {
  private readonly opts: StepSchedulerOptions;
  private schedule: Schedule | undefined;
  private rng: SplitMix64 | null = null;
  private changePoints = new Set<number>();
  private used: boolean[] = [];
  private occurrences = new Map<string, number>();
  private demoted: string[] = [];
  private demotedRanks = new Map<string, number>();
  private replayIndex: ReplayIndex | undefined;
  private decisions: ScheduleDecision[] = [];
  private labels: Record<string, string> = {};
  private forced = 0;
  private totalChoices = 0;

  constructor(opts: StepSchedulerOptions = {}) {
    this.opts = opts;
  }

  /**
   * Starts a request with tear's schedule for it (or none: the default order). A step has several
   * requests, its act and then its turn; the turn is a `continuation`. A continuation keeps the
   * step's demotions, so a replay's turn orders its statements as the recorded one did, and under
   * the same strategy it also keeps the PCT change points, choice counter and PRNG: the turn must
   * not re-apply a change point the act already spent. Only the request's own decision log starts
   * over. The engine's `points` estimate may grow between the act and the turn; that is the same
   * step, so a continuation never compares it.
   */
  begin(schedule: Schedule | undefined, continuation = false): void {
    if (continuation) {
      const current = this.schedule;
      if (
        schedule !== undefined &&
        "strategy" in schedule &&
        current !== undefined &&
        "strategy" in current &&
        current.strategy === schedule.strategy
      ) {
        this.beginRequest(schedule);
        return;
      }
      const demoted = this.demoted;
      const demotedRanks = this.demotedRanks;
      this.reset(schedule);
      this.demoted = demoted;
      this.demotedRanks = demotedRanks;
      return;
    }
    this.reset(schedule);
  }

  private reset(schedule: Schedule | undefined): void {
    this.schedule = schedule;
    this.rng = null;
    this.changePoints = new Set();
    this.used = [];
    this.occurrences = new Map();
    this.demoted = [];
    this.demotedRanks = new Map();
    this.replayIndex = undefined;
    this.decisions = [];
    this.labels = {};
    this.forced = 0;
    this.totalChoices = 0;
    if (schedule && "strategy" in schedule) {
      this.rng = new SplitMix64(schedule.seed);
      if (schedule.strategy === "pct") {
        const depth = Math.min(MAX_PCT_DEPTH, Math.max(1, schedule.depth ?? this.opts.pctDepth ?? 2));
        const k = Math.max(1, schedule.points ?? this.opts.pctExpectedPoints ?? 8);
        for (let i = 1; i < depth; i++) {
          this.changePoints.add(Number(this.rng.below(BigInt(k))));
        }
      }
    } else if (schedule) {
      this.used = schedule.replay.map(() => false);
      this.replayIndex = buildReplayIndex(schedule.replay);
    }
  }

  /** Starts one later request of a step: its log and labels are its own, its strategy carries. */
  private beginRequest(schedule: Schedule): void {
    this.schedule = schedule;
    this.decisions = [];
    this.labels = {};
    this.forced = 0;
  }

  /** The round size the step's schedule announced: wait for that many calls before running. */
  expectedCalls(): number {
    return Math.max(1, this.schedule?.calls ?? 1);
  }

  /** Orders runnable tasks by the default order. */
  order<T extends TaskRef>(runnable: readonly T[]): T[] {
    const entries = runnable.map((task) => ({
      task,
      rank: this.demotedRanks.get(task.id),
      key: idKey(task.id),
    }));
    entries.sort((a, b) => {
      if (a.rank === undefined && b.rank === undefined) return compareKeys(a.key, b.key);
      if (a.rank === undefined) return -1;
      if (b.rank === undefined) return 1;
      return a.rank - b.rank;
    });
    return entries.map((entry) => entry.task);
  }

  /** Picks the task to run among `runnable` and records the decision; returns it. */
  pick<T extends TaskRef>(runnable: readonly T[]): T {
    if (runnable.length === 0) throw new RangeError("pick needs at least one runnable task");
    if (runnable.length === 1) {
      this.forced += 1;
      return runnable[0]!;
    }
    const ordered = this.order(runnable);
    const n = ordered.length;
    const point = this.totalChoices++;
    let idx = 0;
    const s = this.schedule;
    if (s && "replay" in s) {
      const index = this.replayIndex;
      let labelHit = false;
      if (index?.hasLabels) {
        const names = ordered.map(nameOf);
        const key = [...names].sort().join("\u0000");
        const nth = (this.occurrences.get(key) ?? 0) + 1;
        this.occurrences.set(key, nth);
        const labelList = index.byLabel.get(key)?.get(nth);
        let byLabel = -1;
        if (labelList !== undefined) {
          for (const i of labelList) {
            if (!this.used[i]) {
              byLabel = i;
              break;
            }
          }
        }
        if (byLabel !== -1) {
          this.used[byLabel] = true;
          idx = resolveLabel(s.replay[byLabel]!, names);
          labelHit = true;
        }
      }
      if (!labelHit) {
        const atList = index?.byAt.get(point);
        let byIndex = -1;
        if (atList !== undefined) {
          for (const i of atList) {
            if (!this.used[i]) {
              byIndex = i;
              break;
            }
          }
        }
        if (byIndex !== -1) {
          this.used[byIndex] = true;
          idx = Math.min(s.replay[byIndex]!.pick, n - 1);
        }
      }
    } else if (s && this.rng) {
      if (s.strategy === "random") {
        if (!this.rng.chance(0.5)) idx = 1 + Number(this.rng.below(BigInt(n - 1)));
      } else if (this.changePoints.has(point)) {
        idx = 1 + Number(this.rng.below(BigInt(n - 1)));
      }
    }
    if (idx > 0) this.addDemotion(ordered[0]!.id);
    for (const t of ordered) {
      if (t.label !== undefined && this.labels[t.id] !== t.label) this.labels[t.id] = t.label;
    }
    // T55: Cap logged decisions per step so runaway fibers never overflow tear-protocol's 1 MiB frame limit.
    if (this.decisions.length < MAX_LOGGED_DECISIONS) {
      this.decisions.push({ pick: idx, runnable: ordered.map((t) => t.id) });
    }
    return ordered[idx]!;
  }

  /** Demotes `id` to the end of the priority order (used by PCT replay adapters). */
  demote(id: string): void {
    this.addDemotion(id);
  }

  private addDemotion(id: string): void {
    this.demoted = this.demoted.filter((x) => x !== id);
    this.demoted.push(id);
    this.demotedRanks = new Map();
    this.demoted.forEach((taskId, rank) => this.demotedRanks.set(taskId, rank));
  }

  /** The number of choice points recorded so far. */
  decisionCount(): number {
    return this.decisions.length;
  }

  /** Cheap progress counters, without cloning the log. */
  progress(): SchedulerProgress {
    return { decisions: this.decisions.length, forced: this.forced };
  }

  /** The step's log so far. */
  log(): ScheduleLog {
    const log: ScheduleLog = { decisions: [...this.decisions], forced: this.forced };
    if (Object.keys(this.labels).length > 0) log.labels = { ...this.labels };
    return log;
  }
}

/** The index in `names` of the task `d` ran: `among[pick]`, counting duplicate names. */
function resolveLabel(d: ReplayDecision, names: readonly string[]): number {
  const among = d.among ?? [];
  const pick = Math.min(d.pick, Math.max(0, among.length - 1));
  const target = among[pick];
  if (target === undefined) return 0;
  const dup = among.slice(0, pick).filter((n) => n === target).length;
  const positions = names.flatMap((n, i) => (n === target ? [i] : []));
  return positions[dup] ?? positions[0] ?? 0;
}

/** A log's deviations addressed by label and occurrence (what tear stores and sends back). */
export function addressed(log: ScheduleLog): ReplayDecision[] {
  const seen = new Map<string, number>();
  const out: ReplayDecision[] = [];
  log.decisions.forEach((d, i) => {
    const names = d.runnable.map((id) => log.labels?.[id] ?? id);
    const key = [...names].sort().join("\u0000");
    const nth = (seen.get(key) ?? 0) + 1;
    seen.set(key, nth);
    if (d.pick !== 0) out.push({ at: i, pick: d.pick, among: names, nth });
  });
  return out;
}
