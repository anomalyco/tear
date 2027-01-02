/**
 * The `builtins()` runtime adapter (plan §14.4): for plain apps, the patched globals of §8, a
 * virtual timer queue per node, and a drain of microtasks, zero-delay timers and `MessageChannel`
 * tasks for quiet. It makes no task-order choices: JavaScript's own microtask order is
 * deterministic for the same inputs, so the runtime stream is always empty.
 */
// Import from the contract, not the system barrel: the barrel also re-exports the Effect-facing
// types, and host/db must not pull an optional peer's declarations into its type graph.
import type { Ran, RuntimeAdapter, RuntimeQuiet, Schedule, ScheduleLog, VirtualClock } from "../system/contract.ts";
import { emptyLog } from "../system/protocol.ts";
import { raw, rawMacrotask } from "../system/raw.ts";
import { isRing1Active, tearShm } from "../system/tear-shm.ts";
import { addTearListener, removeTearListener } from "../system/tear-listener.ts";
import { type Escape, clearStateForHandler, clearStateForOwner, opLabel } from "../system/hooks.ts";
import { AsyncBoundaryScheduler, type SavedScheduleState } from "./async-boundary.ts";
import { type ActiveNode, TearTimer, type TimerKind, active, enter, installGlobals, uninstallGlobals } from "./globals.ts";
import { SplitMix64, type V7State, newV7State, nodeRandom, uuidV4, uuidV7Bytes } from "./random.ts";

const MS = 1_000_000n;
const MAX_U64_NS = (1n << 64n) - 1n;
const clampU64Ns = (ns: bigint): bigint => (ns > MAX_U64_NS ? MAX_U64_NS : ns);
const TIMEOUT_MAX_MS = 2_147_483_647;

/**
 * Module-level monotonic timer id counter. Never reset between trials, tests, or
 * `dst.configure()` calls so a stale numeric id kept from an earlier trial never clears a new timer.
 */
let globalNextTimerId = 1;

export interface BuiltinsOptions {
  /**
   * Macrotask rounds with nothing to run before a node counts as quiet (default 2). Each round
   * lets every settled promise chain finish; a second one lets runtime-internal work that takes
   * one extra event-loop tick (a body read inside Bun) land too.
   */
  quietRounds?: number;
  /** Turns of draining after which a node that never goes quiet fails (default 10 000). */
  maxRounds?: number;
  /**
   * When true, runs a coalesced `rawMacrotask()` pump outside `drain`/`settle`/`advance` to step
   * `asyncGate` ready ops and fire due `"immediate"`/`"macrotask"` timers without advancing
   * virtual time (used by `@tear/host/dst` for direct `async` test bodies). Default false.
   */
  ambientPump?: boolean;
}

export interface Timer {
  readonly id: number;
  /** Registration order: ties at one due time fire in it. */
  seq: number;
  dueNs: bigint;
  readonly delayNs: bigint;
  readonly repeat: boolean;
  readonly kind: TimerKind;
  readonly label: string;
  /** `null` once cleared: a held handle keeps nothing alive, and `refresh()` never starts it again. */
  fn: (() => void) | null;
  readonly queue: object | null;
  /** Counts toward `nextTimerNs` (`unref()` clears it). */
  refd: boolean;
}

/** One name's random draws in a trial, with the UUIDv7 sequence drawn from them. */
interface RandomStream {
  readonly rng: SplitMix64;
  readonly v7: V7State;
}

class NodeRuntime implements ActiveNode {
  readonly mode = "patch" as const;
  readonly timers = new Map<number, Timer>();
  /** Local OS I/O in flight (`node:fs`, `Bun.file`, `crypto.subtle`, …): drained before quiet. */
  readonly local = new Set<Promise<unknown>>();
  /** Pre-execution async boundary scheduler: active only when `--schedule` is set on `runtime:<node>`. */
  readonly asyncGate = new AsyncBoundaryScheduler();
  /** Errors thrown by timer callbacks or left unhandled, in order: they fail the request. */
  failures: unknown[] = [];
  /** While catching up: the due time of the timer firing, which is what the node reads as now. */
  cursorNs: bigint | null = null;
  /** The timer whose callback is running: a one-shot has left `timers`, but can still be cleared by id. */
  private firing: Timer | null = null;
  /**
   * Clock moves in progress or queued (`clock: "virtual"`'s `advanceMs`): the drain waits for
   * them, firing nothing.
   */
  advancing = 0;
  /** Active `drain`/`settle` loops on this node: ambient pump yields while non-zero. */
  draining = 0;
  /** Whether a coalesced ambient `rawMacrotask()` pump is already queued. */
  private pumpScheduled = false;
  /** In-flight ambient pump step promise, preventing overlapping `stepNext()` re-entrancy. */
  pumpRunning: Promise<void> | null = null;
  /** The last clock move queued: the next one starts once it's done, so moves never overlap. */
  moves: Promise<void> = Promise.resolve();
  /**
   * Rejections reported unhandled, by promise: one handled later (`rejectionHandled`, an
   * `await` that reached it) is dropped; one still unhandled once the node is quiet fails the
   * request.
   */
  readonly rejections = new Map<Promise<unknown>, unknown>();
  private advanceWaiters: (() => void)[] = [];
  private dueWaiters: (() => void)[] = [];
  /** The random stream the node draws from now, and each one it has drawn from, by name. */
  private stream: RandomStream;
  private readonly streams = new Map<string, RandomStream>();

  readonly runtime: BuiltinsRuntime;
  readonly name: string;
  private readonly seed: bigint;

  constructor(
    runtime: BuiltinsRuntime,
    name: string,
    seed: bigint,
    generation = 0,
  ) {
    this.runtime = runtime;
    this.name = name;
    this.seed = seed;
    // A node rebuilt after a purge draws a stream of its own, so its UUIDs never repeat the
    // purged one's; the generation count resets with the trial, so a trial still replays.
    const base = nodeRandom(seed, name);
    const rng = generation === 0 ? base : new SplitMix64(new SplitMix64(base.next() ^ BigInt(generation)).next());
    this.stream = { rng, v7: newV7State() };
    this.streams.set(name, this.stream);
  }

  drawAs(name: string): void {
    let stream = this.streams.get(name);
    if (stream === undefined) {
      stream = { rng: nodeRandom(this.seed, name), v7: newV7State() };
      this.streams.set(name, stream);
    }
    this.stream = stream;
  }

  /** Resolves once no clock move is in progress or queued. */
  movesDone(): Promise<void> {
    if (this.advancing === 0) return Promise.resolve();
    return new Promise((resolve) => this.advanceWaiters.push(resolve));
  }

  endMove(): void {
    if (--this.advancing > 0) return;
    for (const resolve of this.advanceWaiters.splice(0)) resolve();
    if (this.hasAmbientWork()) this.scheduleAmbientPump();
  }

  /** Moves the rejections still unhandled into `failures`, in the order they were reported. */
  flushRejections(): void {
    for (const reason of this.rejections.values()) this.failures.push(reason);
    this.rejections.clear();
  }

  get originNs(): bigint {
    return this.runtime.originNs;
  }

  get owner(): object {
    return this.runtime;
  }

  get node(): string {
    return this.name;
  }

  /** A patching handler never escapes. */
  escape(_e: Escape): void {}

  onMicrotaskError(err: unknown): void {
    this.failures.push(err);
  }

  notifyDue(): void {
    if (this.dueWaiters.length === 0) return;
    for (const resolve of this.dueWaiters.splice(0)) resolve();
  }

  waitDue(): { promise: Promise<void>; cancel: () => void } {
    let resolver!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolver = resolve;
      this.dueWaiters.push(resolve);
    });
    const cancel = () => {
      const idx = this.dueWaiters.indexOf(resolver);
      if (idx !== -1) this.dueWaiters.splice(idx, 1);
    };
    return { promise, cancel };
  }

  localIo(work: Promise<unknown>): void {
    const tracked = work.then(
      () => {},
      () => {},
    );
    this.local.add(tracked);
    void tracked.then(() => {
      this.local.delete(tracked);
      this.notifyDue();
    });
  }

  gateAsync<T>(label: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const p = this.asyncGate.enqueue(label, run, (w) => this.localIo(w), signal);
    if (this.asyncGate.hasReadyOps()) {
      this.notifyDue();
      this.scheduleAmbientPump();
    }
    return p;
  }

  /** Earliest due `"immediate"` or `"macrotask"` timer at `now` (never fires timeouts/intervals). */
  dueImmediateOrMacrotask(now: bigint): Timer | null {
    let minDue: bigint | null = null;
    for (const t of this.timers.values()) {
      if ((t.kind !== "immediate" && t.kind !== "macrotask") || t.dueNs > now) continue;
      if (minDue === null || t.dueNs < minDue) minDue = t.dueNs;
    }
    if (minDue === null) return null;
    const batch: Timer[] = [];
    for (const t of this.timers.values()) {
      if ((t.kind === "immediate" || t.kind === "macrotask") && t.dueNs === minDue) batch.push(t);
    }
    return this.pickDue(batch);
  }

  private pickDue(batch: Timer[]): Timer {
    batch.sort((a, b) => a.seq - b.seq);
    if (batch.length === 1 || !this.asyncGate.enabled) return batch[0]!;
    const queues = new Set<object>();
    const refs = batch
      .filter((t) => t.queue === null || (!queues.has(t.queue) && queues.add(t.queue)))
      .map((t) => ({ id: `tm:${String(t.seq).padStart(8, "0")}`, label: t.label, timer: t }));
    return this.asyncGate.pickEqualTimer(refs).timer;
  }

  hasAmbientWork(): boolean {
    return this.asyncGate.hasReadyOps() || this.dueImmediateOrMacrotask(this.nowNs()) !== null;
  }

  /** Coalesced `rawMacrotask()` pump for direct async test bodies outside `drain`/`settle`. */
  scheduleAmbientPump(): void {
    if (!this.runtime.ambientPump || this.pumpScheduled || this.pumpRunning !== null || this.draining > 0 || this.advancing > 0) return;
    this.pumpScheduled = true;
    void rawMacrotask().then(() => this.runAmbientPump());
  }

  private async runAmbientPump(): Promise<void> {
    this.pumpScheduled = false;
    if (this.pumpRunning !== null || !this.runtime.isInstalled || active() !== this || this.draining > 0 || this.advancing > 0) return;
    let done!: () => void;
    this.pumpRunning = new Promise<void>((r) => (done = r));
    try {
      if (this.asyncGate.hasReadyOps()) {
        await this.asyncGate.stepNext();
      } else if (!this.asyncGate.enabled) {
        // Match Node's check-phase FIFO batching: drain all immediates/macrotasks queued before
        // this turn so they do not race with libuv threadpool completions across poll phases.
        let maxSeq = -1;
        const now = this.nowNs();
        for (const t of this.timers.values()) {
          if ((t.kind === "immediate" || t.kind === "macrotask") && t.dueNs <= now && t.seq > maxSeq) {
            maxSeq = t.seq;
          }
        }
        if (maxSeq === -1) return;
        for (let i = 0; i < 1024; i++) {
          if (!this.runtime.isInstalled || active() !== this || this.draining > 0 || this.advancing > 0) break;
          const t = this.dueImmediateOrMacrotask(this.nowNs());
          if (t === null || t.seq > maxSeq) break;
          this.fire(t);
        }
      } else {
        const t = this.dueImmediateOrMacrotask(this.nowNs());
        if (t !== null) this.fire(t);
        else return;
      }
    } finally {
      this.pumpRunning = null;
      done();
    }
    if (!this.runtime.isInstalled || active() !== this || this.draining > 0 || this.advancing > 0) return;
    if (this.hasAmbientWork()) {
      this.scheduleAmbientPump();
    }
  }

  hasRef(id: number): boolean {
    return this.timers.get(id)?.refd ?? false;
  }

  nowNs(): bigint {
    return this.cursorNs ?? this.runtime.clockNow();
  }

  timer(
    kind: TimerKind,
    fn: () => void,
    delayMs: number,
    repeat: boolean,
    queue: object | null = kind === "immediate" ? this.timers : null,
  ): TearTimer {
    let delayNs: bigint;
    if (kind === "abort-timeout") {
      // AbortSignal.timeout takes WebIDL [EnforceRange] unsigned long long (not setTimeout's 32-bit clamp).
      const ms = Number.isFinite(delayMs) && delayMs > 0 ? Math.trunc(delayMs) : 0;
      delayNs = BigInt(ms) * MS;
    } else {
      // Node/Bun 32-bit signed timeout clamp: delays > 2^31 - 1 ms (or +Infinity) clamp to 1 ms,
      // avoiding nextTimerNs u64 overflow on e.g. setTimeout(fn, 1e21).
      const ms = !Number.isFinite(delayMs) ? (delayMs > 0 ? 1 : 0) : delayMs > TIMEOUT_MAX_MS ? 1 : delayMs > 0 ? delayMs : 0;
      delayNs = BigInt(Math.round(ms * 1e6));
    }
    const id = this.runtime.nextTimerId();
    // An interval of 0 would refire forever within one turn; like Node and Bun, it's clamped to
    // 1 ms, first tick included.
    const period = repeat && delayNs === 0n ? MS : delayNs;
    const now = this.nowNs();
    const dueNs = clampU64Ns(now + (repeat ? period : delayNs));
    const t: Timer = { id, seq: id, dueNs, delayNs: period, repeat, kind, label: opLabel(`timer:${kind}`), fn, queue, refd: true };
    this.timers.set(id, t);
    this.runtime.owner.set(id, this);
    if (dueNs <= now) {
      this.notifyDue();
      if (kind === "immediate" || kind === "macrotask") this.scheduleAmbientPump();
    }
    return new TearTimer(t, this);
  }

  clear(handle: unknown): boolean {
    const id = typeof handle === "number" ? handle : handle instanceof TearTimer ? handle.id : null;
    if (id === null) return false;
    if (this.firing?.id === id) {
      this.close(this.firing);
      return true;
    }
    const owner = this.runtime.owner.get(id);
    if (owner === undefined) return false;
    owner.clearId(id);
    return true;
  }

  clearId(id: number): void {
    const t = this.timers.get(id);
    if (t !== undefined) this.close(t);
  }

  close(t: Timer): void {
    t.fn = null;
    this.drop(t.id);
  }

  private drop(id: number): void {
    this.timers.delete(id);
    this.runtime.owner.delete(id);
  }

  /** Starts `t` over, one that fired included, as Node and Bun do. Not after its node or trial ended. */
  refresh(t: Timer): void {
    if (t.fn === null || this.runtime.nodes.get(this.name) !== this) return;
    this.timers.set(t.id, t);
    this.runtime.owner.set(t.id, this);
    const now = this.nowNs();
    // Never 0: a 0 ms timer that refreshes itself would refire forever within one turn.
    t.dueNs = clampU64Ns(now + (t.delayNs || MS));
    t.seq = this.runtime.nextTimerId();
    if (t.dueNs <= now) this.notifyDue();
  }

  random(): number {
    return this.stream.rng.float();
  }

  fill(bytes: Uint8Array): void {
    this.stream.rng.fill(bytes);
  }

  uuid() {
    return uuidV4(this.stream.rng);
  }

  uuidV7(unixMs: number): Uint8Array {
    return uuidV7Bytes(this.stream.rng, unixMs, this.stream.v7);
  }

  /**
   * The earliest timer due at or before `limit`: by due time, then registration order (or picked
   * via `AsyncBoundaryScheduler` among equal-deadline timers when `--schedule` is active). With
   * `fromId`, only timers registered since (an observation fires none it didn't set itself).
   */
  due(limit: bigint, fromId = 0): Timer | null {
    let minDue: bigint | null = null;
    for (const t of this.timers.values()) {
      if (t.dueNs > limit || t.id < fromId) continue;
      if (minDue === null || t.dueNs < minDue) minDue = t.dueNs;
    }
    if (minDue === null) return null;
    const batch: Timer[] = [];
    for (const t of this.timers.values()) {
      if (t.dueNs === minDue && t.id >= fromId) batch.push(t);
    }
    return this.pickDue(batch);
  }

  /** Whether {@link due} would find a timer: unlike it, picks none and records no decision. */
  hasDue(limit: bigint): boolean {
    for (const t of this.timers.values()) if (t.dueNs <= limit) return true;
    return false;
  }

  /** The earliest ref'd timer: an unref'd one never makes tear move time by itself. */
  next(): bigint | null {
    let next: bigint | null = null;
    for (const t of this.timers.values()) if (t.refd && (next === null || t.dueNs < next)) next = t.dueNs;
    return next;
  }

  /**
   * Whether a ref'd timer is due at `now`. An unref'd one never keeps the node busy: tear may move
   * time past it without a `timers` turn, and it fires at the node's next `act` or turn.
   */
  dueAt(now: bigint): boolean {
    for (const t of this.timers.values()) if (t.refd && t.dueNs <= now) return true;
    return false;
  }

  fire(t: Timer): void {
    if (t.repeat) {
      t.dueNs = clampU64Ns(t.dueNs + t.delayNs);
      t.seq = this.runtime.nextTimerId();
    } else {
      this.drop(t.id);
    }
    // A callback can move the clock, which fires other timers inside it.
    const outer = this.firing;
    this.firing = t;
    try {
      t.fn?.();
    } catch (err) {
      this.failures.push(err);
    } finally {
      this.firing = outer;
    }
  }
}

/** Errors an app can leave unhandled, because the platform being simulated carries on after them. */
export const harmlessRejections = new WeakSet<object>();

/**
 * Whether an app can leave `reason` unhandled: one of `harmlessRejections`, or an `AggregateError`
 * (`Promise.any`'s) of nothing else. An empty one is the app's own mistake, from `Promise.any([])`.
 * `parents` are the ones `reason` is in, as an `AggregateError` can hold itself.
 */
export function isHarmlessRejection(reason: unknown, parents: readonly unknown[] = []): boolean {
  if (harmlessRejections.has(reason as object)) return true;
  if (!(reason instanceof AggregateError) || parents.includes(reason)) return false;
  const { errors } = reason;
  return Array.isArray(errors) && errors.length > 0 && errors.every((err) => isHarmlessRejection(err, [...parents, reason]));
}

/**
 * Patches the globals onto tear's clock and a seeded random stream per node, and runs each
 * invocation until the node is quiet: due timers fire in due-then-registration order, and
 * microtasks, zero-delay timers, `setImmediate` and `MessageChannel` messages drain within the
 * turn. Timers further out stay queued and are reported as `nextTimerNs`; tear fires them with a
 * `timers` turn when time flows to them.
 */
export class BuiltinsRuntime implements RuntimeAdapter {
  readonly kind = "builtins" as const;
  /** Where `performance.now()` counts from: the clock at `install` (the trial's open). */
  originNs = 0n;
  /** Timer ids to the node holding them. */
  readonly owner = new Map<number, NodeRuntime>();
  private clock: VirtualClock | null = null;
  private seed = 0n;
  private installed = false;
  readonly nodes = new Map<string, NodeRuntime>();

  /** Purges per node this trial: a node rebuilt after one seeds its random stream with the count. */
  private readonly generations = new Map<string, number>();
  private current: NodeRuntime | null = null;
  private readonly quietRounds: number;
  readonly maxRounds: number;
  readonly ambientPump: boolean;
  /**
   * Every installed runtime listens; only the one whose node is running records the rejection
   * (on the node whose request it is, when a clock move runs another node's timers),
   * so a sibling runtime in the same process (two hosts in one test) is never blamed.
   */
  private readonly onUnhandled = (reason: unknown, promise: Promise<unknown>) => {
    if (this.current === null || active()?.owner !== this || isHarmlessRejection(reason)) return;
    this.current.rejections.set(promise, reason);
  };
  /** A rejection handled after it was reported (`try { await slow; await fast } catch`) fails nothing. */
  private readonly onHandled = (promise: Promise<unknown>) => {
    for (const n of this.nodes.values()) n.rejections.delete(promise);
  };

  constructor(opts: BuiltinsOptions = {}) {
    this.quietRounds = Math.max(1, opts.quietRounds ?? 2);
    this.maxRounds = opts.maxRounds ?? 10_000;
    this.ambientPump = opts.ambientPump ?? false;
  }

  install(seed: bigint, clock: VirtualClock): void {
    this.seed = seed;
    this.clock = clock;
    this.originNs = clock.nowNs();
    clearStateForOwner(this);
    this.nodes.clear();
    this.owner.clear();
    this.generations.clear();
    this.current = null;
    // A node of the last trial mustn't stay the one the patched globals serve.
    if (active()?.owner === this) enter(null);
    if (!this.installed) {
      this.installed = true;
      installGlobals(this);
      addTearListener("unhandledRejection", this.onUnhandled);
      addTearListener("rejectionHandled", this.onHandled);
    }
  }

  /** Restores the globals (once no other runtime holds them) and drops every node's timers. */
  uninstall(): void {
    if (!this.installed) return;
    this.installed = false;
    removeTearListener("unhandledRejection", this.onUnhandled);
    removeTearListener("rejectionHandled", this.onHandled);
    clearStateForOwner(this);
    uninstallGlobals(this);
    this.nodes.clear();
    this.owner.clear();
    this.generations.clear();
    this.current = null;
  }

  get isInstalled(): boolean {
    return this.installed;
  }

  clockNow(): bigint {
    if (this.clock === null) throw new Error("builtins(): the runtime isn't installed");
    return this.clock.nowNs();
  }

  nextTimerId(): number {
    return globalNextTimerId++;
  }

  private node(name: string): NodeRuntime {
    let n = this.nodes.get(name);
    if (n === undefined) {
      n = new NodeRuntime(this, name, this.seed, this.generations.get(name) ?? 0);
      this.nodes.set(name, n);
    }
    return n;
  }

  /**
   * Makes `node` the one the patched globals serve, without running anything: for a platform
   * calling app code outside `run` (it shouldn't need to; `run` does this).
   */
  enter(node: string): void {
    if (!this.installed) throw new Error("builtins(): the runtime isn't installed");
    this.current = this.node(node);
    enter(this.current);
  }

  /**
   * Makes `node` draw from the random stream a node called `name` would have, from where that
   * stream was left: for several hosts sharing one node.
   */
  drawAs(node: string, name: string): void {
    this.node(node).drawAs(name);
  }

  begin(node: string, schedule: Schedule | undefined): void {
    this.node(node).asyncGate.begin(schedule);
  }

  pushSchedule(node: string, schedule: Schedule): SavedScheduleState {
    return this.node(node).asyncGate.pushSchedule(schedule);
  }

  restoreSchedule(node: string, saved: SavedScheduleState): void {
    this.node(node).asyncGate.restoreSchedule(saved);
  }

  /** Whether a clock move (`advance` / `serialize`) is currently in flight or queued on `node`. */
  isAdvancing(node: string): boolean {
    return (this.nodes.get(node)?.advancing ?? 0) > 0;
  }

  async run<A>(node: string, invoke: () => A | Promise<A>, nowNs: bigint): Promise<Ran<A>> {
    this.enter(node);
    const n = this.current!;
    // A rejection reported after the node's last request went quiet fails this one: it's never
    // dropped, and never keeps the node from being quiet.
    n.flushRejections();
    if (n.failures.length > 0) throw this.takeFailure(n);
    await this.catchUp(n, nowNs);
    if (n.failures.length > 0) throw this.takeFailure(n);
    type State = { done: false } | { done: true; ok: true; value: A } | { done: true; ok: false; error: unknown };
    const holder: { state: State } = { state: { done: false } };
    let result: Promise<A>;
    try {
      result = Promise.resolve(invoke());
    } catch (err) {
      result = Promise.reject(err);
    }
    result.then(
      (value) => {
        holder.state = { done: true, ok: true, value };
      },
      (error: unknown) => {
        holder.state = { done: true, ok: false, error };
      },
    );
    await this.drain(n);
    const s = holder.state;
    if (n.failures.length > 0) {
      const first = this.takeFailure(n);
      throw s.done && !s.ok ? s.error : first;
    }
    if (s.done && !s.ok) throw s.error;
    if (!s.done) return { done: false, result };
    return { done: true, value: s.value };
  }

  private takeFailure(n: NodeRuntime): unknown {
    const first = n.failures[0];
    n.failures = [];
    n.rejections.clear();
    return first;
  }

  /**
   * Fires every timer due up to `target`, each reading its own due time as now. Stops at the
   * first timer that fails (the request fails with it), and fails clearly past `maxRounds`.
   */
  private async catchUp(n: NodeRuntime, target: bigint): Promise<void> {
    try {
      for (let i = 0; n.hasDue(target); i++) {
        await this.fireAndSettle(n, () => {
          const t = n.due(target);
          if (t === null) return false;
          if (i >= this.maxRounds) {
            throw new Error(`builtins(): node ${n.name} fired ${this.maxRounds} timers catching up to ${target} and still has more due`);
          }
          n.cursorNs = t.dueNs;
          tearShm()?.writeRealtimeNs(t.dueNs);
          n.fire(t);
          return true;
        });
        if (n.failures.length > 0) return;
      }
    } finally {
      n.cursorNs = null;
      tearShm()?.writeRealtimeNs(target);
    }
  }

  /**
   * Fires a timer with `fireNext`, then lets every settled promise chain finish (and anything they
   * schedule at once), local I/O included. With `budget`, counts the timers it fires after that one
   * and stops past its `max`.
   *
   * `fireNext` runs in a native turn of its own, as in `pollDue`. Microtasks already queued run
   * before it and can clear or put off a timer, so it picks the timer itself, and returns false
   * when none is due any more.
   */
  private async fireAndSettle(n: NodeRuntime, fireNext: () => boolean, budget?: { fired: number; max: number }): Promise<void> {
    n.draining++;
    try {
      if (!(await rawMacrotask(() => n.failures.length === 0 && fireNext()))) return;
      for (let i = 0; i < this.maxRounds; i++) {
        const fired = await this.pollDue(n, 0, false, budget);
        if (fired) continue;
        if (n.failures.length > 0) return;
        if (n.asyncGate.hasReadyOps()) {
          await n.asyncGate.stepNext();
          continue;
        }
        if (n.local.size > 0) {
          const wake = n.waitDue();
          try {
            await Promise.race([...n.local, wake.promise]);
          } finally {
            wake.cancel();
          }
          continue;
        }
        return;
      }
      throw new Error(`builtins(): node ${n.name} didn't go quiet after ${this.maxRounds} rounds`);
    } finally {
      if (--n.draining === 0 && n.hasAmbientWork()) n.scheduleAmbientPump();
    }
  }

  /**
   * Runs an observation (`settle`): like {@link run}, but it catches nothing up, so a timer
   * already due (an unref'd one tear moved time past) stays for the node's next `act` or turn;
   * only timers the observation itself sets drain.
   */
  async observe<A>(node: string, invoke: () => A | Promise<A>, _nowNs: bigint): Promise<Ran<A>> {
    this.enter(node);
    const n = this.current!;
    n.flushRejections();
    if (n.failures.length > 0) throw this.takeFailure(n);
    const fromId = globalNextTimerId;
    type State = { done: false } | { done: true; ok: true; value: A } | { done: true; ok: false; error: unknown };
    const holder: { state: State } = { state: { done: false } };
    let result: Promise<A>;
    try {
      result = Promise.resolve(invoke());
    } catch (err) {
      result = Promise.reject(err);
    }
    result.then(
      (value) => void (holder.state = { done: true, ok: true, value }),
      (error: unknown) => void (holder.state = { done: true, ok: false, error }),
    );
    await this.drain(n, fromId);
    const s = holder.state;
    if (n.failures.length > 0) {
      const first = this.takeFailure(n);
      throw s.done && !s.ok ? s.error : first;
    }
    if (s.done && !s.ok) throw s.error;
    if (!s.done) return { done: false, result };
    return { done: true, value: s.value };
  }

  private async drain(n: NodeRuntime, fromId = 0): Promise<void> {
    n.draining++;
    try {
      await this.drainLoop(n, fromId);
    } finally {
      if (--n.draining === 0 && n.hasAmbientWork()) n.scheduleAmbientPump();
    }
  }

  private async pollDue(n: NodeRuntime, fromId: number, skipAdvancing: boolean, budget?: { fired: number; max: number }): Promise<boolean> {
    return rawMacrotask(() => {
      if ((skipAdvancing && n.advancing > 0) || n.failures.length > 0 || n.asyncGate.hasReadyOps()) return false;
      const t = n.due(n.nowNs(), fromId);
      if (t === null) return false;
      if (budget !== undefined) {
        if (budget.fired >= budget.max) throw new Error(`builtins(): node ${n.name} fired ${budget.fired} timers and still has more due`);
        budget.fired++;
      }
      // The callback runs inside the native turn. After await, promises it queues would drain
      // ahead of process.nextTick; adding another setImmediate would add a poll.
      n.fire(t);
      return true;
    });
  }

  private async drainLoop(n: NodeRuntime, fromId = 0): Promise<void> {
    let empty = 0;
    for (let i = 0; i < this.maxRounds; ) {
      if (n.advancing > 0) {
        // The app moves the clock itself: the move fires the timers, takes what they throw (it
        // rejects the move with it), and paces itself, so wait for it without counting rounds.
        empty = 0;
        await n.movesDone();
      }
      const fired = await this.pollDue(n, fromId, true);
      if (!fired && n.advancing > 0) continue;
      i++;
      if (fired) {
        empty = 0;
        continue;
      }
      if (n.failures.length > 0) return;
      if (n.asyncGate.hasReadyOps()) {
        empty = 0;
        await n.asyncGate.stepNext();
        continue;
      }
      if (n.local.size > 0) {
        // Local file I/O completes on a thread pool in real time: race it against due timers /
        // asyncGate ops so a tracked promise whose internals depend on setImmediate/setTimeout(0)
        // (e.g. FileHandle.readableWebStream(), Node Dir[Symbol.asyncIterator]) never deadlocks.
        empty = 0;
        const wake = n.waitDue();
        try {
          await Promise.race([...n.local, wake.promise]);
        } finally {
          wake.cancel();
        }
        continue;
      }
      if (++empty < this.quietRounds) continue;
      // Quiet: a rejection nobody handled by now fails the request.
      n.flushRejections();
      return;
    }
    throw new Error(`builtins(): node ${n.name} didn't go quiet after ${this.maxRounds} rounds`);
  }

  /**
   * Runs `move` once every clock move queued on `node` before it is done, so two moves started
   * in one tick (a concurrent step's acts) never interleave. The drain counts it as moving from
   * the call on.
   */
  serialize<A>(node: string, move: () => Promise<A>): Promise<A> {
    if (!this.installed) return Promise.reject(new Error("builtins(): the runtime isn't installed"));
    const n = this.node(node);
    n.advancing++;
    const before = n.moves;
    let done!: () => void;
    n.moves = new Promise<void>((resolve) => (done = resolve));
    return (async () => {
      try {
        await before;
        return await move();
      } finally {
        done();
        n.endMove();
      }
    })();
  }

  /**
   * Moves `node`'s time to `target` from inside the app (`clock: "virtual"`): fires every timer
   * due by then, in due-then-registration order, each reading its own due time as now
   * (`onFire(dueNs)` hears each before it runs, so the trial's clock can follow), and lets what
   * each one starts finish before the next. A drain running meanwhile waits for it. Resolves with
   * how many timers fired (0 ms timers they set included); rejects with the error of a timer
   * that threw, or once more than `maxTimers` fired, leaving later timers unfired.
   * The patched globals serve `node` meanwhile, whichever node's request moves the clock.
   */
  async advance(node: string, target: bigint, opts: { onFire?: (dueNs: bigint) => void; maxTimers?: number } = {}): Promise<number> {
    if (!this.installed) throw new Error("builtins(): the runtime isn't installed");
    const n = this.node(node);
    const budget = { fired: 0, max: opts.maxTimers ?? Infinity };
    n.advancing++;
    const previous = n.cursorNs;
    // The move's own failures: what it throws is its timers', never one the request had already
    // (an earlier timer's), and catching it leaves the request's rejections to fail it.
    const outer = n.failures;
    n.failures = [];
    const resume = active();
    const current = this.current;
    enter(n);
    try {
      while (n.hasDue(target)) {
        await this.fireAndSettle(
          n,
          () => {
            const t = n.due(target);
            if (t === null) return false;
            if (budget.fired >= budget.max || budget.fired >= this.maxRounds) {
              throw new Error(`builtins(): node ${n.name} fired ${budget.fired} timers moving to ${target} and still has more due`);
            }
            const at = previous !== null && previous > t.dueNs ? previous : t.dueNs;
            n.cursorNs = at;
            tearShm()?.writeRealtimeNs(at);
            opts.onFire?.(at);
            budget.fired++;
            n.fire(t);
            return true;
          },
          budget,
        );
        if (n.failures.length > 0) throw n.failures[0];
      }
      return budget.fired;
    } finally {
      n.failures = outer;
      n.cursorNs = previous;
      tearShm()?.writeRealtimeNs(previous ?? target);
      if (active() === n) {
        if (this.current === current) enter(resume);
        else if (this.current === null) enter(resume === current ? null : resume);
      }
      n.endMove();
    }
  }

  quiet(node: string): RuntimeQuiet {
    const n = this.nodes.get(node);
    if (n === undefined || this.clock === null) return { idle: true, nextTimerNs: null };
    const next = n.next();
    return { idle: n.local.size === 0 && !n.asyncGate.hasReadyOps() && !n.dueAt(this.clock.nowNs()), nextTimerNs: next };
  }

  drainDecisions(node: string): ScheduleLog {
    const n = this.nodes.get(node);
    if (n === undefined) return emptyLog();
    return n.asyncGate.drainDecisions();
  }

  purge(node: string): void {
    const n = this.nodes.get(node);
    if (n === undefined) return;
    clearStateForHandler(n);
    n.asyncGate.clear();
    for (const t of n.timers.values()) n.close(t);
    this.nodes.delete(node);
    this.generations.set(node, (this.generations.get(node) ?? 0) + 1);
    n.rejections.clear();
    if (this.current === n) this.current = null;
    if (active() === n) enter(null);
  }

  /** Drains any ready ops queued in `node`'s `AsyncBoundaryScheduler`. */
  async drainAsyncGate(node: string): Promise<void> {
    const n = this.nodes.get(node);
    if (n === undefined) return;
    n.draining++;
    try {
      if (n.pumpRunning !== null) await n.pumpRunning;
      for (let i = 0; i < this.maxRounds && n.asyncGate.hasReadyOps(); i++) {
        await n.asyncGate.stepNext();
      }
    } finally {
      if (--n.draining === 0 && n.hasAmbientWork()) n.scheduleAmbientPump();
    }
  }

  /**
   * Waits for any in-flight local OS I/O (e.g. fire-and-forget async `crypto.generateKeyPair` /
   * `fsp.*` on the libuv threadpool) to finish, then flushes microtask + macrotask turns while
   * this node is still active so floating `unhandledRejection`s are attributed strictly to it.
   */
  async drainLocalIo(node: string, timeoutMs = 5000): Promise<void> {
    const n = this.nodes.get(node);
    if (n === undefined) return;
    const maxPasses = 64;
    const ring1 = isRing1Active();
    const deadline = ring1 ? Infinity : raw.dateNow() + timeoutMs;

    const pumpDue = () => {
      for (let i = 0; i < 64; i++) {
        const t = n.dueImmediateOrMacrotask(n.nowNs());
        if (t === null) break;
        n.fire(t);
      }
    };

    for (let pass = 0; pass < maxPasses; pass++) {
      if (n.pumpRunning !== null) await n.pumpRunning;
      if (n.asyncGate.hasReadyOps()) {
        await this.drainAsyncGate(node);
      }
      pumpDue();
      if (n.local.size === 0) {
        if (!n.asyncGate.hasReadyOps() && n.dueImmediateOrMacrotask(n.nowNs()) === null) break;
        continue;
      }

      if (ring1) {
        const batch = [...n.local];
        let batchDone = false;
        const allDone = Promise.allSettled(batch).then(() => {
          batchDone = true;
        });
        let madeProgress = false;
        for (let idle = 0; idle < 65536 && !batchDone; idle++) {
          const wake = n.waitDue();
          let woke = false;
          try {
            await Promise.race([
              allDone,
              wake.promise.then(() => {
                woke = true;
              }),
              rawMacrotask(),
            ]);
          } finally {
            wake.cancel();
          }
          if (batchDone || woke || n.asyncGate.hasReadyOps() || n.dueImmediateOrMacrotask(n.nowNs()) !== null) {
            madeProgress = true;
            break;
          }
        }
        if (n.asyncGate.hasReadyOps()) await this.drainAsyncGate(node);
        pumpDue();
        if (!madeProgress && !batchDone) break;
      } else {
        const remaining = deadline - raw.dateNow();
        if (remaining <= 0) break;
        const wake = n.waitDue();
        let timer: ReturnType<typeof raw.setTimeout> | undefined;
        let timedOut = false;
        try {
          await Promise.race([
            Promise.allSettled([...n.local]),
            wake.promise,
            new Promise<void>((resolve) => {
              timer = raw.setTimeout(() => {
                timedOut = true;
                resolve();
              }, remaining);
            }),
          ]);
        } finally {
          wake.cancel();
          if (timer !== undefined) raw.clearTimeout(timer);
        }
        if (n.asyncGate.hasReadyOps()) await this.drainAsyncGate(node);
        pumpDue();
        if (timedOut) break;
      }
    }

    await Promise.resolve();
    await rawMacrotask();
    await Promise.resolve();
    await rawMacrotask();
  }

  /** Flushes unhandled rejections and returns (clearing) the first recorded failure on `node`, if any. */
  takeNodeFailure(node: string): { hasFailure: true; error: unknown } | { hasFailure: false } {
    const n = this.nodes.get(node);
    if (n === undefined) return { hasFailure: false };
    n.flushRejections();
    if (n.failures.length > 0) return { hasFailure: true, error: this.takeFailure(n) };
    return { hasFailure: false };
  }

  /** Local I/O operations the node has in flight (for tests and diagnostics). */
  pendingLocalIo(node: string): number {
    return this.nodes.get(node)?.local.size ?? 0;
  }

  /** Sets Ring 1's clock to the time the running node reads, once a move over several nodes is done. */
  syncRealtime(): void {
    tearShm()?.writeRealtimeNs(this.current?.nowNs() ?? this.clockNow());
  }

  /** When the node's earliest timer is due, unref'd ones included. */
  earliestTimerNs(node: string): bigint | null {
    let earliest: bigint | null = null;
    for (const t of this.nodes.get(node)?.timers.values() ?? []) if (earliest === null || t.dueNs < earliest) earliest = t.dueNs;
    return earliest;
  }

  /** The node's pending timers, earliest first (for tests and diagnostics). */
  pendingTimers(node: string): { kind: TimerKind; dueNs: bigint; refd: boolean }[] {
    const n = this.nodes.get(node);
    if (n === undefined) return [];
    return [...n.timers.values()]
      .sort((a, b) => (a.dueNs < b.dueNs ? -1 : a.dueNs > b.dueNs ? 1 : a.seq - b.seq))
      .map((t) => ({ kind: t.kind, dueNs: t.dueNs, refd: t.refd }));
  }
}

/** The `builtins()` runtime adapter for plain apps (plan §14.4). */
export function builtins(opts: BuiltinsOptions = {}): BuiltinsRuntime {
  return new BuiltinsRuntime(opts);
}

export { raw };
