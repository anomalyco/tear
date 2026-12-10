/**
 * A small platform adapter for the system fixtures: each host has one node whose app is plain
 * TypeScript sending and receiving system messages directly, plus a runtime adapter whose only
 * choices are the ones the app asks for (`ctx.pick`). Real apps use `js()`, `effect()` and
 * friends; this keeps the runner's tests independent of them.
 */
import { StepScheduler } from "@tear/host/schedule";
import type {
  ActOutcome,
  Message,
  MessagePayload,
  NodeInfo,
  PlatformAdapter,
  Ran,
  RuntimeAdapter,
  RuntimeQuiet,
  Schedule,
  ScheduleLog,
  SystemEvent,
  SystemOpenRequest,
  VirtualClock,
  WireMessage,
} from "@tear/host/system";
import type { SystemHost } from "@tear/mbt";

export interface Ctx {
  readonly node: string;
  readonly bug: string | null;
  readonly dataDir: string;
  readonly urls: Readonly<Record<string, string>>;
  readonly restart: boolean;
  /** A new connection of this node: `<node>/0`, `<node>/1`, … */
  conn(): string;
  send(conn: string, to: string, payload: MessagePayload): void;
  event(name: string, data?: unknown): void;
  /** A runtime choice among tasks with these labels; returns the one that runs. */
  pick(labels: string[]): string;
}

export interface App {
  act?(action: unknown): unknown;
  deliver(item: WireMessage | "timers"): void;
  observe(): unknown;
}

const empty = (): ScheduleLog => ({ decisions: [], forced: 0 });

/** The runtime: no tasks of its own; `pick` decides with the request's runtime schedule. */
class KitRuntime implements RuntimeAdapter {
  readonly steps = new Map<string, StepScheduler>();

  install(_seed: bigint, _clock: VirtualClock): void {
    this.steps.clear();
  }

  private of(node: string): StepScheduler {
    let s = this.steps.get(node);
    if (s === undefined) {
      s = new StepScheduler();
      this.steps.set(node, s);
    }
    return s;
  }

  begin(node: string, schedule: Schedule | undefined): void {
    this.of(node).begin(schedule);
  }

  pick(node: string, labels: string[]): string {
    const tasks = labels.map((label, i) => ({ id: String(i + 1), label }));
    const chosen = this.of(node).pick(tasks);
    return tasks.find((t) => t.id === chosen.id)!.label;
  }

  async run<A>(_node: string, invoke: () => A | Promise<A>, _nowNs: bigint): Promise<Ran<A>> {
    return { done: true, value: await invoke() };
  }

  quiet(_node: string): RuntimeQuiet {
    return { idle: true, nextTimerNs: null };
  }

  drainDecisions(node: string): ScheduleLog {
    const s = this.steps.get(node);
    if (s === undefined) return empty();
    const log = s.log();
    s.begin(undefined);
    return log;
  }
}

class KitPlatform implements PlatformAdapter {
  private app: App | null = null;
  private out: Message[] = [];
  private events: SystemEvent[] = [];
  private clock: VirtualClock | null = null;
  private conns = 0;

  constructor(
    readonly node: string,
    readonly rt: KitRuntime,
    readonly start: (ctx: Ctx, req: SystemOpenRequest) => App,
  ) {}

  nodes(): NodeInfo[] {
    return [{ name: this.node }];
  }

  async open(req: SystemOpenRequest, _runtime: RuntimeAdapter, clock: VirtualClock): Promise<void> {
    this.clock = clock;
    this.out = [];
    this.events = [];
    this.conns = 0;
    const node = this.node;
    const ctx: Ctx = {
      node,
      bug: req.bug,
      dataDir: req.dataDir,
      urls: req.urls,
      restart: req.restart,
      conn: () => `${node}/${this.conns++}`,
      send: (conn, to, payload) => this.out.push({ conn, from: node, to, ...payload } as Message),
      event: (name, data) =>
        this.events.push(data === undefined ? { node, name, tNs: clock.nowNs() } : { node, name, tNs: clock.nowNs(), data }),
      pick: (labels) => this.rt.pick(node, labels),
    };
    this.app = this.start(ctx, req);
  }

  async act(_node: string, action: unknown, _schedule: Schedule | undefined): Promise<ActOutcome> {
    if (this.app?.act === undefined) throw new Error(`${this.node} takes no actions`);
    return { kind: "done", result: this.app.act(action) };
  }

  async deliver(_node: string, item: WireMessage | "timers", _schedule: Schedule | undefined): Promise<void> {
    this.app!.deliver(item);
  }

  async observe(_node: string): Promise<unknown> {
    return this.app!.observe();
  }

  quiet(_node: string): boolean {
    return true;
  }

  evict(_node: string): void {}

  async close(): Promise<void> {
    this.app = null;
  }

  drainOut(): Message[] {
    const out = this.out;
    this.out = [];
    return out;
  }

  drainEvents(): SystemEvent[] {
    const events = this.events;
    this.events = [];
    return events;
  }

  drainNodes(): NodeInfo[] {
    return [];
  }

  drainDecisions(_node: string): ScheduleLog {
    return empty();
  }
}

/** A host of one node, `node`, whose app `start` makes at every `open`. */
export function messageHost(node: string, start: (ctx: Ctx, req: SystemOpenRequest) => App): SystemHost {
  const runtime = new KitRuntime();
  return { nodes: [node], runtime, platform: () => new KitPlatform(node, runtime, start) };
}

/** SSE text for events. */
export const sse = (events: unknown[]): string => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

/** Each SSE event's JSON data in a body. */
export function payloads(text: string): any[] {
  return text
    .split("\n\n")
    .flatMap((ev) => ev.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()))
    .flatMap((d) => {
      try {
        return [JSON.parse(d)];
      } catch {
        return [];
      }
    });
}

export const text = (m: { body?: unknown }): string =>
  typeof m.body === "object" && m.body !== null && "text" in m.body ? String((m.body as { text: string }).text) : "";
