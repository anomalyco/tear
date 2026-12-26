/**
 * openTest(test, opts?) for @tear/host/dst: drives a test over its local hosts in-process,
 * inside Jest / Vitest / Bun DST tests, with the same step semantics the host process runs.
 */
import fs from "node:fs";
import path from "node:path";
import { withoutGate } from "../builtins/async-boundary.ts";
import type { OpenCall } from "../system/protocol.ts";
import type { Schedule } from "../system/contract.ts";
import type { TimerKind } from "../system/hooks.ts";
import { type Host, type HostCtx, type HostCtxBase, type HostMap, type LocalExecutor, LocalTrial, type Test, TestFailure } from "../test.ts";
import { fnv1a64 } from "./launcher.ts";

export interface OpenTestOptions {
  /** Optional planted bug flag (true -> the test's default bug name; false -> none). */
  readonly bug?: boolean | string;
  /** Optional external stand-in service URLs ({ [name]: "http://127.0.0.1:..." }). */
  readonly services?: Record<string, string>;
  /** Optional schedule for tests whose hosts schedule their own tasks. */
  readonly schedule?: Schedule;
  /** Optional trial index (defaults to 0). */
  readonly trial?: number;
}

export interface ActOptions {
  /**
   * Answers the app's requests for this step, `() => req.reply({ json })`. It runs after the test's
   * act, as `tear test` delivers a service's reply: act still sees the requests in `w.calls`, and
   * the hooks after it don't.
   */
  readonly deliver?: () => void | Promise<void>;
}

/** An open test session: drive the steps, then close it (or let the DST worker close it). */
export interface DstTestSession<A = unknown, S = undefined> {
  /** Runs one action: its act, the hosts it sends to, their replies, settle and check. */
  act(action: A, opts?: ActOptions): Promise<unknown>;
  /** Runs a concurrent step's actions in one tick, settles and checks; replies in action order. */
  round(actions: readonly A[]): Promise<unknown[]>;
  /** Bind a database schedule to an action or round without changing other steps' order. */
  withDbSchedule(schedule: Schedule): Pick<DstTestSession<A, S>, "act" | "round">;
  /** Settles, observes and runs the test's check. */
  check(): Promise<void>;
  /** Settles, observes and returns the test's snapshot (one host's, or every host's by name). */
  observe(): Promise<unknown>;
  /** Every host's snapshot at quiet. */
  readonly snapshots: Readonly<Record<string, unknown>>;
  /** The test's optional state, as it stands now. */
  readonly state: S;
  /** The calls the hosts have open at their stand-in services. */
  readonly calls: readonly OpenCall[];
  close(): Promise<void>;
}

export interface HostControllerBridge {
  readonly seed: bigint;
  readonly dataDir: string;
  readonly schedule: Schedule | undefined;
  nowMs(): number;
  nowNs(): bigint;
  advanceMs(ms: number): Promise<void>;
  advanceToNextTimer(): Promise<number | null>;
  runAllTimers(opts?: { maxMs?: number; maxTimers?: number }): Promise<number>;
  pendingTimers(): { kind: TimerKind; dueMs: number; refd: boolean }[];
  _openCalls(): readonly OpenCall[];
  _registerCleanup(fn: () => Promise<void> | void): () => void;
  _pushHostSchedule(schedule: Schedule): () => void;
  _runVirtual<A>(host: string, invoke: () => A | Promise<A>): Promise<A>;
  _observeVirtual<A>(host: string, invoke: () => A | Promise<A>): Promise<A>;
  _drainAsyncGate(): Promise<void>;
}

function resolveBugName(test: Test<any, any, any>, bug: boolean | string | undefined): string | undefined {
  if (typeof bug === "string") return bug;
  if (bug === true) return test.bug ?? "planted";
  return undefined;
}

function scheduleWithCalls(schedule: Schedule | undefined, calls: number): Schedule | undefined {
  if (schedule === undefined) return undefined;
  return { ...schedule, calls };
}

/** Whether every host runs on the trial's clock (or none does). */
function clockMode(hosts: HostMap): "virtual" | "plain" {
  const modes = new Set(Object.values(hosts).map((host) => (host.clock === "virtual" ? "virtual" : "plain")));
  if (modes.size > 1) {
    throw new Error("openTest: a test's local hosts must run on one clock: clock: \"virtual\" on every host or on none");
  }
  return modes.has("virtual") ? "virtual" : "plain";
}

class DstLocalExecutor implements LocalExecutor {
  readonly virtual: boolean;
  private readonly clock: {
    nowMs: () => number;
    nowNs: () => bigint;
    advanceMs: (ms: number) => Promise<void>;
    advanceToNextTimer: () => Promise<number | null>;
    runAllTimers: (opts?: { maxMs?: number; maxTimers?: number }) => Promise<number>;
    pendingTimers: () => { kind: TimerKind; dueMs: number; refd: boolean }[];
  } | undefined;

  private readonly controller: HostControllerBridge;

  constructor(controller: HostControllerBridge, virtual: boolean) {
    this.controller = controller;
    this.virtual = virtual;
    if (virtual) {
      this.clock = {
        nowMs: () => controller.nowMs(),
        nowNs: () => controller.nowNs(),
        advanceMs: (ms) => controller.advanceMs(ms),
        advanceToNextTimer: () => controller.advanceToNextTimer(),
        runAllTimers: (opts) => controller.runAllTimers(opts),
        pendingTimers: () => controller.pendingTimers(),
      };
    }
  }

  context(_name: string, host: Host<any, any, any, any>, base: HostCtxBase): HostCtx {
    return host.clock === "virtual" && this.clock !== undefined ? { ...base, clock: this.clock } : { ...base };
  }

  async run<A>(name: string, invoke: () => A | Promise<A>, observe: boolean): Promise<A> {
    if (!this.virtual) return await invoke();
    return observe ? await this.controller._observeVirtual(name, invoke) : await this.controller._runVirtual(name, invoke);
  }

  async advance(ms: number): Promise<void> {
    if (!this.virtual) throw new Error('env.advance needs a local host with clock: "virtual"');
    await this.controller.advanceMs(ms);
  }

  async quiet(): Promise<void> {
    await this.controller._drainAsyncGate();
  }

  nextTimerNs(): bigint | null {
    if (!this.virtual) return null;
    let due: bigint | null = null;
    for (const timer of this.controller.pendingTimers()) {
      const at = BigInt(timer.dueMs) * 1_000_000n;
      if (due === null || at < due) due = at;
    }
    return due;
  }

  nowNs(): bigint | undefined {
    return this.virtual ? this.controller.nowNs() : undefined;
  }

  calls(): readonly OpenCall[] {
    return this.controller._openCalls();
  }

  teardown(): void {}
}

/** The reply a step's action produced: the first send's, or null when the act sent nothing. */
function actionReply(replies: readonly { readonly sent: { readonly action: unknown }; readonly reply: unknown }[], action: unknown): unknown {
  const match = replies.find((r) => r.sent.action === action);
  if (match !== undefined) return match.reply;
  return replies.length === 0 ? null : replies[0]!.reply;
}

export async function openTest<A = unknown, S = undefined, H extends HostMap = HostMap>(
  controller: HostControllerBridge,
  test: Test<A, S, H>,
  opts: OpenTestOptions = {},
): Promise<DstTestSession<A, S>> {
  const mode = clockMode(test.hosts);
  const trial = opts.trial ?? 0;
  if (!Number.isInteger(trial) || trial < 0) {
    throw new RangeError("openTest: trial " + String(trial) + " must be a non-negative integer");
  }

  const seed = trial === 0 ? controller.seed : fnv1a64(controller.seed + "\0trial:" + trial);
  let dataDir = controller.dataDir;
  if (trial > 0 && controller.dataDir !== "") {
    dataDir = path.join(controller.dataDir, "trial-" + trial);
    withoutGate(() => {
      fs.mkdirSync(dataDir, { recursive: true });
    });
  }

  const bugName = resolveBugName(test, opts.bug);
  const executor = new DstLocalExecutor(controller, mode === "virtual");
  const local = new LocalTrial(test, {
    seed,
    ...(bugName === undefined ? {} : { bug: bugName }),
    services: { ...opts.services },
    dataDir,
    nowNs: controller.nowNs(),
    executor,
  });

  let closed = false;
  let closePromise: Promise<void> | null = null;
  let unregisterCleanup: (() => void) | null = null;

  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closed = true;
    unregisterCleanup?.();
    unregisterCleanup = null;
    closePromise = local.close();
    return closePromise;
  };

  const ensureOpen = () => {
    if (closed) throw new Error("openTest: session is already closed");
  };

  const stepOptions = (db: Schedule | undefined, calls: number) => ({
    nowNs: controller.nowNs(),
    schedule: scheduleWithCalls(opts.schedule ?? controller.schedule, calls),
    db: scheduleWithCalls(db, calls),
    calls: controller._openCalls(),
  });

  try {
    await local.open();
  } catch (err) {
    await close().catch(() => {});
    throw err;
  }
  unregisterCleanup = controller._registerCleanup(() => close());

  const steps = (db?: Schedule) => ({
    async act(action: A, { deliver }: ActOptions = {}): Promise<unknown> {
      ensureOpen();
      const out = await local.act([action], stepOptions(db, 1));
      if (deliver !== undefined) await deliver();
      await local.settleAndObserve(controller.nowNs(), controller._openCalls());
      await local.reply(controller._openCalls(), controller.nowNs());
      await local.check(controller._openCalls(), controller.nowNs());
      return out.results[0] ?? actionReply(out.replies, action);
    },

    async round(actions: readonly A[]): Promise<unknown[]> {
      ensureOpen();
      if (actions.length === 0) return [];
      const out = await local.act(actions, stepOptions(db, actions.length));
      await local.settleAndObserve(controller.nowNs(), controller._openCalls());
      await local.reply(controller._openCalls(), controller.nowNs());
      await local.check(controller._openCalls(), controller.nowNs());
      return [...out.results];
    },
  });

  return {
    ...steps(),
    withDbSchedule: steps,

    async check(): Promise<void> {
      ensureOpen();
      await local.settleAndObserve(controller.nowNs(), controller._openCalls());
      await local.reply(controller._openCalls(), controller.nowNs());
      await local.check(controller._openCalls(), controller.nowNs());
    },

    async observe(): Promise<unknown> {
      ensureOpen();
      return await local.settleAndObserve(controller.nowNs(), controller._openCalls());
    },

    get snapshots(): Readonly<Record<string, unknown>> {
      return local.snapshotValues();
    },

    get state(): S {
      return local.stateValue as S;
    },

    get calls(): readonly OpenCall[] {
      return controller._openCalls();
    },

    close,
  };
}

export { TestFailure };
