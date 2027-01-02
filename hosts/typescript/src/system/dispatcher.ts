import { serveChannel } from "../index.ts";
import {
  type PlatformAdapter,
  type RuntimeAdapter,
  SystemFailure,
  type VirtualClock,
  createVirtualClock,
} from "./contract.ts";
import {
  type DoneEntry,
  type Message,
  type NodeInfo,
  ProtocolError,
  type ReplyFields,
  type ReplyOutcome,
  type StepSchedules,
  type ScheduleLog,
  type StreamDecisions,
  type SystemError,
  type SystemErrorKind,
  type SystemEvent,
  type SystemReply,
  type SystemRequest,
  FrameReassembler,
  decodeSystemRequest,
  emptyLog,
  encodeChunkedFrame,
  encodeSystemReply,
  unencodable,
} from "./protocol.ts";
import { raw, rawMacrotask } from "./raw.ts";
import { tearShm } from "./tear-shm.ts";
import { thrownMessage, thrownStack } from "./thrown.ts";

interface NodeState {
  readonly dynamic: boolean;
  evicted: boolean;
}

interface Collected {
  out: Message[];
  events: SystemEvent[];
  nodes: NodeInfo[];
}

/** A request failed with a protocol error kind; the reply still carries what the request did. */
class RequestFailed extends Error {
  readonly kind: SystemErrorKind;

  constructor(
    kind: SystemErrorKind,
    message: string,
  ) {
    super(message);
    this.kind = kind;
  }
}

const noDecisions = (): StreamDecisions => ({ platform: emptyLog(), runtime: emptyLog(), db: emptyLog() });

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** A failure tear made says only its message (and the stack of the app's error it reports); what the app threw, its type and where. */
function errorOf(err: unknown): SystemError {
  try {
    return readError(err);
  } catch {
    // A thrown value that defeats even `instanceof` (a revoked proxy) still fails the request.
    return { kind: "defect", message: thrownMessage(err) };
  }
}

function readError(err: unknown): SystemError {
  if (err instanceof RequestFailed) return { kind: err.kind, message: err.message };
  if (err instanceof SystemFailure) return withStack({ kind: err.kind, message: err.message }, thrownStack(err.cause));
  if (err instanceof ProtocolError) return { kind: "protocol", message: err.message };
  return withStack({ kind: "defect", message: thrownMessage(err) }, thrownStack(err));
}

function withStack(error: SystemError, stack: string | undefined): SystemError {
  return stack === undefined ? error : { ...error, stack };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/**
 * Lets every promise already settled finish its chain, however long: a macrotask turn (on the raw
 * primitives) runs only once the microtask queue is empty. Pending acts that settled during the
 * request then land in its `done`.
 */
async function drainSettled(): Promise<void> {
  await flushMicrotasks();
  await rawMacrotask();
}

/**
 * Speaks the system protocol (plan §7) against one platform adapter and one runtime adapter:
 * keeps the host's nodes (static and dynamic, live or evicted), moves the clock to each request's
 * `nowNs`, replies only when the node is quiet (`platform.quiet && runtime.quiet`), keeps
 * `settle` observe-only, tracks pending acts until their `done`, and on a failure still replies
 * with every message, event, decision and node the request produced.
 */
export class SystemHostDispatcher {
  private clock: VirtualClock | null = null;
  private readonly nodes = new Map<string, NodeState>();
  private readonly pending = new Map<number, string>();
  private done: DoneEntry[] = [];
  private trial = 0;
  private closeSeq = 0;
  private closing: Promise<void> | null = null;
  private pendingOpen: { readonly done: Promise<void>; resolved: boolean } | null = null;

  readonly platform: PlatformAdapter;
  readonly runtime: RuntimeAdapter;

  constructor(
    platform: PlatformAdapter,
    runtime: RuntimeAdapter,
  ) {
    this.platform = platform;
    this.runtime = runtime;
  }

  /** Whether a trial is open. */
  get isOpen(): boolean {
    return this.clock !== null;
  }

  /** The host's nodes and whether each was evicted. */
  nodeStates(): ReadonlyMap<string, Readonly<NodeState>> {
    return this.nodes;
  }

  /** Handles one request and builds its reply. Never throws: failures become `ok: false`. */
  async handle(id: number, request: SystemRequest): Promise<SystemReply> {
    const node = "node" in request ? request.node : null;
    const collected: Collected = { out: [], events: [], nodes: [] };
    // The node whose streams this request began (an act or turn past `enter`): only then does the
    // reply carry decisions, drained from both adapters.
    const streams: { node: string | null } = { node: null };
    const trackTrial = request.op !== "open" && request.op !== "close" && request.op !== "describe";
    const startTrial = this.trial;
    try {
      const outcome = await this.dispatch(id, request, collected, streams);
      if (trackTrial && this.trial !== startTrial) {
        return {
          id,
          ok: true,
          ...outcome,
          idle: true,
          out: [],
          nextTimerNs: null,
          timers: {},
          events: [],
          done: [],
          decisions: noDecisions(),
          nodes: [],
        };
      }
      return { id, ok: true, ...outcome, ...this.fields(node, collected, this.drainStreams(streams.node)) };
    } catch (err) {
      if (trackTrial && this.trial !== startTrial) {
        return {
          id,
          ok: false,
          error: errorOf(err),
          idle: true,
          out: [],
          nextTimerNs: null,
          timers: {},
          events: [],
          done: [],
          decisions: noDecisions(),
          nodes: [],
        };
      }
      const reply: SystemReply = { id, ok: false, error: errorOf(err), ...this.fields(node, collected, this.drainStreams(streams.node)) };
      // A failed open leaves no half-open trial behind: requests fail as not-open until the next open.
      if (request.op === "open" && this.clock !== null) {
        try {
          await this.endTrial();
        } catch {
          // The platform failed to close too; the trial is over regardless.
        }
      }
      return reply;
    }
  }

  /** A failure reply for a request that couldn't be decoded. */
  protocolFailure(id: number, message: string): SystemReply {
    return { id, ok: false, error: { kind: "protocol", message }, ...this.fields(null, { out: [], events: [], nodes: [] }, noDecisions()) };
  }

  private async dispatch(
    id: number,
    request: SystemRequest,
    collected: Collected,
    streams: { node: string | null },
  ): Promise<ReplyOutcome> {
    if (request.op === "describe") {
      // A system host has no tests of its own: its test runs in the driver process.
      return { result: { tests: [] } };
    }
    if (request.op === "open") {
      await this.open(request);
      return {};
    }
    if (request.op === "close") {
      this.closeSeq += 1;
      if (this.closing !== null) {
        await this.closing;
        return {};
      }
    }
    if (this.clock === null) {
      throw new RequestFailed("not-open", `${request.op} outside a trial: a trial starts with open`);
    }
    switch (request.op) {
      case "choices":
      case "check":
      case "reply":
        throw new RequestFailed("protocol", `a system host takes no ${request.op} requests: the test runs in the driver`);
      case "close":
        await this.endTrial();
        return {};
      case "act": {
        const trial = this.trial;
        this.enter(request.node, request.nowNs);
        streams.node = this.beginStreams(request.node, request.schedules);
        const outcome = await this.platform.act(request.node, request.action, request.schedules.platform);
        if (this.trial !== trial) {
          if (outcome.kind === "pending") outcome.settled.catch(() => {});
          return {};
        }
        let reply: ReplyOutcome;
        if (outcome.kind === "done") {
          reply = { result: outcome.result === undefined ? null : outcome.result };
        } else {
          this.track(id, request.node, outcome.settled);
          reply = { pending: true };
        }
        try {
          await this.leave(request.node);
        } catch (err) {
          // The act fails rather than going pending, so its result must never arrive as `done`.
          this.pending.delete(id);
          this.done = this.done.filter((entry) => entry.id !== id);
          if (this.trial !== trial) return {};
          throw err;
        }
        return reply;
      }
      case "turn": {
        const trial = this.trial;
        this.enter(request.node, request.nowNs);
        streams.node = this.beginStreams(request.node, request.schedules);
        await this.platform.deliver(request.node, "deliver" in request ? request.deliver : "timers", request.schedules.platform);
        if (this.trial !== trial) return {};
        await this.leave(request.node);
        return {};
      }
      case "settle": {
        const trial = this.trial;
        const node = this.known(request.node);
        this.moveClock(request.nowNs);
        if (!node.evicted) this.requireQuiet(request.node, "before settle");
        // Anything settled before observing belongs to earlier work; only what observe causes counts.
        await drainSettled();
        if (this.trial !== trial) return {};
        const doneBefore = this.done.length;
        const timersBefore = this.timerParts(request.node);
        const runtimeTimerBefore = safe(() => this.runtime.quiet(request.node).nextTimerNs, null);
        const snapshot = await this.platform.observe(request.node);
        if (this.trial !== trial) return {};
        await drainSettled();
        if (this.trial !== trial) return {};
        this.collect(collected);
        const timersAfter = this.timerParts(request.node);
        const runtimeTimerAfter = safe(() => this.runtime.quiet(request.node).nextTimerNs, null);
        const work: string[] = [];
        if (collected.out.length > 0) work.push(`sent ${collected.out.length} message(s)`);
        if (collected.events.length > 0) work.push(`recorded ${collected.events.length} event(s)`);
        if (this.done.length > doneBefore) work.push(`finished ${this.done.length - doneBefore} pending act(s)`);
        if (
          timersAfter.platform !== timersBefore.platform ||
          timersAfter.runtime !== timersBefore.runtime ||
          runtimeTimerAfter !== runtimeTimerBefore
        ) {
          work.push("changed the node's timers");
        }
        if (collected.nodes.length > 0) work.push(`created node(s) ${collected.nodes.map((n) => n.name).join(", ")}`);
        if (!this.isQuiet(request.node)) work.push(node.evicted ? "woke the evicted node" : "left the node not quiet");
        if (work.length > 0) {
          throw new RequestFailed("settle-did-work", `settle on ${request.node} must only observe, but it ${work.join("; ")}`);
        }
        return { result: snapshot === undefined ? null : snapshot };
      }
      case "evict": {
        const node = this.known(request.node);
        this.moveClock(request.nowNs);
        const kept = this.platform.evict(request.node) ?? [];
        this.runtime.purge?.(request.node);
        node.evicted = true;
        for (const [actId, actNode] of this.pending) {
          if (actNode !== request.node) continue;
          this.pending.delete(actId);
          this.done.push({ id: actId, error: `node ${request.node} was evicted` });
        }
        return kept.length > 0 ? { result: { kept } } : {};
      }
    }
  }

  /** Ends the open trial: pending acts are dropped, and anything they settle to later is ignored. */
  private endTrial(): Promise<void> {
    if (this.closing !== null) return this.closing;
    this.pending.clear();
    this.done = [];
    this.trial += 1;
    this.clock = null;
    this.nodes.clear();
    const pending = this.pendingOpen;
    const run = async (): Promise<void> => {
      try {
        // Call platform.close() immediately so an open() waiting on a child process or latch
        // released by close() unblocks right away instead of stalling through the grace window.
        await this.platform.close();
        if (pending !== null) {
          await pending.done;
          if (pending.resolved) {
            // open() resolved after endTrial() began (either during or after the first close()),
            // so run one final idempotent close() to release any late-acquired resources before
            // acknowledging close.
            await this.platform.close();
          }
        }
      } finally {
        this.closing = null;
      }
    };
    this.closing = run();
    return this.closing;
  }

  private async open(request: Extract<SystemRequest, { op: "open" }>): Promise<void> {
    // `open` resets a warm host, even one whose last trial ended in a failure without a close.
    if (this.clock !== null || this.closing !== null) {
      const seq = this.closeSeq;
      await this.endTrial();
      if (this.closeSeq !== seq) return;
    }
    this.trial += 1;
    const openTrial = this.trial;
    this.pending.clear();
    this.done = [];
    const clock = createVirtualClock(request.nowNs);
    this.clock = clock;
    const shm = tearShm();
    if (shm !== null) {
      shm.writeEpochNs(request.nowNs);
      shm.writeRealtimeNs(request.nowNs);
    }
    this.nodes.clear();
    this.runtime.install(request.seed, clock);
    let donePending!: () => void;
    const openState = {
      done: new Promise<void>((resolve) => {
        donePending = resolve;
      }),
      resolved: false,
    };
    this.pendingOpen = openState;
    let openedNormally = false;
    try {
      await this.platform.open(request, this.runtime, clock);
      openState.resolved = true;
      if (this.trial !== openTrial) return;
      openedNormally = true;
    } catch (err) {
      if (this.trial !== openTrial) return;
      throw err;
    } finally {
      if (this.pendingOpen === openState) this.pendingOpen = null;
      donePending();
    }
    if (!openedNormally || this.trial !== openTrial) return;
    const names = this.platform.nodes().map((n) => n.name);
    const missing = request.nodes.filter((n) => !names.includes(n));
    const extra = names.filter((n) => !request.nodes.includes(n));
    for (const name of names) this.nodes.set(name, { dynamic: false, evicted: false });
    if (missing.length > 0 || extra.length > 0) {
      const parts = [
        ...(missing.length > 0 ? [`not on this host: ${missing.join(", ")}`] : []),
        ...(extra.length > 0 ? [`not in open's list: ${extra.join(", ")}`] : []),
      ];
      throw new RequestFailed("unknown-node", `open's nodes don't match the host's (${parts.join("; ")})`);
    }
    await drainSettled();
    if (this.trial !== openTrial) return;
    // Like every reply, open's comes once the host's nodes are quiet: boot work runs to quiet
    // inside open, and what's left for the boot settle is only messages and future timers.
    for (const name of names) this.requireQuiet(name, "after open");
  }

  private known(name: string): NodeState {
    const node = this.nodes.get(name);
    if (node === undefined) throw new RequestFailed("unknown-node", `no node '${name}' on this host`);
    return node;
  }

  private moveClock(nowNs: bigint): void {
    try {
      this.clock!.setNowNs(nowNs);
      tearShm()?.writeRealtimeNs(nowNs);
    } catch (err) {
      throw new RequestFailed("protocol", messageOf(err));
    }
  }

  /** Before running work on a node: it exists, the clock is at `nowNs`, and an evicted node wakes. */
  private enter(name: string, nowNs: bigint): void {
    const node = this.known(name);
    this.moveClock(nowNs);
    node.evicted = false;
  }

  /** After running work on a node: completions land, and the node must be quiet. */
  private async leave(name: string): Promise<void> {
    await drainSettled();
    this.requireQuiet(name, "after the request");
  }

  private isQuiet(name: string): boolean {
    return this.platform.quiet(name) && this.runtime.quiet(name).idle;
  }

  private requireQuiet(name: string, when: string): void {
    const platform = this.platform.quiet(name);
    const runtime = this.runtime.quiet(name).idle;
    if (platform && runtime) return;
    const who = [...(platform ? [] : ["platform"]), ...(runtime ? [] : ["runtime"])].join(" and ");
    throw new RequestFailed("no-quiet", `node ${name} isn't quiet ${when} (${who} still busy)`);
  }

  /**
   * Follows a pending act, handlers attached at once (so a rejection is never unhandled). It
   * finishes into `done` only while its trial is open and it hasn't been dropped (`evict`).
   */
  private track(id: number, node: string, settled: Promise<unknown>): void {
    this.pending.set(id, node);
    const trial = this.trial;
    const finish = (entry: DoneEntry) => {
      if (this.trial !== trial || !this.pending.has(id)) return;
      this.pending.delete(id);
      this.done.push(entry);
    };
    settled.then(
      (result) => finish({ id, result: result === undefined ? null : result }),
      (err: unknown) => {
        const stack = thrownStack(err);
        finish(stack === undefined ? { id, error: thrownMessage(err) } : { id, error: thrownMessage(err), stack });
      },
    );
  }

  /**
   * Starts this request on `node`'s streams: whatever the platform logged outside a request
   * (start-up work in `open`) is discarded, and the runtime begins with the request's schedule,
   * once, for every `run` the platform makes (`begin` clears the runtime's log). A process host
   * runs no db gates yet, so its db schedule is accepted and ignored.
   */
  private beginStreams(node: string, schedules: StepSchedules): string {
    this.platform.drainDecisions(node);
    this.runtime.begin(node, schedules.runtime);
    return node;
  }

  /** The decisions of the streams this request began, drained; none if it began none. */
  private drainStreams(node: string | null): StreamDecisions {
    if (node === null) return noDecisions();
    return {
      platform: safe(() => this.platform.drainDecisions(node), emptyLog() as ScheduleLog),
      runtime: safe(() => this.runtime.drainDecisions(node), emptyLog() as ScheduleLog),
      db: emptyLog(),
    };
  }

  /** Moves what the platform collected into `collected`, registering dynamic nodes. */
  private collect(collected: Collected): void {
    for (const info of safe(() => this.platform.drainNodes(), [] as NodeInfo[])) {
      if (!this.nodes.has(info.name)) this.nodes.set(info.name, { dynamic: true, evicted: false });
      collected.nodes.push(info);
    }
    collected.out.push(...safe(() => this.platform.drainOut(), [] as Message[]));
    collected.events.push(...safe(() => this.platform.drainEvents(), [] as SystemEvent[]));
  }

  /** A node's platform and runtime timers (an evicted node's runtime has none). */
  private timerParts(name: string): { platform: bigint | null; runtime: bigint | null } {
    const state = this.nodes.get(name);
    return {
      platform: safe(() => this.platform.nextTimerNs?.(name) ?? null, null),
      runtime: state === undefined || state.evicted ? null : safe(() => this.runtime.quiet(name).nextTimerNs, null),
    };
  }

  /** A node's earliest timer: the platform's or the runtime's, whichever comes first. */
  private timerOf(name: string): bigint | null {
    const { platform, runtime } = this.timerParts(name);
    if (platform === null) return runtime;
    if (runtime === null) return platform;
    return platform < runtime ? platform : runtime;
  }

  private fields(node: string | null, collected: Collected, decisions: StreamDecisions): ReplyFields {
    this.collect(collected);
    // Every live node, and evicted nodes whose platform keeps a timer for them (a storage alarm).
    const timers: Record<string, bigint | null> = {};
    for (const [name, state] of this.nodes) {
      const timer = this.timerOf(name);
      if (state.evicted && timer === null) continue;
      timers[name] = timer;
    }
    let nextTimerNs: bigint | null = null;
    if (node !== null) {
      nextTimerNs = this.nodes.has(node) ? this.timerOf(node) : null;
    } else {
      for (const t of Object.values(timers)) if (t !== null && (nextTimerNs === null || t < nextTimerNs)) nextTimerNs = t;
    }
    const done = this.done;
    this.done = [];
    return {
      idle: true,
      out: collected.out,
      nextTimerNs,
      timers,
      events: collected.events,
      done,
      decisions,
      nodes: collected.nodes,
    };
  }
}

function safe<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * The system protocol loop over any line source and frame sink. One connection runs any number of
 * trials (`open` … `close`), one request at a time, until the lines end.
 */
export async function serveSystemOn(
  dispatcher: SystemHostDispatcher,
  lines: AsyncIterable<string>,
  write: (frame: string) => void,
  options?: { readonly preemptClose?: boolean; readonly preemptDelayMs?: number },
): Promise<void> {
  const preemptClose = options?.preemptClose === true;
  const preemptDelayMs = Math.max(0, options?.preemptDelayMs ?? 0);
  const reassembler = new FrameReassembler();
  let nextStreamId = 1;
  const writeFrame = (frame: string) => {
    for (const chunk of encodeChunkedFrame(frame, nextStreamId++)) {
      write(chunk);
    }
  };
  let preempted = false;
  try {
    if (!preemptClose) {
      for await (const line of lines) {
        if (line.trim() === "") continue;
        const assembled = reassembler.pushLine(line);
        if (assembled === null) continue;
        let decoded: ReturnType<typeof decodeSystemRequest>;
        try {
          decoded = decodeSystemRequest(assembled);
        } catch (err) {
          if (err instanceof ProtocolError && err.id !== undefined) {
            writeFrame(encodeOrFail(dispatcher, dispatcher.protocolFailure(err.id, err.message)));
            continue;
          }
          throw err;
        }
        const reply = await dispatcher.handle(decoded.id, decoded.request);
        writeFrame(encodeOrFail(dispatcher, reply));
      }
      reassembler.finish();
      return;
    }

    let generation = 0;
    let inFlight: Promise<void> = Promise.resolve();
    let inFlightCount = 0;
    let hasFatalError = false;
    let fatalError: unknown;
    const ABORT = Symbol("abort");
    type NextLine = IteratorResult<string> | typeof ABORT;
    let wakeRead: (() => void) | null = null;
    const abortRead = (): void => {
      const wake = wakeRead;
      wakeRead = null;
      wake?.();
    };
    const recordFatal = (gen: number, err: unknown): void => {
      if (gen === generation && !hasFatalError) {
        hasFatalError = true;
        fatalError = err;
        abortRead();
      }
    };
    const enqueue = (gen: number, task: () => Promise<void> | void): void => {
      inFlightCount += 1;
      const run = async (): Promise<void> => {
        try {
          if (gen !== generation || hasFatalError) return;
          await task();
        } catch (err) {
          recordFatal(gen, err);
        } finally {
          inFlightCount -= 1;
        }
      };
      inFlight = inFlight.then(run);
    };
    const iter = lines[Symbol.asyncIterator]();
    const nextLine = (): Promise<NextLine> => {
      if (hasFatalError) return Promise.resolve(ABORT);
      return new Promise<NextLine>((resolve, reject) => {
        let settled = false;
        const done = (value: NextLine) => {
          if (settled) return;
          settled = true;
          wakeRead = null;
          resolve(value);
        };
        wakeRead = () => done(ABORT);
        iter.next().then(
          (res) => done(res),
          (err) => {
            if (settled) return;
            settled = true;
            wakeRead = null;
            reject(err);
          },
        );
      });
    };
    try {
      for (;;) {
        const next = await nextLine();
        if (next === ABORT || next.done) break;
        const line = next.value;
        if (line.trim() === "") continue;
        let assembled: string | null;
        let decoded: ReturnType<typeof decodeSystemRequest>;
        try {
          assembled = reassembler.pushLine(line);
          if (assembled === null) continue;
          decoded = decodeSystemRequest(assembled);
        } catch (err) {
          if (err instanceof ProtocolError && err.id !== undefined) {
            const errId = err.id;
            const errMessage = err.message;
            const gen = generation;
            enqueue(gen, () => {
              writeFrame(encodeOrFail(dispatcher, dispatcher.protocolFailure(errId, errMessage)));
            });
            continue;
          }
          if (inFlightCount > 0) {
            const gen = generation;
            enqueue(gen, () => {
              throw err;
            });
            break;
          }
          throw err;
        }
        if (decoded.request.op === "close" && inFlightCount > 0) {
          if (preemptDelayMs > 0) {
            let timer: ReturnType<typeof raw.setTimeout> | undefined;
            try {
              const waitIdle = async (): Promise<void> => {
                while (inFlightCount > 0) {
                  await inFlight;
                  if (hasFatalError) return;
                }
              };
              const delay = new Promise<void>((resolve) => {
                timer = raw.setTimeout(resolve, preemptDelayMs);
              });
              await Promise.race([waitIdle(), delay]);
            } finally {
              if (timer !== undefined) raw.clearTimeout(timer);
            }
            if (hasFatalError) break;
          }
          if (inFlightCount > 0) {
            generation += 1;
            preempted = true;
            const reply = await dispatcher.handle(decoded.id, decoded.request);
            writeFrame(encodeOrFail(dispatcher, reply));
            return;
          }
        }
        const gen = generation;
        enqueue(gen, async () => {
          const reply = await dispatcher.handle(decoded.id, decoded.request);
          if (gen === generation && !hasFatalError) writeFrame(encodeOrFail(dispatcher, reply));
        });
      }
    } finally {
      wakeRead = null;
      void iter.return?.().catch(() => {});
    }
    await inFlight;
    if (hasFatalError) throw fatalError;
    reassembler.finish();
  } finally {
    if (!preempted) {
      // Ensure any open trial tears down and uninstalls hooks on abrupt EOF so raw.exit(0) / process.reallyExit never trips guards.
      await dispatcher.handle(0, { op: "close" }).catch(() => {});
    }
  }
}

/** Encodes `reply`; one that can't be encoded (a bigint in an app value) fails as `protocol`, keeping its fields. */
function encodeOrFail(dispatcher: SystemHostDispatcher, reply: SystemReply): string {
  try {
    return encodeSystemReply(reply);
  } catch (err) {
    const error: SystemError = { kind: "protocol", message: unencodable(messageOf(err)) };
    const { idle, out, nextTimerNs, timers, events, done, decisions, nodes } = reply;
    try {
      return encodeSystemReply({ id: reply.id, ok: false, error, idle, out, nextTimerNs, timers, events, done, decisions, nodes });
    } catch {
      try {
        return encodeSystemReply({ ...dispatcher.protocolFailure(reply.id, error.message), timers, nextTimerNs, decisions, nodes });
      } catch {
        // A node name or decision label the app gave can't be sent either: only the failure goes.
        return encodeSystemReply({ ...dispatcher.protocolFailure(reply.id, error.message), timers: {}, nextTimerNs: null });
      }
    }
  }
}

/**
 * Serves the system protocol on the channel tear gave this process (`TEAR_CHANNEL_FDS`, consumed
 * and unset; else `TEAR_SOCKET`; else stdin and stdout), then exits.
 */
export async function serveSystem(platform: PlatformAdapter, runtime: RuntimeAdapter): Promise<void> {
  const dispatcher = new SystemHostDispatcher(platform, runtime);
  await serveChannel((lines, write, opts) => serveSystemOn(dispatcher, lines, write, opts));
}
