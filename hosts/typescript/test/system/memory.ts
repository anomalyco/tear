/**
 * An in-memory platform adapter and runtime adapter for testing the system contract: two static
 * nodes (`client`, `server`) and dynamic `worker:<name>` nodes, talking over messages.
 */
import { StepScheduler } from "../../src/schedule.ts";
import type {
  ActOutcome,
  Message,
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
} from "../../src/system/index.ts";

const MS = 1_000_000n;

interface Task {
  readonly id: number;
  readonly label: string;
  readonly run: () => void;
}

interface Timer {
  readonly id: number;
  readonly dueNs: bigint;
  readonly label: string;
  readonly run: () => void;
}

interface NodeRuntime {
  tasks: Task[];
  timers: Timer[];
  finalizers: (() => void)[];
  readonly steps: StepScheduler;
}

async function microtasks(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

/** A promise-style runtime: per-node task queues and virtual timers, choices by `StepScheduler`. */
export class MemoryRuntime implements RuntimeAdapter {
  clock: VirtualClock | null = null;
  seed = 0n;
  /** Finalizers that ran (a clean shutdown runs them; eviction must not). */
  readonly finalized: string[] = [];
  readonly purged: string[] = [];
  /** Clean shutdowns over the runtime's life (not reset by `install`). */
  shutdowns = 0;
  private readonly nodes = new Map<string, NodeRuntime>();
  private nextId = 1;

  install(seed: bigint, clock: VirtualClock): void {
    this.seed = seed;
    this.clock = clock;
    this.nodes.clear();
    this.nextId = 1;
    this.finalized.length = 0;
    this.purged.length = 0;
  }

  private rt(node: string): NodeRuntime {
    let rt = this.nodes.get(node);
    if (rt === undefined) {
      rt = { tasks: [], timers: [], finalizers: [], steps: new StepScheduler() };
      this.nodes.set(node, rt);
    }
    return rt;
  }

  private now(): bigint {
    if (this.clock === null) throw new Error("runtime not installed");
    return this.clock.nowNs();
  }

  spawn(node: string, label: string, run: () => void): void {
    this.rt(node).tasks.push({ id: this.nextId++, label, run });
  }

  sleep(node: string, delayNs: bigint, label: string, run: () => void): void {
    this.rt(node).timers.push({ id: this.nextId++, dueNs: this.now() + delayNs, label, run });
  }

  /** Resolves after `delayNs` of virtual time. */
  wait(node: string, delayNs: bigint, label: string): Promise<void> {
    return new Promise((resolve) => this.sleep(node, delayNs, label, resolve));
  }

  onFinalize(node: string, name: string): void {
    this.rt(node).finalizers.push(() => this.finalized.push(name));
  }

  begin(node: string, schedule: Schedule | undefined): void {
    this.rt(node).steps.begin(schedule);
  }

  async run<A>(node: string, invoke: () => A | Promise<A>, _nowNs: bigint): Promise<Ran<A>> {
    const rt = this.rt(node);
    type State = { done: false } | { done: true; ok: true; value: A } | { done: true; ok: false; error: unknown };
    const holder: { state: State } = { state: { done: false } };
    const result = (async () => invoke())();
    result.then(
      (value) => {
        holder.state = { done: true, ok: true, value };
      },
      (error: unknown) => {
        holder.state = { done: true, ok: false, error };
      },
    );
    await this.drain(rt);
    const s = holder.state;
    if (!s.done) return { done: false, result };
    if (!s.ok) throw s.error;
    return { done: true, value: s.value };
  }

  private async drain(rt: NodeRuntime): Promise<void> {
    for (let quanta = 0; quanta < 10_000; quanta++) {
      await microtasks();
      const now = this.now();
      const due = rt.timers.filter((t) => t.dueNs <= now).sort((a, b) => (a.dueNs < b.dueNs ? -1 : a.dueNs > b.dueNs ? 1 : a.id - b.id));
      rt.timers = rt.timers.filter((t) => t.dueNs > now);
      for (const t of due) rt.tasks.push({ id: t.id, label: t.label, run: t.run });
      if (rt.tasks.length === 0) return;
      const chosen = rt.steps.pick(rt.tasks.map((t) => ({ id: String(t.id), label: t.label })));
      const task = rt.tasks.find((t) => String(t.id) === chosen.id)!;
      rt.tasks = rt.tasks.filter((t) => t !== task);
      task.run();
    }
    throw new Error("runtime didn't go quiet");
  }

  quiet(node: string): RuntimeQuiet {
    const rt = this.nodes.get(node);
    if (rt === undefined) return { idle: true, nextTimerNs: null };
    const now = this.now();
    let next: bigint | null = null;
    for (const t of rt.timers) if (next === null || t.dueNs < next) next = t.dueNs;
    return { idle: rt.tasks.length === 0 && (next === null || next > now), nextTimerNs: next };
  }

  drainDecisions(node: string): ScheduleLog {
    const rt = this.nodes.get(node);
    if (rt === undefined) return { decisions: [], forced: 0 };
    const log = rt.steps.log();
    rt.steps.begin(undefined);
    return log;
  }

  purge(node: string): void {
    this.nodes.delete(node);
    this.purged.push(node);
  }

  /** A clean shutdown: runs every node's finalizers. */
  shutdown(): void {
    this.shutdowns += 1;
    for (const rt of this.nodes.values()) for (const f of rt.finalizers) f();
    this.nodes.clear();
  }
}

export interface MemoryFlags {
  /** `observe` sends a message (it must only observe). */
  observeSends: boolean;
  /** `observe` schedules work on the node, so it isn't quiet afterwards. */
  observeWakes: boolean;
  /** `observe` records a history event. */
  observeEmits: boolean;
  /** `observe` arms a timer one second out (the node stays quiet). */
  observeArms: boolean;
  /** `observe` answers every request still waiting, finishing pending acts. */
  observeAnswers: boolean;
}

type Action =
  | { kind: "get"; key: string }
  | { kind: "ping" }
  | { kind: "spawn"; name: string; cut?: number }
  | { kind: "opaque"; text: string; cut: number }
  | { kind: "hold" }
  | { kind: "release" }
  | { kind: "leak" }
  | { kind: "wait"; ms: number }
  | { kind: "alarm"; ms: number };

/**
 * `client` fetches keys from `server` (its `get` waits for the reply, so `act` goes `pending`);
 * `server` answers, spawning a `read` and an `audit` task (a runtime choice) behind a platform
 * gate choice, and keeps `served` in storage that survives eviction.
 */
export class MemoryPlatform implements PlatformAdapter {
  readonly flags: MemoryFlags = {
    observeSends: false,
    observeWakes: false,
    observeEmits: false,
    observeArms: false,
    observeAnswers: false,
  };
  /** Times an evicted node was woken. */
  wakes = 0;
  opened: SystemOpenRequest | null = null;
  client = { received: [] as string[], inFlight: 0 };
  server = { hits: 0 };
  readonly storage = { served: [] as string[] };
  private readonly store: Record<string, string> = { a: "apple", b: "banana" };
  private clock: VirtualClock | null = null;
  private out: Message[] = [];
  private events: SystemEvent[] = [];
  private created: NodeInfo[] = [];
  private readonly dynamic = new Set<string>();
  private readonly evicted = new Set<string>();
  private readonly busy = new Set<string>();
  private readonly conns = new Map<string, number>();
  private readonly awaiting = new Map<string, (body: string) => void>();
  private readonly gates = new Map<string, StepScheduler>();
  /** Storage alarms by node: they survive eviction. */
  private readonly alarms = new Map<string, bigint>();

  readonly rt: MemoryRuntime;

  constructor(rt: MemoryRuntime) {
    this.rt = rt;
  }

  nodes(): NodeInfo[] {
    return [{ name: "client" }, { name: "server" }];
  }

  async open(req: SystemOpenRequest, _runtime: RuntimeAdapter, clock: VirtualClock): Promise<void> {
    this.opened = req;
    this.clock = clock;
    this.reset();
    if (req.bug === "open-throws") throw new Error("the app failed to start");
    // A start-up task left runnable: the node isn't quiet when open replies.
    if (req.bug === "open-busy") this.rt.spawn("server", "boot", () => this.event("server", "booted"));
    // Start-up work that makes a runtime choice outside any request.
    if (req.bug === "open-choices") {
      await this.rt.run(
        "server",
        () => {
          this.rt.spawn("server", "warm-a", () => {});
          this.rt.spawn("server", "warm-b", () => {});
        },
        this.now(),
      );
    }
    this.rt.sleep("server", 50n * MS, "heartbeat", () => this.event("server", "heartbeat"));
    this.rt.onFinalize("server", "server:flush");
  }

  private reset(): void {
    this.out = [];
    this.events = [];
    this.created = [];
    this.dynamic.clear();
    this.evicted.clear();
    this.busy.clear();
    this.conns.clear();
    this.awaiting.clear();
    this.gates.clear();
    this.alarms.clear();
    this.client = { received: [], inFlight: 0 };
    this.server = { hits: 0 };
    this.storage.served = [];
    this.wakes = 0;
  }

  private now(): bigint {
    return this.clock!.nowNs();
  }

  private event(node: string, name: string, data?: unknown): void {
    this.events.push(data === undefined ? { node, name, tNs: this.now() } : { node, name, tNs: this.now(), data });
  }

  private gate(node: string): StepScheduler {
    let s = this.gates.get(node);
    if (s === undefined) {
      s = new StepScheduler();
      this.gates.set(node, s);
    }
    return s;
  }

  /** Wakes an evicted node on new work, and starts the request's platform stream. */
  private touch(node: string, schedule: Schedule | undefined): void {
    if (this.evicted.delete(node)) this.wakes += 1;
    this.gate(node).begin(schedule);
  }

  private fetch(from: string, to: string, path: string): Promise<string> {
    const n = (this.conns.get(from) ?? 0) + 1;
    this.conns.set(from, n);
    const conn = `${from}/${n}`;
    this.out.push({ conn, from, to, kind: "request", method: "GET", url: `http://${to}.tear.test${path}`, headers: {}, body: null });
    return new Promise((resolve) => this.awaiting.set(conn, resolve));
  }

  async act(node: string, raw: unknown, schedule: Schedule | undefined): Promise<ActOutcome> {
    this.touch(node, schedule);
    const action = raw as Action;
    const run = <A>(invoke: () => A | Promise<A>) => this.rt.run(node, invoke, this.now());
    let ran: Ran<unknown>;
    switch (action.kind) {
      case "get":
        ran = await run(async () => {
          this.client.inFlight += 1;
          const body = await this.fetch(node, "server", `/get/${action.key}`);
          this.client.inFlight -= 1;
          this.client.received.push(body);
          this.event(node, "got", { key: action.key, body });
          return { got: body };
        });
        break;
      case "ping":
        ran = await run(() => ({ pong: node }));
        break;
      case "spawn": {
        const name = `worker:${action.cut === undefined ? action.name : action.name.slice(0, action.cut)}`;
        ran = await run(() => {
          this.dynamic.add(name);
          this.created.push({ name });
          this.rt.sleep(name, 100n * MS, "tick", () => this.event(name, "tick"));
          return { spawned: name };
        });
        break;
      }
      case "opaque":
        // A result JSON can't read: its toJSON throws, quoting text the app cut.
        ran = await run(() => ({ toJSON: () => { throw new Error(action.text.slice(0, action.cut)); } }));
        break;
      case "hold":
        this.busy.add(node);
        ran = { done: true, value: null };
        break;
      case "release":
        this.busy.delete(node);
        ran = { done: true, value: null };
        break;
      case "leak":
        ran = await run(() => null);
        this.rt.spawn(node, "late", () => this.event(node, "late"));
        break;
      case "alarm":
        this.alarms.set(node, this.now() + BigInt(action.ms) * MS);
        ran = { done: true, value: null };
        break;
      case "wait":
        ran = await run(async () => {
          await this.rt.wait(node, BigInt(action.ms) * MS, "wait");
          return "waited";
        });
        break;
    }
    return ran.done ? { kind: "done", result: ran.value } : { kind: "pending", id: `${node}:${action.kind}`, settled: ran.result };
  }

  async deliver(node: string, item: WireMessage | "timers", schedule: Schedule | undefined): Promise<void> {
    this.touch(node, schedule);
    const run = (invoke: () => void) => this.rt.run(node, invoke, this.now());
    if (item === "timers") {
      const alarm = this.alarms.get(node);
      await run(() => {
        if (alarm !== undefined && alarm <= this.now()) {
          this.alarms.delete(node);
          this.event(node, "alarm");
        }
      });
      return;
    }
    if (item.kind === "response" && "body" in item && "text" in item.body) {
      const resolve = this.awaiting.get(item.conn);
      if (resolve === undefined) throw new Error(`no request waiting on ${item.conn}`);
      this.awaiting.delete(item.conn);
      const text = item.body.text;
      await run(() => resolve(text));
      return;
    }
    if (item.kind !== "request") throw new Error(`${node} can't take a ${item.kind}`);
    const path = new URL(item.url).pathname;
    // A platform choice: which of two gates opens first.
    this.gate(node).pick([
      { id: "1", label: "gate in" },
      { id: "2", label: "gate out" },
    ]);
    const reply = (body: string) =>
      this.out.push({ conn: item.conn, from: node, to: item.from, kind: "response", status: 200, headers: {}, body: { text: body } });
    if (path.startsWith("/get/")) {
      const key = path.slice("/get/".length);
      await run(() => {
        this.server.hits += 1;
        this.rt.spawn(node, "read", () => reply(this.store[key] ?? "?"));
        this.rt.spawn(node, "audit", () => this.storage.served.push(key));
      });
      return;
    }
    if (path === "/twice") {
      // Two runtime runs in one turn: they share the request's schedule cursor and log.
      await run(() => {
        this.rt.spawn(node, "a", () => this.event(node, "a"));
        this.rt.spawn(node, "b", () => this.event(node, "b"));
      });
      await run(() => {
        this.rt.spawn(node, "c", () => this.event(node, "c"));
        this.rt.spawn(node, "d", () => this.event(node, "d"));
      });
      return;
    }
    if (path === "/boom") {
      await run(() => {
        this.event(node, "boom.start");
        this.out.push({ conn: item.conn, from: node, to: "client", kind: "enqueue", queue: "audit", body: { text: "boom" } });
        this.rt.spawn(node, "first", () => this.event(node, "first"));
        this.rt.spawn(node, "second", () => {
          throw new Error("handler crashed");
        });
      });
      return;
    }
    throw new Error(`no route ${path}`);
  }

  async observe(node: string): Promise<unknown> {
    if (this.flags.observeSends) {
      this.out.push({ conn: `${node}/0`, from: node, to: "client", kind: "chunk", body: { text: "render" } });
    }
    if (this.flags.observeWakes) this.rt.spawn(node, "render", () => {});
    if (this.flags.observeEmits) this.event(node, "rendered");
    if (this.flags.observeArms) this.rt.sleep(node, 1_000n * MS, "refresh", () => {});
    if (this.flags.observeAnswers) {
      for (const [conn, resolve] of this.awaiting) {
        this.awaiting.delete(conn);
        resolve("observed");
      }
    }
    // Storage is read from outside: an evicted node isn't woken to observe it.
    if (this.evicted.has(node)) return { evicted: true, served: [...this.storage.served] };
    if (node === "client") return { received: [...this.client.received], inFlight: this.client.inFlight };
    if (node === "server") return { hits: this.server.hits, served: [...this.storage.served] };
    return { worker: node };
  }

  quiet(node: string): boolean {
    const alarm = this.alarms.get(node);
    return !this.busy.has(node) && (alarm === undefined || alarm > this.now());
  }

  nextTimerNs(node: string): bigint | null {
    return this.alarms.get(node) ?? null;
  }

  evict(node: string): void {
    this.evicted.add(node);
    if (node === "server") this.server = { hits: 0 };
  }

  async close(): Promise<void> {
    this.rt.shutdown();
    this.reset();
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
    const nodes = this.created;
    this.created = [];
    return nodes;
  }

  drainDecisions(node: string): ScheduleLog {
    const s = this.gates.get(node);
    if (s === undefined) return { decisions: [], forced: 0 };
    const log = s.log();
    s.begin(undefined);
    return log;
  }
}
