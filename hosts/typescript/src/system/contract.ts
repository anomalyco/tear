/**
 * The contract between a host's two adapters (plan §14.1). A platform adapter (`js()`, `node()`,
 * `cloudflare()`) owns entry points, nodes and all I/O; a runtime adapter (`effect()`,
 * `builtins()`) owns the clock, randomness, task order and idleness inside an invocation. The
 * {@link SystemHostDispatcher} speaks the protocol and calls both: a node replies once
 * `platform.quiet(node) && runtime.quiet(node).idle`.
 */
import type {
  SystemErrorKind,
  Message,
  NodeInfo,
  Schedule,
  ScheduleDecision,
  ScheduleLog,
  StepSchedules,
  SystemEvent,
  SystemOpenRequest,
  WireMessage,
} from "./protocol.ts";
import { TEAR_EPOCH_NS } from "./protocol.ts";

export type { NodeInfo, StepSchedules, SystemEvent, SystemOpenRequest, WireMessage, Message, Schedule, ScheduleDecision, ScheduleLog };

/**
 * tear's global clock `T` as this host sees it: Unix-epoch nanoseconds, set from each request's
 * `nowNs`. Hosts never move it themselves, and it never moves backwards.
 */
export interface VirtualClock {
  nowNs(): bigint;
  /** Moves the clock to `t` (a request's `nowNs`); throws if `t` is earlier than now. */
  setNowNs(t: bigint): void;
  /** `0n`: `T` is already absolute Unix time, so clocks built on it add no epoch of their own. */
  readonly epochNs: 0n;
}

export class ClockWentBackwards extends RangeError {
  constructor(now: bigint, target: bigint) {
    super(`the virtual clock can't move backwards from ${now} to ${target}`);
    this.name = "ClockWentBackwards";
  }
}

/** A {@link VirtualClock} starting at `start` (default 2026-01-01T00:00:00Z). */
export function createVirtualClock(start: bigint = TEAR_EPOCH_NS): VirtualClock {
  let now = start;
  return {
    epochNs: 0n,
    nowNs: () => now,
    setNowNs(t: bigint) {
      if (t < now) throw new ClockWentBackwards(now, t);
      now = t;
    },
  };
}

/** Whether a node's runtime is quiet, and its earliest pending timer. */
export interface RuntimeQuiet {
  /** No runnable task, and no timer due at the clock's now. */
  readonly idle: boolean;
  readonly nextTimerNs: bigint | null;
}

/**
 * How a {@link RuntimeAdapter.run} ended once the node went quiet: the invocation finished with
 * `value`, or it's still waiting (on a peer's reply, a timer) and `result` settles in a later
 * request. Resolving at quiet, not at completion, is what keeps an `act` that awaits another node
 * from deadlocking (it replies `pending`).
 */
export type Ran<A> = { readonly done: true; readonly value: A } | { readonly done: false; readonly result: Promise<A> };

/**
 * Clock, randomness and task order inside an invocation (plan §14.1). One instance serves every
 * node of the host; per-node state is keyed by node name.
 *
 * Each `act` or `turn` is one request of the node's runtime stream: the dispatcher calls
 * `begin` with the request's schedule, the platform calls `run` any number of times (they share
 * the one schedule cursor and decision log), and the dispatcher takes the log with
 * `drainDecisions`.
 */
export interface RuntimeAdapter {
  /**
   * Starts a trial. `builtins()` and `effect({ patchBuiltins: true })` patch the globals onto
   * `clock` and `seed`; a pure `effect()` only installs the escape watch.
   */
  install(seed: bigint, clock: VirtualClock): void;
  /** Starts a request on `node`'s runtime stream: its schedule, and an empty decision log. */
  begin(node: string, schedule: Schedule | undefined): void;
  /**
   * Runs `invoke` on `node`, after catching up to `nowNs` (due timers fire), until the node is
   * quiet, deciding with the current request's schedule and adding to its log. Rejects when the
   * invocation or the work it ran failed before the node went quiet (a mid-turn failure).
   */
  run<A>(node: string, invoke: () => A | Promise<A>, nowNs: bigint): Promise<Ran<A>>;
  quiet(node: string): RuntimeQuiet;
  /**
   * The runtime stream's log for `node` since `begin` (task ids, with labels by id), and clears
   * it: a request that ran nothing reports an empty log, never the previous request's.
   */
  drainDecisions(node: string): ScheduleLog;
  /** Drops an evicted node's tasks and timers without running their finalizers. */
  purge?(node: string): void;
}

/** What `act` did: finished with a result, or waits on something tear hasn't delivered yet. */
export type ActOutcome =
  | { readonly kind: "done"; readonly result: unknown }
  | {
      readonly kind: "pending";
      /** The platform's name for the waiting action, for messages. */
      readonly id: string;
      /** Settles when the action finishes, during a later turn. */
      readonly settled: Promise<unknown>;
    };

/**
 * Entry points, nodes, all I/O, and the platform's own concurrency (plan §14.1). Every method
 * returns once the node is quiet as far as the platform can see; messages, events and dynamic
 * nodes collect until the dispatcher drains them into the reply.
 */
export interface PlatformAdapter {
  /** The host's static nodes. */
  nodes(): NodeInfo[];
  /** Starts a trial. `clock` is tear's `T` (read it to stamp events; never move it). */
  open(req: SystemOpenRequest, runtime: RuntimeAdapter, clock: VirtualClock): Promise<void>;
  /**
   * Runs one model action, under the request's platform `schedule`. The dispatcher has already
   * begun the runtime's request, so `runtime.run` calls need no schedule of their own.
   */
  act(node: string, action: unknown, schedule: Schedule | undefined): Promise<ActOutcome>;
  deliver(node: string, item: WireMessage | "timers", schedule: Schedule | undefined): Promise<void>;
  /** The node's snapshot. Observes only, and never wakes an evicted node. */
  observe(node: string): Promise<unknown>;
  /** No queued events and no pending I/O on the node. */
  quiet(node: string): boolean;
  /**
   * The node's earliest timer the platform keeps itself, outside the runtime: a Durable Object's
   * storage alarm, which survives eviction. The node's timer is the earlier of this and the
   * runtime's (an evicted node has no runtime timers).
   */
  nextTimerNs?(node: string): bigint | null;
  /**
   * Drops the node's memory and keeps its storage; no finalizers run. Returns the names of the
   * connections that outlive the memory (an idle Durable Object's hibernatable WebSockets), if any: tear
   * resets all the others.
   */
  evict(node: string): readonly string[] | void;
  close(): Promise<void>;
  /** Everything sent since the last drain, in send order. */
  drainOut(): Message[];
  drainEvents(): SystemEvent[];
  /** Dynamic nodes created since the last drain. */
  drainNodes(): NodeInfo[];
  /**
   * The platform stream's log for `node` in the current request, and clears it (like
   * `drainOut`): a request that made no platform choice reports an empty log.
   */
  drainDecisions(node: string): ScheduleLog;
}

/** A failure with a protocol error kind (`unhooked-traffic`, `unhooked-time`, …). */
export class SystemFailure extends Error {
  readonly kind: SystemErrorKind;

  /** `cause`: the app's error this failure reports, whose stack the reply carries. */
  constructor(
    kind: SystemErrorKind,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.kind = kind;
    this.name = "SystemFailure";
  }
}
