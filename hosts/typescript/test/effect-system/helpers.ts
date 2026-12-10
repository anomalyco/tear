import type { EffectHost } from "../../src/effect/index.ts";
import {
  type Message,
  type PlatformAdapter,
  type StepSchedules,
  type SystemReply,
  SystemHostDispatcher,
  TEAR_EPOCH_NS,
  type WireMessage,
} from "../../src/system/index.ts";

export const T0 = TEAR_EPOCH_NS;
export const MS = 1_000_000n;

export const URLS = {
  server: "http://server.tear.test",
  client: "http://client.tear.test",
  llm: "http://llm.tear.test",
} as const;

const open = new Set<Driver>();

/** Closes every driver still open (call it in `afterEach`): no trial outlives its test. */
export async function closeDrivers(): Promise<void> {
  for (const d of [...open]) await d.close();
}

/** The host's platform adapter, whether the host holds it or makes it. */
export function adapterOf(host: EffectHost): PlatformAdapter {
  const p = host.platform as PlatformAdapter | (() => PlatformAdapter);
  return typeof p === "function" ? p() : p;
}

/** One effectHost behind a dispatcher, driven request by request. */
export class Driver {
  readonly dispatcher: SystemHostDispatcher;
  private id = 0;
  private seq = 0n;
  now = T0;

  readonly host: EffectHost;
  readonly node: string;

  constructor(
    host: EffectHost,
    node: string,
  ) {
    this.host = host;
    this.node = node;
    this.dispatcher = new SystemHostDispatcher(adapterOf(host), host.runtime);
  }

  open(opts: { seed?: bigint; bug?: string | null; urls?: Record<string, string>; sharedDir?: string; recordDir?: string } = {}): Promise<SystemReply> {
    this.now = T0;
    this.seq = 0n;
    open.add(this);
    return this.dispatcher.handle(++this.id, {
      op: "open",
      seed: opts.seed ?? 7n,
      nowNs: this.now,
      nodes: [this.node],
      urls: opts.urls ?? URLS,
      dataDir: "/tmp/opencode",
      ...(opts.sharedDir === undefined ? {} : { sharedDir: opts.sharedDir }),
      ...(opts.recordDir === undefined ? {} : { recordDir: opts.recordDir }),
      bug: opts.bug ?? null,
      restart: false,
    });
  }

  act(action: unknown, schedules: StepSchedules = {}): Promise<SystemReply> {
    return this.dispatcher.handle(++this.id, { op: "act", node: this.node, nowNs: this.now, action, schedules });
  }

  /** Delivers `msg` (addressed to this node) as tear's switch would. */
  deliver(msg: Message, schedules: StepSchedules = {}): Promise<SystemReply> {
    const deliver: WireMessage = { ...msg, seq: ++this.seq };
    return this.dispatcher.handle(++this.id, { op: "turn", node: this.node, nowNs: this.now, deliver, schedules });
  }

  timers(nowNs: bigint, schedules: StepSchedules = {}): Promise<SystemReply> {
    this.now = nowNs;
    return this.dispatcher.handle(++this.id, { op: "turn", node: this.node, nowNs, timers: true, schedules });
  }

  settle(): Promise<SystemReply> {
    return this.dispatcher.handle(++this.id, { op: "settle", node: this.node, nowNs: this.now });
  }

  close(): Promise<SystemReply> {
    open.delete(this);
    return this.dispatcher.handle(++this.id, { op: "close" });
  }
}

/** A request message from `from` to this node. */
export function request(
  from: string,
  conn: string,
  to: string,
  method: string,
  url: string,
  body: unknown = null,
): Message {
  return {
    conn,
    from,
    to,
    kind: "request",
    method,
    url,
    headers: body === null ? {} : { "content-type": "application/json" },
    body: body === null ? null : { text: JSON.stringify(body) },
  };
}

export function textOf(m: Message): string {
  if ((m.kind === "response" && "body" in m) || m.kind === "chunk") {
    return "text" in m.body ? m.body.text : Buffer.from(m.body.bytes, "base64").toString("utf8");
  }
  throw new Error(`no body on ${m.kind}`);
}

export function errorOf(reply: SystemReply): { kind: string; message: string } {
  if (reply.ok) throw new Error(`expected a failure, got ok: ${JSON.stringify(resultOf(reply))}`);
  return reply.error;
}

export function resultOf(reply: SystemReply): unknown {
  return "result" in reply ? reply.result : undefined;
}

export function expectOk(reply: SystemReply): SystemReply {
  if (!reply.ok) throw new Error(`request failed: ${reply.error.kind}: ${reply.error.message}`);
  return reply;
}
