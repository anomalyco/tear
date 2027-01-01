/**
 * A tiny in-process switch for the adapter's tests: one `cloudflare()` host behind its real
 * `SystemHostDispatcher`, messages queued with global `seq` numbers and delivered oldest first
 * (or one at a time), requests to the fake `payments` service held for the test to answer, and
 * responses to `client` collected.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effect } from "@tear/host/effect";
import {
  type Message,
  type Schedule,
  type SystemReply,
  type SystemRequest,
  SystemHostDispatcher,
  TEAR_EPOCH_NS,
  type WireMessage,
} from "@tear/host/system";
import { type CloudflareHost, type CloudflareOptions, cloudflare } from "../src/index.ts";
import { efx } from "./fixtures/efx.ts";

export const URLS = { worker: "http://worker.tear.test", payments: "http://payments.tear.test" };
export const MS = 1_000_000n;
export const T0 = TEAR_EPOCH_NS;
export const T0_MS = Number(T0 / MS);

export const WRANGLER = new URL("./fixtures/wrangler.toml", import.meta.url);

/** The fixture host: plain classes on a patched runtime, unless `pure` (`Efx` as Effect). */
export function fixtureHost(opts: { pure?: boolean } & Partial<CloudflareOptions> = {}): CloudflareHost {
  return cloudflare({
    wrangler: WRANGLER,
    runtime: opts.pure === true ? effect() : effect({ patchBuiltins: true }),
    durableObjects: opts.pure === true ? { Efx: efx } : {},
    env: ({ urls }) => ({ PAYMENTS_URL: urls["payments"] }),
    ...opts,
  });
}

export class Rig {
  readonly d: SystemHostDispatcher;
  T = T0;
  private id = 0;
  private seq = 0n;
  private conn = 0;
  queue: WireMessage[] = [];
  payments: Message[] = [];
  client: Message[] = [];
  replies: SystemReply[] = [];
  nodes: string[] = [];
  dataDir = "";

  readonly host: CloudflareHost;

  constructor(host: CloudflareHost) {
    this.host = host;
    this.d = new SystemHostDispatcher(host.adapter, host.runtime);
  }

  get platform() {
    return this.host.adapter;
  }

  async handle(req: SystemRequest): Promise<SystemReply> {
    const reply = await this.d.handle(++this.id, req);
    this.replies.push(reply);
    for (const n of reply.nodes) this.nodes.push(n.name);
    for (const m of reply.out) {
      if (m.to === "payments") this.payments.push(m);
      else if (m.to === "client") this.client.push(m);
      else this.queue.push({ ...m, seq: ++this.seq });
    }
    return reply;
  }

  async open(seed = 1n, dataDir?: string, restart = false, sharedDir?: string, recordDir?: string): Promise<SystemReply> {
    this.dataDir = dataDir ?? mkdtempSync(join(tmpdir(), "tear-cf-"));
    const reply = await this.handle({
      op: "open",
      seed,
      nowNs: this.T,
      nodes: ["worker"],
      urls: URLS,
      dataDir: this.dataDir,
      ...(sharedDir === undefined ? {} : { sharedDir }),
      ...(recordDir === undefined ? {} : { recordDir }),
      bug: null,
      restart,
    });
    if (!reply.ok) throw new Error(`open failed: ${reply.error.message}`);
    return reply;
  }

  /** A model action on a node. */
  async act(node: string, action: unknown, platform?: Schedule): Promise<SystemReply> {
    return this.handle({ op: "act", node, nowNs: this.T, action, schedules: platform === undefined ? {} : { platform } });
  }

  /** Opens a WebSocket from `client` to the Worker. */
  wsOpen(path: string, headers?: Record<string, string>): string {
    const conn = `client/${++this.conn}`;
    this.queue.push({ conn, from: "client", to: "worker", kind: "ws-open", url: `${URLS.worker}${path}`, protocols: [], ...(headers === undefined ? {} : { headers }), seq: ++this.seq });
    return conn;
  }

  wsSend(conn: string, text: string): void {
    this.queue.push({ conn, from: "client", to: "worker", kind: "ws-message", body: { text }, seq: ++this.seq });
  }

  wsClose(conn: string, code = 1000, reason = ""): void {
    this.queue.push({ conn, from: "client", to: "worker", kind: "ws-close", code, reason, seq: ++this.seq });
  }

  /** The client's connection dies without a close handshake (an abnormal termination). */
  wsReset(conn: string, reason = "connection reset"): void {
    this.queue.push({ conn, from: "client", to: "worker", kind: "reset", reason, seq: ++this.seq });
  }

  /** Frames that reached `client` on `conn`, in order. */
  frames(conn: string): string[] {
    return this.client.filter((m) => m.conn === conn).map((m) => (m.kind === "ws-message" && "text" in m.body ? m.body.text : m.kind === "ws-close" ? `close:${m.code}:${m.reason}` : m.kind));
  }

  /** Queues a request from `client` to the Worker. */
  send(path: string, method = "POST", body = ""): string {
    const conn = `client/${++this.conn}`;
    this.queue.push({
      conn,
      from: "client",
      to: "worker",
      kind: "request",
      method,
      url: `${URLS.worker}${path}`,
      headers: {},
      body: method === "GET" ? null : { text: body },
      seq: ++this.seq,
    });
    return conn;
  }

  /** Delivers the oldest queued message. */
  async next(platform?: Schedule): Promise<SystemReply> {
    const m = this.queue.shift();
    if (m === undefined) throw new Error("nothing queued");
    return this.handle({ op: "turn", node: m.to, nowNs: this.T, deliver: m, schedules: platform === undefined ? {} : { platform } });
  }

  /** Delivers queued messages oldest first until none are left; stops at the first failure. */
  async run(platform?: Schedule): Promise<SystemReply[]> {
    const out: SystemReply[] = [];
    while (this.queue.length > 0) {
      const r = await this.next(platform);
      out.push(r);
      if (!r.ok) break;
    }
    return out;
  }

  /** Answers a held payments request. */
  pay(m: Message, status = 200, text = "ok"): void {
    this.payments = this.payments.filter((x) => x !== m);
    this.queue.push({ conn: m.conn, from: "payments", to: m.from, kind: "response", status, headers: {}, body: { text }, seq: ++this.seq });
  }

  /** Queues a message from a peer or fake service, numbered as the switch numbers it. */
  sendFrom(m: Message): WireMessage {
    const msg = { ...m, seq: ++this.seq } as WireMessage;
    this.queue.push(msg);
    return msg;
  }

  async timers(node: string, nowNs = this.T, platform?: Schedule): Promise<SystemReply> {
    this.T = nowNs;
    return this.handle({ op: "turn", node, nowNs, timers: true, schedules: platform === undefined ? {} : { platform } });
  }

  async settle(node: string): Promise<SystemReply> {
    return this.handle({ op: "settle", node, nowNs: this.T });
  }

  async evict(node: string): Promise<SystemReply> {
    return this.handle({ op: "evict", node, nowNs: this.T });
  }

  async close(): Promise<void> {
    await this.handle({ op: "close" });
  }

  /** The text of the response on `conn`, if it arrived. */
  response(conn: string): { status: number; text: string } | null {
    const m = this.client.find((x) => x.conn === conn);
    if (m === undefined || m.kind !== "response" || !("body" in m)) return null;
    return { status: m.status, text: "text" in m.body ? m.body.text : "" };
  }
}
