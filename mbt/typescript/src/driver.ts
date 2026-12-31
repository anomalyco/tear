/**
 * The driver side of a test whose hosts run in their own processes: the test's `state`,
 * `choices`, `act`, `reply` and `check` hooks run here, in their own process, and the engine
 * sends the world it observed.
 *
 * Speaks the protocol v4 driver ops (`describe`, `open`, `choices`, `act`, `reply`, `check`,
 * `close`) over tear's channel, with the same framing and codecs as a host. An `act` reply
 * carries the commands the test recorded (sends, service replies and environment changes) for
 * tear to perform in call order before it settles.
 */

import { freezeState, serveChannel, validateState } from "@tear/host";
import type { Choice } from "@tear/host";
import {
  collectInto,
  decodeDriverRequest,
  encodeChunkedFrame,
  encodeDriverReply,
  FrameReassembler,
  ProtocolError,
  raw,
  type CollectLabel,
  type Command,
  type DriverReply,
  type DriverRequest,
  type DriverWorld,
  type EnvAction,
  type SystemError,
  type SystemEvent,
  thrownMessage,
  thrownStack,
  withCauses,
} from "@tear/host/system";
import { testInfo, type CheckWorld, type Sent, type Test, type World } from "./test.ts";
import { normalizeReplyPart, type ServicePart } from "./reply.ts";

/** One choice as `choices` sends it. */
export type ChoiceWire =
  | { readonly weight?: number; readonly action: unknown }
  | { readonly weight?: number; readonly name: string; readonly gen: unknown };

/** A test failure as the driver reports it. */
export interface FailureWire {
  readonly name?: string;
  readonly message: string;
  readonly expected?: unknown;
  readonly observed?: unknown;
  readonly pattern?: unknown;
  readonly knownBug?: true;
  readonly issue?: string;
}

function message(err: unknown): string {
  if (err instanceof Error) return withCauses(err.message, err);
  return thrownMessage(err);
}

function failureOf(err: unknown): FailureWire | undefined {
  const failure = (err as { failure?: unknown } | null)?.failure;
  if (typeof failure !== "object" || failure === null) return undefined;
  const f = failure as FailureWire;
  return typeof f.message === "string" ? f : undefined;
}

/** How a driver op failed: an assertion with its failure, or the thrown error. */
function errorOf(err: unknown): SystemError {
  const failure = failureOf(err);
  const stack = thrownStack(err);
  const phase = phaseOf(err);
  if (failure !== undefined) {
    return {
      kind: "assert",
      message: failure.message,
      ...(stack === undefined ? {} : { stack }),
      ...(phase === undefined ? {} : { phase }),
      failure,
    };
  }
  return {
    kind: "defect",
    message: message(err),
    ...(stack === undefined ? {} : { stack }),
    ...(phase === undefined ? {} : { phase }),
  };
}

/** The hook a thrown state or read-only failure names, if any. */
function phaseOf(err: unknown): string | undefined {
  const phase = typeof err === "object" && err !== null ? (err as { phase?: unknown }).phase : undefined;
  return typeof phase === "string" && phase.length > 0 ? phase : undefined;
}

/** Whether err is the write a frozen state refuses in choices or check. */
function readOnlyWrite(err: unknown): boolean {
  if (!(err instanceof TypeError)) return false;
  return /read.?only|not extensible/i.test(err.message);
}

/** One open choice, as `choices` sends it. */
function encodeChoice(choice: Choice<unknown>): ChoiceWire {
  const weight = choice.weight;
  if (weight !== undefined && (!Number.isInteger(weight) || weight < 1)) {
    throw new Error(`choice weight must be a whole number >= 1, got ${String(weight)}`);
  }
  const head = weight === undefined ? {} : { weight };
  if ("action" in choice) return { ...head, action: choice.action };
  if (typeof choice.name !== "string" || choice.name.length === 0) {
    throw new Error("a generated choice needs a non-empty name");
  }
  const gen = choice.gen as { desc?: unknown } | undefined;
  if (gen === undefined || typeof gen.desc !== "object" || gen.desc === null) {
    throw new Error(`choice "${choice.name}" needs a generator from g.*`);
  }
  return { ...head, name: choice.name, gen: gen.desc };
}

/**
 * The durations a raw driver `env.advance` action takes: a number of ms, `{ ms }`, `{ ns }` or
 * `"next"`. Raw forms only: the `env.advance(ms)` builder and `EnvPort.advance(ms)` stay
 * number-only, because local and guided hosts do not take `"next"` (the guided engine's
 * `advance_delta_ns` has no next form, and the local host takes ms only).
 */
type AdvanceBy = number | { readonly ms: number } | { readonly ns: number | string } | "next";

/** The largest ms whose nanoseconds stay below the engine's u64 clock limit. */
const ADVANCE_MAX_MS = 18446744073709551616 / 1_000_000;

/** The raw system-driver `env.advance` action for `by`, validated and passed through unchanged. The exported `env.advance` builder and `EnvPort.advance` stay number-only. */
function advanceAction(by: unknown): EnvAction {
  if (typeof by === "number") {
    if (!Number.isFinite(by) || by < 0 || by >= ADVANCE_MAX_MS) throw new Error("env.advance: ms must be a finite number of ms, 0 or more");
    return { kind: "advance", by: { ms: by } };
  }
  if (by === "next") return { kind: "advance", by };
  if (typeof by === "object" && by !== null && !Array.isArray(by)) {
    const o = by as { ms?: unknown; ns?: unknown };
    const hasMs = typeof o.ms !== "undefined";
    const hasNs = typeof o.ns !== "undefined";
    if (hasMs && hasNs) throw new Error("env.advance: by takes one of { ms } or { ns }, not both");
    if (hasMs) {
      if (typeof o.ms !== "number" || !Number.isFinite(o.ms) || o.ms < 0 || o.ms >= ADVANCE_MAX_MS) {
        throw new Error("env.advance: ms must be a finite number of ms, 0 or more");
      }
      return { kind: "advance", by };
    }
    if (hasNs) {
      const ns = o.ns;
      const valid =
        (typeof ns === "number" && Number.isSafeInteger(ns) && ns >= 0) ||
        (typeof ns === "string" && /^(0|[1-9][0-9]*)$/.test(ns) && BigInt(ns) <= 18446744073709551615n);
      if (!valid) throw new Error("env.advance: ns must be a whole number of nanoseconds, 0 or more");
      return { kind: "advance", by };
    }
  }
  throw new Error('env.advance: by must be a number of ms, { ms }, { ns } or "next"');
}

/** The link a hold, release or cut action names: its `link`, or the link its `from` and `to` form. */
function linkOf(change: Readonly<Record<string, unknown>>): string {
  const link = change["link"];
  if (typeof link === "string") return link;
  const from = change["from"];
  const to = change["to"];
  if (link === undefined && typeof from === "string" && typeof to === "string") return `${from}>${to}`;
  return String(link);
}

/** The default act: `{ <host>: action }` sends, `{ <service>: { call, part } }` replies, `{ env: change }` moves. */
function defaultAct(w: World<any, any, any>, action: unknown): void {
  if (typeof action !== "object" || action === null || Array.isArray(action)) {
    throw new Error("act: an action is one of { <host>: action }, { <service>: { call, part } } or { env: change }");
  }
  const keys = Object.keys(action);
  if (keys.length !== 1) throw new Error("act: an action names exactly one host, service or env");
  const key = keys[0]!;
  const inner = (action as Record<string, unknown>)[key];
  if (Object.prototype.hasOwnProperty.call(w.hosts, key)) {
    w.hosts[key]!.send(inner);
    return;
  }
  if (Object.prototype.hasOwnProperty.call(w.services, key)) {
    if (typeof inner !== "object" || inner === null || !("call" in inner) || !("part" in inner)) {
      throw new Error(`act: a ${key} action is { call, part }`);
    }
    const call = inner as { call: unknown; part: ServicePart };
    w.services[key]!.reply(String(call.call), call.part);
    return;
  }
  if (key === "env") {
    const change = inner as EnvAction;
    switch (change.kind) {
      case "hold":
        return w.env.hold(linkOf(change));
      case "release":
        return w.env.release(linkOf(change));
      case "advance": {
        const raw = change as { by?: unknown; ms?: unknown; ns?: unknown };
        if (!("by" in raw) && typeof raw.ms !== "undefined" && typeof raw.ns !== "undefined") {
          throw new Error("env.advance: by takes one of { ms } or { ns }, not both");
        }
        const by: unknown =
          "by" in raw ? raw.by : typeof raw.ms !== "undefined" ? { ms: raw.ms } : typeof raw.ns !== "undefined" ? { ns: raw.ns } : raw.by;
        // Raw forms ("next", { ns }) reach only the system driver's env.advance here.
        return (w.env.advance as (by: AdvanceBy) => void)(by as AdvanceBy);
      }
      case "cut": {
        const between = change.between as readonly [string, string] | undefined;
        return w.env.cut(between !== undefined ? `${between[0]}>${between[1]}` : String(change.link));
      }
      case "restart":
        return w.env.restart(String(change.host));
      case "evict":
        return w.env.evict(String(change.node));
      default:
        throw new Error(`act: unknown env change ${String(change.kind)}`);
    }
  }
  throw new Error(`act: "${key}" is neither a host, a service nor env`);
}

interface Emitted {
  readonly step: number;
  readonly node: string;
  readonly name: string;
  readonly data?: unknown;
}

interface Session {
  state: unknown;
  readonly seed: bigint;
  readonly bug: string | undefined;
  /** How many sends each host has taken this trial (`client#1`, `client#2`, …). */
  readonly sends: Map<string, number>;
  /** Events the test emitted itself (there is no wire command for an event, so they stay local). */
  readonly emitted: Emitted[];
}

type Op = "choices" | "act" | "reply" | "check";

const EMPTY_APPS = Object.freeze({});

/** Runs one test's hooks for one trial at a time. */
export class Driver {
  private session: Session | undefined;
  private readonly target: Test<any, any, any, any>;

  constructor(target: Test<any, any, any, any>) {
    this.target = target;
  }

  private requireOpen(): Session {
    if (this.session === undefined) {
      throw Object.assign(new Error("not open: a trial starts with open"), { tearKind: "not-open" });
    }
    return this.session;
  }

  private world(
    wire: DriverWorld,
    session: Session,
    commands: Command[],
    op: Op,
    labels: CollectLabel[] | null = null,
  ): CheckWorld<any, any, any> {
    const readOnly = op === "check" || op === "choices";
    const stateView = readOnly ? freezeState(structuredClone(session.state)) : session.state;
    const events: SystemEvent[] = [
      ...wire.events,
      ...session.emitted
        .filter((e) => e.step === wire.step)
        .map((e) => ({ node: e.node, name: e.name, tNs: wire.nowNs, ...(e.data === undefined ? {} : { data: e.data }) })),
    ];
    const hosts: Record<string, { send(action: unknown): Sent }> = {};
    for (const name of Object.keys(this.target.hosts)) {
      hosts[name] = {
        send: (action: unknown): Sent => {
          const count = (session.sends.get(name) ?? 0) + 1;
          session.sends.set(name, count);
          const id = `${name}#${count}`;
          const sent: Sent = { id, step: wire.step, host: name, action };
          commands.push({ send: { host: name, action, id } });
          return sent;
        },
      };
    }
    const services: Record<string, { reply(call: string, part: ServicePart): void }> = {};
    for (const name of this.target.services ?? []) {
      services[name] = {
        reply: (call: string, part: ServicePart): void => {
          if (typeof call !== "string" || call.length === 0) throw new Error(`service "${name}": call must be a non-empty call id`);
          commands.push({ serviceReply: { service: name, call, part: normalizeReplyPart(part) } });
        },
      };
    }
    const runEnv = (action: EnvAction) => void commands.push({ env: action });
    const link = (kind: "hold" | "release" | "cut", value: string): EnvAction => {
      const at = typeof value === "string" ? value.indexOf(">") : -1;
      if (at <= 0 || at === value.length - 1) throw new Error(`env.${kind} needs a link "from>to", got ${String(value)}`);
      if (kind === "cut") return { kind, between: [value.slice(0, at), value.slice(at + 1)] };
      return { kind, link: value };
    };
    const advance = (by: AdvanceBy): EnvAction => advanceAction(by);
    const name = (kind: "restart" | "evict", value: string): EnvAction => {
      if (typeof value !== "string" || value.length === 0) throw new Error(`env.${kind} needs a name`);
      return kind === "restart" ? { kind, host: value } : { kind, node: value };
    };
    // The test is not a host: its own events have node "test".
    const node = "test";
    const world: Record<string, unknown> = {
      step: wire.step,
      seed: session.seed,
      ...(session.bug === undefined ? {} : { bug: session.bug }),
      nowNs: wire.nowNs,
      snapshots: { ...wire.snapshots },
      apps: EMPTY_APPS,
      calls: [...wire.calls],
      events,
      deliveries: [...wire.deliveries],
      hosts,
      services,
      env: {
        hold: (value: string) => runEnv(link("hold", value)),
        release: (value: string) => runEnv(link("release", value)),
        advance: (by: unknown) => runEnv(advance(by as AdvanceBy)),
        cut: (value: string) => runEnv(link("cut", value)),
        restart: (host: string) => runEnv(name("restart", host)),
        evict: (target: string) => runEnv(name("evict", target)),
      },
      emit(name: string, data?: unknown): void {
        if (typeof name !== "string" || name.length === 0) throw new Error("w.emit needs a non-empty event name");
        session.emitted.push({ step: wire.step, node, name, ...(data === undefined ? {} : { data }) });
        events.push({ node, name, tNs: wire.nowNs, ...(data === undefined ? {} : { data }) });
      },
      collect(tag: string, category?: string): void {
        collectInto(labels, tag, category, (message) => {
          throw new Error(message);
        });
      },
    };
    Object.defineProperty(world, "state", {
      enumerable: true,
      get: () => (readOnly ? stateView : session.state),
      set: (value: unknown) => {
        if (readOnly) throw Object.assign(new Error(`${op} is read-only`), { phase: op });
        session.state = value;
      },
    });
    return world as unknown as CheckWorld<any, any, any>;
  }

  /** Refuses commands recorded outside `act`: only `act` sends. */
  private onlyAct(op: Op, commands: Command[]): void {
    if (commands.length > 0) {
      throw new Error(`${op}: sends, service replies and environment changes happen in act, not ${op}`);
    }
  }

  private checkedState(session: Session): void {
    if (session.state !== undefined) session.state = validateState(session.state);
  }

  /** The state a reply carries: its JSON copy, or nothing when the hook left it non-JSON. */
  private stateField(): { state?: unknown } {
    if (this.session?.state === undefined) return {};
    try {
      return { state: validateState(this.session.state) };
    } catch {
      return {};
    }
  }

  /** Answers one request. */
  async handle(id: number, req: DriverRequest): Promise<DriverReply> {
    try {
      const out = await this.dispatch(req);
      return {
        id,
        ok: true,
        ...(out.result === undefined ? {} : { result: out.result }),
        ...(out.labels === undefined ? {} : { labels: out.labels }),
        ...(out.state === undefined ? {} : { state: out.state }),
      };
    } catch (err) {
      const tearKind = typeof err === "object" && err !== null ? (err as { tearKind?: unknown }).tearKind : undefined;
      const readOnly = (req.op === "check" || req.op === "choices") && readOnlyWrite(err);
      const failure = readOnly ? Object.assign(new Error(`${req.op} is read-only`), { phase: req.op }) : err;
      const error =
        tearKind === "not-open" || tearKind === "protocol"
          ? ({ kind: tearKind, message: message(err) } as const)
          : errorOf(failure);
      return { id, ok: false, error, ...this.stateField() };
    }
  }

  private dispatch(
    req: DriverRequest,
  ):
    | { result?: unknown; state?: unknown; labels?: readonly CollectLabel[] }
    | Promise<{ result?: unknown; state?: unknown; labels?: readonly CollectLabel[] }> {
    switch (req.op) {
      case "describe":
        return { result: { tests: [testInfo(this.target)] } };
      case "open": {
        if (this.session !== undefined) {
          throw Object.assign(new Error("the trial is already open"), { tearKind: "protocol" });
        }
        const raw = this.target.state?.();
        const state = raw === undefined ? undefined : validateState(raw);
        this.session = { state, seed: req.seed, bug: req.bug ?? undefined, sends: new Map(), emitted: [] };
        return state === undefined ? {} : { state };
      }
      case "choices": {
        const session = this.requireOpen();
        const commands: Command[] = [];
        const world = this.world(req.world, session, commands, "choices");
        const choices = this.target.choices(world);
        if (typeof (choices as { then?: unknown } | null)?.then === "function") {
          throw new Error("choices must be synchronous");
        }
        if (!Array.isArray(choices)) throw new Error("choices must return a list of choices");
        this.onlyAct("choices", commands);
        return { result: { choices: choices.map((c) => encodeChoice(c as Choice<unknown>)) }, state: session.state };
      }
      case "act": {
        const session = this.requireOpen();
        const commands: Command[] = [];
        const recordings = req.actions.map(() => [] as Command[]);
        const worlds = recordings.map((recorded) => this.world(req.world, session, recorded, "act"));
        const acts = req.actions.map(async (action, i) => {
          if (this.target.act !== undefined) await this.target.act(worlds[i]!, action);
          else defaultAct(worlds[i]!, action);
        });
        return Promise.all(acts).then(() => {
          for (const recorded of recordings) commands.push(...recorded);
          this.checkedState(session);
          return { result: { commands }, state: session.state };
        });
      }
      case "reply": {
        const session = this.requireOpen();
        const commands: Command[] = [];
        const world = this.world(req.world, session, commands, "reply");
        const sent: Sent = { id: req.sent.id, step: req.sent.step, host: req.sent.host, action: req.sent.action };
        return Promise.resolve(this.target.reply?.(world, sent, req.reply)).then(() => {
          this.onlyAct("reply", commands);
          this.checkedState(session);
          return { state: session.state };
        });
      }
      case "check": {
        const session = this.requireOpen();
        const commands: Command[] = [];
        const labels: CollectLabel[] = [];
        const world = this.world(req.world, session, commands, "check", labels);
        return Promise.resolve(this.target.check?.(world)).then(() => {
          this.onlyAct("check", commands);
          this.checkedState(session);
          return {
            state: session.state,
            ...(labels.length === 0 ? {} : { labels }),
          };
        });
      }
      case "close":
        this.session = undefined;
        return {};
      default:
        throw new Error("unknown driver op");
    }
  }
}

/**
 * Serves a test's hooks on tear's channel until it hangs up. Each connection runs one trial at a
 * time: `open`, then `choices`/`act`/`reply`/`check` per step, then `close`.
 */
export async function serveDriverOn(
  target: Test<any, any, any, any>,
  lines: AsyncIterable<string>,
  write: (frame: string) => void,
  options?: { readonly preemptClose?: boolean; readonly preemptDelayMs?: number },
): Promise<void> {
  const preemptClose = options?.preemptClose === true;
  const preemptDelayMs = Math.max(0, options?.preemptDelayMs ?? 0);
  const driver = new Driver(target);
  const reassembler = new FrameReassembler();
  let streamId = 1;
  const send = (reply: DriverReply) => {
    let frame: string;
    try {
      frame = encodeDriverReply(reply);
    } catch (err) {
      // A value the test made (a bigint, half a character) can't be sent: the step fails saying so.
      frame = encodeDriverReply({ id: reply.id, ok: false, error: { kind: "protocol", message: `the reply couldn't be encoded: ${message(err)}` } });
    }
    for (const chunk of encodeChunkedFrame(frame, streamId++)) write(chunk);
  };
  if (!preemptClose) {
    for await (const line of lines) {
      if (line.trim() === "") continue;
      const assembled = reassembler.pushLine(line);
      if (assembled === null) continue;
      let decoded: { id: number; request: DriverRequest };
      try {
        decoded = decodeDriverRequest(assembled);
      } catch (err) {
        if (err instanceof ProtocolError && err.id !== undefined) {
          send({ id: err.id, ok: false, error: { kind: "protocol", message: err.message } });
          continue;
        }
        throw err;
      }
      send(await driver.handle(decoded.id, decoded.request));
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
      let decoded: { id: number; request: DriverRequest };
      try {
        assembled = reassembler.pushLine(line);
        if (assembled === null) continue;
        decoded = decodeDriverRequest(assembled);
      } catch (err) {
        if (err instanceof ProtocolError && err.id !== undefined) {
          const errId = err.id;
          const errMessage = err.message;
          const gen = generation;
          enqueue(gen, () => {
            send({ id: errId, ok: false, error: { kind: "protocol", message: errMessage } });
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
          send(await driver.handle(decoded.id, decoded.request));
          return;
        }
      }
      const gen = generation;
      enqueue(gen, async () => {
        const reply = await driver.handle(decoded.id, decoded.request);
        if (gen === generation && !hasFatalError) send(reply);
      });
    }
  } finally {
    wakeRead = null;
    void iter.return?.().catch(() => {});
  }
  await inFlight;
  if (hasFatalError) throw fatalError;
  reassembler.finish();
}

/** Serves a test's hooks on the channel tear gave this process. */
export async function serveDriver(target: Test<any, any, any, any>): Promise<void> {
  await serveChannel((lines, write, opts) => serveDriverOn(target, lines, write, opts));
}
