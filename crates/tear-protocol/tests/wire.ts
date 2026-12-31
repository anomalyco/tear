/**
 * The TypeScript side of `wire.rs`: round-trips frames through `@tear/host/system`'s codec
 * (protocol v4).
 *
 *   bun wire.ts requests <in> <out>   decodes each request line and encodes it again
 *   bun wire.ts replies <in> <out>    decodes each reply line and encodes it again
 *   bun wire.ts make-replies <out>    writes replies covering every field and message kind
 *   bun wire.ts driver-requests <in> <out>  decodes each driver request and encodes it again
 */
import {
  decodeDriverRequest,
  decodeSystemReply,
  decodeSystemRequest,
  encodeDriverRequest,
  encodeSystemReply,
  encodeSystemRequest,
  type Message,
  type SystemReply,
} from "../../../hosts/typescript/src/system/protocol.ts";

const [mode, a, b] = process.argv.slice(2);
const lines = async (path: string) => (await Bun.file(path).text()).split("\n").filter((l) => l.length > 0);

const empty = { decisions: [], forced: 0 };
const fields = {
  idle: true as const,
  out: [] as Message[],
  nextTimerNs: null,
  timers: {},
  events: [],
  done: [],
  decisions: { platform: empty, runtime: empty },
  nodes: [],
};
const every: Message[] = [
  { conn: "tui/1", from: "tui", to: "server", kind: "request", method: "POST", url: "http://server.tear.test/session/s1/message", headers: { "content-type": "application/json" }, body: { text: '{"text":"hi"}' } },
  { conn: "tui/0", from: "tui", to: "server", kind: "request", method: "GET", url: "http://server.tear.test/event", headers: {}, body: null },
  { conn: "tui/0", from: "server", to: "tui", kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true },
  { conn: "tui/1", from: "server", to: "tui", kind: "response", status: 201, headers: {}, body: { bytes: "AAEC/w==" } },
  { conn: "tui/5", from: "server", to: "tui", kind: "response", status: 200, headers: { "content-type": "text/plain", "set-cookie": ["a=1; Path=/", "b=2; HttpOnly"] }, body: { text: "ok" } },
  { conn: "tui/0", from: "server", to: "tui", kind: "chunk", body: { text: 'data: {"type":"session.busy"}\n\n' } },
  { conn: "tui/0", from: "server", to: "tui", kind: "end" },
  { conn: "server/2", from: "server", to: "llm", kind: "reset", reason: "aborted" },
  { conn: "tui/8", from: "server", to: "tui", kind: "reset", reason: "server isn't serving (no Bun.serve)", refused: true },
  { conn: "tui/3", from: "tui", to: "server", kind: "ws-open", url: "ws://server.tear.test/ws", protocols: ["chat"] },
  { conn: "tui/3", from: "server", to: "tui", kind: "ws-accept", protocol: null },
  { conn: "tui/3", from: "tui", to: "server", kind: "ws-message", body: { text: "ping ☃" } },
  { conn: "tui/3", from: "tui", to: "server", kind: "ws-ping", body: { text: "nonce" } },
  { conn: "tui/3", from: "server", to: "tui", kind: "ws-pong", body: { text: "nonce" } },
  { conn: "tui/3", from: "server", to: "tui", kind: "ws-pong" },
  { conn: "tui/3", from: "server", to: "tui", kind: "ws-close", code: 1006, reason: "" },
  { conn: "worker/1", from: "worker", to: "do:Inventory/a", kind: "call", target: "Inventory", method: "hold", args: [1, { seat: "A1" }] },
  { conn: "worker/1", from: "do:Inventory/a", to: "worker", kind: "call-return", result: null },
  { conn: "worker/1", from: "do:Inventory/a", to: "worker", kind: "call-return", error: "sold out" },
  { conn: "worker/4", from: "worker", to: "jobs", kind: "enqueue", queue: "jobs", body: { text: "x" } },
  { conn: "worker/5", from: "worker", to: "do:Inventory/a", kind: "request", method: "GET", url: "http://do.internal/cf", headers: {}, body: null, cf: true },
  { conn: "worker/6", from: "worker", to: "do:Inventory/a", kind: "ws-open", url: "ws://do.internal/ws", protocols: [], cf: true },
  { conn: "worker/7", from: "worker", to: "do:Inventory/a", kind: "ws-open", url: "ws://do.internal/ws", protocols: [], headers: { authorization: "Bearer t" } },
];

const replies: SystemReply[] = [
  { id: 1, ok: true, ...fields },
  {
    id: 12,
    ok: true,
    result: { submitted: true, nested: { list: [1, 2.5, "x"], none: null } },
    ...fields,
    out: every,
    nextTimerNs: 1767225600250000000n,
    timers: { tui: 1767225600250000000n, "do:Inventory/a": null },
    events: [
      { node: "tui", name: "submitted", tNs: 1767225600000000000n },
      { node: "server", name: "prompt.started", tNs: 1767225600000000001n, data: { aborted: false } },
      { node: "server", name: "nulled", tNs: 1n, data: null },
    ],
    done: [
      { id: 3, result: null },
      { id: 4, result: { submitted: true } },
      { id: 5, error: "node tui was evicted" },
    ],
    decisions: {
      platform: { decisions: [{ pick: 0, runnable: ["gate-a", "gate-b"] }], forced: 1 },
      runtime: { decisions: [{ pick: 1, runnable: ["1", "2"] }], labels: { "1": "log", "2": "metrics" }, forced: 3 },
    },
    nodes: [{ name: "do:Inventory/a" }],
  },
  { id: 13, ok: true, pending: true, ...fields },
  { id: 14, ok: false, error: { kind: "unhooked-traffic", message: "fetch to https://example.com" }, ...fields, out: every.slice(0, 1) },
  { id: 9007199254740991, ok: false, error: { kind: "settle-did-work", message: "sent 1 message(s)" }, ...fields },
  {
    id: 15,
    ok: false,
    error: {
      kind: "assert",
      message: "committed-agrees: 1 != 2",
      stack: "at check (test.ts:9:3)",
      failure: { name: "committed-agrees", message: "1 != 2", expected: 2, observed: 1, pattern: { committed: 2 }, knownBug: true },
    },
    ...fields,
    state: { committed: 1 },
  },
  { id: 16, ok: true, result: { tests: [{ id: "rare-path-ts", description: "six deep", maxSteps: 24, bug: "abort_drops_commit", services: ["llm"], hosts: ["client", "edge"], concurrency: 3, allowPending: true }, { id: "plain", hosts: ["app"] }] }, ...fields },
  { id: 17, ok: true, result: { choices: [{ weight: 3, action: { op: "Commit" } }, { name: "note", gen: { kind: "string", charset: "alphanumeric" } }] }, ...fields, state: { committed: 0 } },
  { id: 18, ok: true, result: { failures: [{ name: "committed-agrees", message: "1 != 2", expected: 2, observed: 1, pattern: { committed: 2 }, knownBug: true }], state: { committed: 1 } }, ...fields },
  {
    id: 19,
    ok: true,
    commands: [
      { serviceReply: { service: "llm", call: "llm#1", part: { kind: "end" } } },
      { env: { kind: "advance", by: { ms: 10 } } },
      { send: { host: "edge", action: { kind: "ping" }, id: "edge#1" } },
    ],
    ...fields,
    state: { committed: 2 },
    labels: [{ tag: "rewrite-interrupted" }, { tag: "phase-b", category: "phase" }],
  },
];

switch (mode) {
  case "requests": {
    const out = (await lines(a!)).map((l) => {
      const { id, request } = decodeSystemRequest(l);
      return encodeSystemRequest(id, request);
    });
    await Bun.write(b!, out.join(""));
    break;
  }
  case "replies": {
    const out = (await lines(a!)).map((l) => encodeSystemReply(decodeSystemReply(l)));
    await Bun.write(b!, out.join(""));
    break;
  }
  case "make-replies":
    await Bun.write(a!, replies.map(encodeSystemReply).join(""));
    break;
  case "driver-requests": {
    const out = (await lines(a!)).map((l) => {
      const { id, request } = decodeDriverRequest(l);
      return encodeDriverRequest(id, request);
    });
    await Bun.write(b!, out.join(""));
    break;
  }
  default:
    throw new Error("unknown mode " + mode);
}
