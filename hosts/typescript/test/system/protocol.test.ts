import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import {
  MAX_PCT_DEPTH,
  MESSAGE_KINDS,
  type Message,
  ProtocolError,
  type SystemReply,
  type SystemRequest,
  TEAR_EPOCH_NS,
  type WireMessage,
  type ActResult,
  type ChoiceWire,
  type Command,
  type DriverReply,
  type DriverRequest,
  type DriverWorld,
  type FailureWire,
  type OpenCall,
  type Sent,
  type TestInfo,
  choiceToJson,
  decodeChoice,
  decodeTestInfo,
  decodeDriverReply,
  decodeDriverRequest,
  decodeMessage,
  decodeSystemReply,
  decodeSystemRequest,
  decodeWireMessage,
  encodeDriverReply,
  encodeDriverRequest,
  encodeSystemReply,
  encodeSystemRequest,
  messageToJson,
  testInfoToJson,
} from "../../src/system/protocol.ts";

/** Past 2^53: a JSON number would lose it. */
const BIG = 18_446_744_073_709_551_615n; // u64::MAX
const NEAR = 9_007_199_254_740_993n; // 2^53 + 1

const base = { conn: "tui/1", from: "tui", to: "server" } as const;
const messages: Message[] = [
  { ...base, kind: "request", method: "POST", url: "http://server.tear.test/session/s1/message", headers: { "content-type": "application/json" }, body: { text: '{"text":"hi"}' } },
  { ...base, kind: "request", method: "GET", url: "http://server.tear.test/event", headers: {}, body: null },
  { ...base, kind: "response", status: 200, headers: {}, body: { bytes: "AAEC/w==" } },
  { ...base, kind: "response", status: 200, headers: { "content-type": "text/event-stream" }, stream: true },
  { ...base, kind: "chunk", body: { text: "data: {}\n\n" } },
  { ...base, kind: "end" },
  { ...base, kind: "reset", reason: "aborted" },
  { ...base, kind: "reset", reason: "server isn't serving (no Bun.serve)", refused: true },
  { ...base, kind: "ws-open", url: "ws://server.tear.test/ws", protocols: ["chat"] },
  { ...base, kind: "ws-accept", protocol: "chat" },
  { ...base, kind: "ws-accept", protocol: null },
  { ...base, kind: "ws-message", body: { text: "hello" } },
  { ...base, kind: "ws-message", body: { bytes: "3q2+7w==" } },
  { ...base, kind: "ws-ping" },
  { ...base, kind: "ws-ping", body: { text: "nonce" } },
  { ...base, kind: "ws-ping", body: { text: "" } },
  { ...base, kind: "ws-pong" },
  { ...base, kind: "ws-pong", body: { bytes: "3q2+7w==" } },
  { ...base, kind: "ws-pong", body: { bytes: "" } },
  { ...base, kind: "ws-close", code: 1006, reason: "cut" },
  { ...base, kind: "call", target: "do:Inventory/concert-42", method: "hold", args: [1, { seat: "A1" }] },
  { ...base, kind: "call-return", result: { held: true } },
  { ...base, kind: "call-return", result: null },
  { ...base, kind: "call-return", error: "sold out" },
  { ...base, kind: "enqueue", queue: "emails", body: { text: "welcome" } },
  { ...base, kind: "request", method: "GET", url: "http://server.tear.test/forward", headers: {}, body: null, cf: true },
  { ...base, kind: "ws-open", url: "ws://server.tear.test/forward", protocols: [], cf: true },
  { ...base, kind: "ws-open", url: "ws://server.tear.test/forward", protocols: [], headers: { authorization: "Bearer t" } },
];

const call: OpenCall = {
  id: "llm#1",
  service: "llm",
  method: "POST",
  path: "/v1/chat",
  headers: { "content-type": "application/json", "set-cookie": ["a=1; Path=/", "b=2; HttpOnly"] },
  body: { messages: [{ role: "user", content: "hi" }] },
  started: true,
};
const pendingCall: OpenCall = {
  id: "llm#2",
  service: "llm",
  method: "GET",
  path: "/v1/models",
  headers: {},
  body: null,
  started: false,
};

const roundTrip = (r: SystemRequest) => decodeSystemRequest(encodeSystemRequest(42, r));

function rejects(line: string | object, match: string | RegExp): void {
  const text = typeof line === "string" ? line : JSON.stringify(line);
  expect(() => decodeSystemRequest(text)).toThrow(ProtocolError);
  expect(() => decodeSystemRequest(text)).toThrow(match);
}

describe("system protocol messages", () => {
  test("every message kind round-trips, sent (no seq) and delivered (seq past 2^53)", () => {
    expect(new Set(messages.map((m) => m.kind))).toEqual(new Set(MESSAGE_KINDS));
    for (const m of messages) {
      expect(decodeMessage(JSON.parse(JSON.stringify(messageToJson(m))))).toEqual(m);
      const wire: WireMessage = { ...m, seq: NEAR };
      const json = JSON.parse(JSON.stringify(messageToJson(wire)));
      expect(json.seq).toBe("9007199254740993");
      expect(decodeWireMessage(json)).toEqual(wire);
    }
  });

  test("messages are validated strictly", () => {
    const ok = messageToJson(messages[0]!);
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ ...ok, seq: "1" }, /no 'seq'/],
      [{ ...ok, kind: "telepathy" }, /unknown message kind/],
      [{ ...ok, extra: 1 }, /unknown field 'extra'/],
      [{ ...ok, cf: false }, /'cf' must be true/],
      [{ ...ok, body: "raw" }, /must be an object/],
      [{ ...ok, body: { text: "a", bytes: "" } }, /\{ text \} or \{ bytes \}/],
      [{ ...ok, body: { bytes: "not base64!" } }, /base64/],
      [{ ...ok, headers: { n: 1 } }, /headers.n' must be a string or an array/],
      [{ ...ok, conn: "" }, /must not be empty/],
      [{ ...messageToJson(messages[2]!), stream: true }, /'body' or 'stream'/],
      [{ ...messageToJson(messages[2]!), status: 42 }, /status/],
      [{ conn: "c", from: "a", to: "b", kind: "call-return", result: 1, error: "x" }, /exactly one/],
      [{ conn: "c", from: "a", to: "b", kind: "call-return" }, /exactly one/],
      [{ conn: "c", from: "a", to: "b", kind: "ws-close", code: 1006 }, /missing field 'reason'/],
      [{ conn: "c", from: "a", to: "b", kind: "ws-ping", body: { text: "x".repeat(126) } }, /at most 125 bytes/],
      [{ conn: "c", from: "a", to: "b", kind: "ws-pong", body: { bytes: Buffer.alloc(126).toString("base64") } }, /at most 125 bytes/],
    ];
    for (const [value, match] of bad) expect(() => decodeMessage(value)).toThrow(match);
    expect(() =>
      decodeMessage({ conn: "c", from: "a", to: "b", kind: "ws-ping", body: { text: "é".repeat(63) } }),
    ).toThrow(/at most 125 bytes/);
    expect(() =>
      decodeMessage({ conn: "c", from: "a", to: "b", kind: "ws-ping", body: { text: "é".repeat(62) + "a" } }),
    ).not.toThrow();
    expect(() =>
      messageToJson({ conn: "c", from: "a", to: "b", kind: "ws-ping", body: { text: "x".repeat(126) } }),
    ).toThrow(/at most 125 bytes/);
    for (const kind of ["ws-open", "response"] as const) {
      const m = messages.find((x) => x.kind === kind)!;
      expect(() => messageToJson({ ...m, headers: { "x-one": ["only-one"] } } as Message)).toThrow(/headers.x-one' must be a string or an array/);
    }
    expect(() =>
      messageToJson({ conn: "c", from: "a", to: "b", kind: "ws-pong", body: { bytes: Buffer.alloc(125).toString("base64") } }),
    ).not.toThrow();
    expect(() => decodeWireMessage(ok)).toThrow(/missing field 'seq'/);
    expect(() => decodeWireMessage({ ...ok, seq: 41 })).toThrow(/decimal u64 string/);
    expect(() => decodeWireMessage({ ...ok, seq: "041" })).toThrow(/decimal u64 string/);
    expect(() => decodeWireMessage({ ...ok, seq: (BIG + 1n).toString() })).toThrow(/64 bits/);
  });
});

describe("repeated headers (S3-08)", () => {
  const cookies = { "content-type": "text/plain", "set-cookie": ["session=abc; Path=/; HttpOnly", "theme=dark; Path=/"] };
  const response: Message = { ...base, kind: "response", status: 200, headers: cookies, body: { text: "ok" } };

  test("a header sent several times is an array of its values, in order, and round-trips", () => {
    for (const m of [response, { ...base, kind: "request", method: "GET", url: "http://server.tear.test/", headers: cookies, body: null } as Message]) {
      const json = JSON.parse(JSON.stringify(messageToJson(m)));
      expect(json.headers).toEqual(cookies);
      expect(decodeMessage(json)).toEqual(m);
    }
  });

  test("an array is two or more strings; anything else is refused, as Rust refuses it", () => {
    const ok = messageToJson(response);
    const sparse = [, "b"];
    for (const bad of [[], ["only"], null, ["a", 1], ["a", null], 7, { v: "x" }, Array(2), sparse]) {
      expect(() => decodeMessage({ ...ok, headers: { "set-cookie": bad } })).toThrow(/headers.set-cookie' must be a string or an array of two or more strings/);
      const sent = { ...response, headers: { "set-cookie": bad } } as unknown as Message;
      expect(() => messageToJson(sent)).toThrow(/headers.set-cookie' must be a string or an array of two or more strings/);
    }
  });
});

describe("system protocol requests", () => {
  test("every op round-trips, with u64 fields as decimal strings read back exactly", () => {
    const requests: SystemRequest[] = [
      { op: "describe" },
      {
        op: "open",
        test: "rare-path-ts",
        seed: BIG,
        nowNs: TEAR_EPOCH_NS,
        nodes: ["tui", "server"],
        urls: { server: "http://server.tear.test", llm: "http://127.0.0.1:4100" },
        dataDir: "/tmp/trial-1/tui",
        sharedDir: "/tmp/trial-1/shared",
        recordDir: "/tmp/rec/tui",
        bug: "response-clobbers-sse",
        restart: false,
      },
      { op: "open", seed: 0n, nowNs: TEAR_EPOCH_NS, nodes: [], urls: {}, dataDir: "", bug: null, restart: true },
      {
        op: "act",
        node: "tui",
        nowNs: TEAR_EPOCH_NS,
        action: { kind: "type", text: "hi" },
        schedules: { runtime: { strategy: "pct", seed: BIG, depth: 3, points: 12 }, platform: { replay: [{ at: 0, pick: 1, among: ["a", "b"], nth: 2 }] } },
      },
      { op: "act", node: "tui", nowNs: TEAR_EPOCH_NS, action: null, schedules: {} },
      { op: "choices", nowNs: TEAR_EPOCH_NS, calls: [call, pendingCall] },
      { op: "choices", nowNs: TEAR_EPOCH_NS, calls: [] },
      { op: "check", nowNs: TEAR_EPOCH_NS, calls: [call] },
      { op: "check", nowNs: TEAR_EPOCH_NS, calls: [] },
      { op: "reply", node: "app", nowNs: TEAR_EPOCH_NS, calls: [call] },
      { op: "turn", node: "server", nowNs: TEAR_EPOCH_NS, deliver: { ...messages[0]!, to: "server", seq: NEAR }, schedules: {} },
      { op: "turn", node: "server", nowNs: TEAR_EPOCH_NS + 10_000_000_000n, timers: true, schedules: { runtime: { strategy: "random", seed: 9n } } },
      { op: "settle", node: "tui", nowNs: BIG },
      { op: "evict", node: "do:Inventory/concert-42", nowNs: TEAR_EPOCH_NS },
      { op: "close" },
    ];
    for (const r of requests) expect(roundTrip(r)).toEqual({ id: 42, request: r });

    const line = encodeSystemRequest(12, requests.find((r) => r.op === "act")!);
    expect(JSON.parse(line)).toMatchObject({ v: 4, id: 12, op: "act", nowNs: "1767225600000000000", schedules: { runtime: { seed: "18446744073709551615" } } });
    const decoded = roundTrip(requests.find((r) => r.op === "open" && r.test !== undefined)!).request;
    expect(decoded.op === "open" && decoded.seed).toBe(BIG);
    expect(decoded.op === "open" && decoded.seed > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  test("requests are validated strictly, never coerced", () => {
    const act = { v: 4, id: 3, op: "act", node: "tui", nowNs: "1767225600000000000", action: 1, schedules: {} };
    rejects("not json", /invalid JSON/);
    rejects("[1]", /JSON object/);
    rejects({ ...act, id: "3" }, /invalid id/);
    rejects({ ...act, v: 1 }, /unsupported protocol version: 1/);
    rejects({ ...act, op: "teleport" }, /unknown op/);
    rejects({ ...act, nowNs: 1767225600000000000 }, /'nowNs' must be a decimal u64 string/);
    rejects({ ...act, nowNs: "-1" }, /decimal u64/);
    rejects({ ...act, nowNs: "1e9" }, /decimal u64/);
    rejects({ ...act, nowNs: "18446744073709551616" }, /64 bits/);
    rejects({ ...act, node: "" }, /must not be empty/);
    rejects({ ...act, schedule: {} }, /unknown field 'schedule'/);
    rejects({ v: 4, id: 3, op: "act", node: "tui", nowNs: "1", schedules: {} }, /missing field 'action'/);
    rejects({ ...act, schedules: undefined }, /missing field 'schedules'/);
    rejects({ ...act, schedules: { switch: {} } }, /unknown field 'switch'/);
    rejects({ ...act, schedules: { runtime: null } }, /must be a schedule object/);
    rejects({ ...act, schedules: { runtime: { strategy: "chaos", seed: "1" } } }, /strategy/);
    const turn = { v: 4, id: 4, op: "turn", node: "server", nowNs: "1", schedules: {} };
    rejects(turn, /exactly one of 'deliver' or 'timers'/);
    rejects({ ...turn, timers: false }, /'timers' must be true/);
    rejects({ ...turn, timers: true, deliver: {} }, /exactly one/);
    rejects({ ...turn, deliver: { ...messageToJson({ ...messages[0]!, to: "tui", seq: 1n }) } }, /addressed to 'tui', not 'server'/);
    const open = { v: 4, id: 1, op: "open", seed: "1", nowNs: "1", nodes: ["a"], urls: {}, dataDir: "/d", bug: null, restart: false };
    rejects({ ...open, seed: 1 }, /'seed' must be a decimal u64 string/);
    rejects({ ...open, nodes: ["a", "a"] }, /duplicates/);
    rejects({ ...open, bug: undefined }, /missing field 'bug'/);
    rejects({ ...open, restart: "no" }, /boolean/);
    rejects({ ...open, urls: { a: 1 } }, /urls.a' must be a string/);
    rejects({ ...open, sharedDir: null }, /'sharedDir' must be a string/);
    rejects({ ...act, sharedDir: "/s" }, /unknown field 'sharedDir'/);
    rejects({ ...open, recordDir: null }, /'recordDir' must be a string/);
    rejects({ ...act, recordDir: "/r" }, /unknown field 'recordDir'/);
    rejects({ v: 4, id: 9, op: "close", recordDir: "/r" }, /unknown field 'recordDir'/);
    rejects({ v: 4, id: 9, op: "close", node: "x" }, /unknown field 'node'/);
    try {
      decodeSystemRequest(JSON.stringify({ ...act, nowNs: 5 }));
    } catch (err) {
      expect((err as ProtocolError).id).toBe(3);
    }
  });

  test("describe, open.test, choices and check are validated strictly", () => {
    const describe = { v: 4, id: 1, op: "describe" };
    rejects({ ...describe, nowNs: "1" }, /unknown field 'nowNs'/);
    rejects({ ...describe, node: "app" }, /unknown field 'node'/);
    expect(decodeSystemRequest(JSON.stringify(describe)).request).toEqual({ op: "describe" });

    const open = { v: 4, id: 1, op: "open", seed: "1", nowNs: "1", nodes: ["a"], urls: {}, dataDir: "/d", bug: null, restart: false };
    rejects({ ...open, test: 1 }, /'test' must be a string/);
    rejects({ ...open, test: "" }, /must not be empty/);
    expect(decodeSystemRequest(JSON.stringify({ ...open, test: "rare-path-ts" })).request).toMatchObject({ op: "open", test: "rare-path-ts" });

    const callJson = { id: "llm#1", service: "llm", method: "POST", path: "/v1/chat", headers: { "content-type": "application/json" }, body: { messages: [] }, started: true };
    const choices = { v: 4, id: 2, op: "choices", nowNs: "1", calls: [callJson] };
    rejects({ ...choices, node: "app" }, /unknown field 'node'/);
    rejects({ ...choices, nowNs: 1 }, /decimal u64/);
    rejects({ ...choices, calls: undefined }, /missing field 'calls'/);
    rejects({ ...choices, calls: [1] }, /must be an object/);
    rejects({ ...choices, calls: [{ ...callJson, service: "" }] }, /must not be empty/);
    rejects({ ...choices, calls: [{ ...callJson, headers: { a: 1 } }] }, /headers.a' must be a string or an array/);
    rejects({ ...choices, calls: [{ ...callJson, body: undefined }] }, /missing field 'body'/);
    rejects({ ...choices, calls: [{ ...callJson, started: "yes" }] }, /boolean/);
    rejects({ ...choices, calls: [{ ...callJson, extra: 1 }] }, /unknown field 'extra'/);
    rejects({ ...choices, calls: [{ ...callJson, id: "" }] }, /must not be empty/);
    rejects({ ...choices, calls: [{ ...callJson, path: "" }] }, /must not be empty/);
    rejects({ ...choices, calls: [{ ...callJson, headers: { "": "x" } }] }, /header name must not be empty/);
    rejects({ ...choices, calls: [callJson, callJson] }, /twice/);
    expect(() => encodeSystemRequest(2, { op: "choices", nowNs: 1n, calls: [{ ...call, id: "" }] })).toThrow(/must not be empty/);
    expect(() => encodeSystemRequest(2, { op: "choices", nowNs: 1n, calls: [call, call] })).toThrow(/twice/);

    const check = { v: 4, id: 3, op: "check", nowNs: "1", calls: [] };
    rejects({ ...check, node: "app" }, /unknown field 'node'/);
    rejects({ ...check, calls: undefined }, /missing field 'calls'/);
    rejects({ ...check, serviceAction: null }, /unknown field 'serviceAction'/);
    expect(decodeSystemRequest(JSON.stringify(check)).request).toEqual({ op: "check", nowNs: 1n, calls: [] });

    const turn = { v: 4, id: 4, op: "turn", node: "server", nowNs: "1", schedules: {} };
    rejects({ ...turn, timers: true, due: ["llm#1"] }, /unknown field 'due'/);
  });

  test("open names its test after its directories, and leaves it out when it has none", () => {
    const base = { op: "open", seed: 1n, nowNs: 2n, nodes: ["a"], urls: {}, dataDir: "/t/a", bug: null, restart: false } as const;
    expect(encodeSystemRequest(1, { ...base, test: "rare-path-ts" })).toBe(
      '{"v":4,"id":1,"op":"open","seed":"1","nowNs":"2","nodes":["a"],"urls":{},"dataDir":"/t/a","test":"rare-path-ts","bug":null,"restart":false}\n',
    );
    expect(encodeSystemRequest(2, base)).toBe(
      '{"v":4,"id":2,"op":"open","seed":"1","nowNs":"2","nodes":["a"],"urls":{},"dataDir":"/t/a","bug":null,"restart":false}\n',
    );
  });

  test("open carries sharedDir after dataDir when there is one, and leaves it out when not", () => {
    const base = { op: "open", seed: 1n, nowNs: 2n, nodes: ["a"], urls: {}, dataDir: "/t/a", bug: null, restart: false } as const;
    const withShared = encodeSystemRequest(1, { ...base, sharedDir: "/t/shared" });
    expect(withShared).toBe('{"v":4,"id":1,"op":"open","seed":"1","nowNs":"2","nodes":["a"],"urls":{},"dataDir":"/t/a","sharedDir":"/t/shared","bug":null,"restart":false}\n');
    const back = decodeSystemRequest(withShared).request;
    expect(back.op === "open" && back.sharedDir).toBe("/t/shared");
    const without = encodeSystemRequest(2, base);
    expect(without).not.toContain("sharedDir");
    const plain = decodeSystemRequest(without).request;
    expect(plain.op === "open" && "sharedDir" in plain).toBe(false);
  });

  test("open carries recordDir after sharedDir only while tear records", () => {
    const base = { op: "open", seed: 1n, nowNs: 2n, nodes: ["a"], urls: {}, dataDir: "/t/a", sharedDir: "/t/shared", bug: null, restart: false } as const;
    const recorded = encodeSystemRequest(1, { ...base, recordDir: "/rec/a" });
    expect(recorded).toBe('{"v":4,"id":1,"op":"open","seed":"1","nowNs":"2","nodes":["a"],"urls":{},"dataDir":"/t/a","sharedDir":"/t/shared","recordDir":"/rec/a","bug":null,"restart":false}\n');
    const back = decodeSystemRequest(recorded).request;
    expect(back.op === "open" && back.recordDir).toBe("/rec/a");
    const plain = decodeSystemRequest(encodeSystemRequest(2, base)).request;
    expect(plain.op === "open" && "recordDir" in plain).toBe(false);
  });

  test("a bigint inside an app value is refused, not stringified", () => {
    expect(() => encodeSystemRequest(1, { op: "act", node: "a", nowNs: 1n, action: { n: 1n }, schedules: {} })).toThrow(/bigint inside an app value/);
  });
});

describe("tests and choices", () => {
  test("TestInfo round-trips every field, and only its own", () => {
    const infos: TestInfo[] = [
      {
        id: "rare-path-ts",
        description: "uploads with a bug six steps deep",
        maxSteps: 24,
        bug: "abort_drops_commit",
        services: ["llm", "mail"],
        hosts: ["client", "edge"],
        concurrency: 3,
        allowPending: true,
        processes: 2,
      },
      { id: "plain", hosts: ["app"] },
      { id: "empty", description: "", services: [], hosts: ["app"], allowPending: false },
    ];
    for (const info of infos) expect(decodeTestInfo(testInfoToJson(info))).toEqual(info);
    expect(testInfoToJson({ id: "plain", hosts: ["app"] })).toEqual({ id: "plain", hosts: ["app"] });
    expect(() => decodeTestInfo({ id: "a", extra: 1, hosts: ["app"] })).toThrow(/unknown field 'extra'/);
    expect(() => decodeTestInfo({ id: "" })).toThrow(/'id' must not be empty/);
    expect(() => decodeTestInfo({ id: "a" })).toThrow(/missing field 'hosts'/);
    expect(() => decodeTestInfo({ id: "a", hosts: [] })).toThrow(/'hosts' must not be empty/);
    expect(() => decodeTestInfo({ id: "a", hosts: [""] })).toThrow(/names an empty host/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app", "app"] })).toThrow(/twice/);
    expect(() => decodeTestInfo({ id: "a", hosts: "app" })).toThrow(/array of strings/);
    expect(() => decodeTestInfo({ id: "a", maxSteps: 1.5, hosts: ["app"] })).toThrow(/maxSteps/);
    expect(() => decodeTestInfo({ id: "a", maxSteps: 0, hosts: ["app"] })).toThrow(/maxSteps/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], rounds: 1 })).toThrow(/unknown field 'rounds'/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], concurrency: 1 })).toThrow(/concurrency/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], concurrency: 0 })).toThrow(/concurrency/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], allowPending: "yes" })).toThrow(/boolean/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], processes: 0 })).toThrow(/processes/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], processes: 1.5 })).toThrow(/processes/);
    expect(() => testInfoToJson({ id: "a", hosts: ["app"], processes: 0 })).toThrow(/processes/);
    expect(testInfoToJson({ id: "a", hosts: ["app"], processes: 2 })).toEqual({ id: "a", hosts: ["app"], processes: 2 });
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], services: ["x", 1] })).toThrow(/array of strings/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], services: [""] })).toThrow(/empty service/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], bug: null })).toThrow(/must be a string/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], bug: "" })).toThrow(/must not be empty/);
    expect(() => testInfoToJson({ id: "a", hosts: ["app"], maxSteps: 0 })).toThrow(/maxSteps/);
    expect(() => testInfoToJson({ id: "a", hosts: ["app"], bug: "" })).toThrow(/must not be empty/);
    expect(() => testInfoToJson({ id: "a", hosts: ["app"], services: [""] })).toThrow(/must not be empty/);
    expect(() => testInfoToJson({ id: "a", hosts: ["app", "app"] })).toThrow(/twice/);
    expect(() => testInfoToJson({ id: "a", hosts: [] })).toThrow(/empty/);
    expect(() => testInfoToJson({ id: "a", hosts: ["app"], concurrency: 1 })).toThrow(/concurrency/);
  });

  test("choices round-trip exact actions and generators, weights first", () => {
    const choices: ChoiceWire[] = [
      { action: null },
      { weight: 3, action: { op: "Commit" } },
      { name: "note", gen: { kind: "object", fields: {} } },
      { weight: 10, name: "text", gen: { kind: "string", charset: "alphanumeric" } },
    ];
    for (const c of choices) expect(decodeChoice(choiceToJson(c))).toEqual(c);
    expect(choiceToJson(choices[1]!)).toEqual({ weight: 3, action: { op: "Commit" } });
    expect(() => decodeChoice({ action: 1, name: "x", gen: {} })).toThrow(/not both/);
    expect(() => decodeChoice({})).toThrow(/needs 'action'/);
    expect(() => decodeChoice({ weight: -1, action: 1 })).toThrow(/weight/);
    expect(() => decodeChoice({ weight: 0, action: 1 })).toThrow(/weight/);
    expect(() => choiceToJson({ weight: 0, action: 1 })).toThrow(/weight/);
    expect(() => decodeChoice({ name: "x", gen: [] })).toThrow(/must be an object/);
    expect(() => decodeChoice({ action: 1, extra: 1 })).toThrow(/unknown field 'extra'/);
    expect(() => choiceToJson({ name: "x", gen: null } as unknown as ChoiceWire)).toThrow(/must be an object/);
  });
});

describe("system protocol replies", () => {
  const fields = {
    idle: true as const,
    out: [messages[0]!, messages[4]!],
    nextTimerNs: NEAR,
    timers: { tui: NEAR, server: null },
    events: [
      { node: "tui", name: "submitted", tNs: TEAR_EPOCH_NS },
      { node: "tui", name: "flush", tNs: BIG, data: { n: 1 } },
    ],
    done: [
      { id: 7, result: { submitted: true } },
      { id: 8, error: "aborted" },
    ],
    decisions: {
      platform: { decisions: [{ pick: 1, runnable: ["7", "9"] }], labels: { "7": "gate a", "9": "gate b" }, forced: 2 },
      runtime: { decisions: [], forced: 0 },
      db: { decisions: [], forced: 0 },
    },
    nodes: [{ name: "do:Inventory/concert-42" }],
  };

  const tests: TestInfo[] = [
    {
      id: "rare-path-ts",
      description: "uploads with a bug six steps deep",
      maxSteps: 24,
      bug: "abort_drops_commit",
      services: ["llm"],
      hosts: ["client", "edge"],
      concurrency: 2,
      allowPending: true,
    },
    { id: "plain", hosts: ["app"] },
  ];
  const failures: FailureWire[] = [
    { name: "committed-agrees", message: "expected 1, observed 0", expected: 1, observed: 0 },
    { name: "shape", message: "did not match", pattern: { committed: 1 } },
    { name: "known", message: "planted bug", knownBug: true },
  ];
  const commands: Command[] = [
    { send: { host: "client", action: { kind: "pay", amount: 3 }, id: "client#1" } },
    { send: { host: "edge", action: null, id: "edge#1" } },
    { serviceReply: { service: "payments", call: "payments#1", part: { status: 200, json: { ok: true } } } },
    { env: { kind: "advance", ms: 250 } },
  ];

  test("ok, result, pending and failure replies round-trip; failures keep every field", () => {
    const replies: SystemReply[] = [
      { id: 1, ok: true, ...fields },
      { id: 2, ok: true, result: { submitted: true }, ...fields },
      { id: 3, ok: true, result: null, ...fields },
      { id: 4, ok: true, pending: true, ...fields },
      { id: 5, ok: false, error: { kind: "defect", message: "handler crashed" }, ...fields },
      { id: 6, ok: false, error: { kind: "settle-did-work", message: "sent 1 message" }, ...fields, nextTimerNs: null },
      {
        id: 7,
        ok: false,
        error: { kind: "defect", message: "TypeError: boom", stack: "at start (/app/host.ts:3:9)\nat open (/app/host.ts:9:2)" },
        ...fields,
        done: [{ id: 8, error: "RangeError: late", stack: "at act (/app/host.ts:7:11)" }],
      },
      { id: 8, ok: true, result: { tests }, ...fields },
      {
        id: 9,
        ok: true,
        result: {
          choices: [
            { action: { op: "Commit" } },
            { weight: 3, action: { op: "Begin" } },
            { name: "note", gen: { kind: "object", fields: { op: { kind: "const", value: "Note" } } } },
            { weight: 10, name: "text", gen: { kind: "string", charset: "alphanumeric" } },
          ],
        },
        ...fields,
      },
      { id: 10, ok: true, ...fields, state: { committed: 1 } },
      { id: 11, ok: true, result: { committed: 1 }, ...fields, state: { committed: 1, chunks: 2 } },
      { id: 12, ok: false, error: { kind: "assert", message: "committed-agrees", failure: failures[0]! }, ...fields, state: { committed: 0 } },
      { id: 13, ok: true, pending: true, ...fields, state: null },
      { id: 14, ok: true, ...fields, commands, state: { sent: 1 } },
      { id: 15, ok: false, error: { kind: "defect", message: "state.n is a bigint", phase: "state" }, ...fields, state: { n: 1 } },
    ];
    for (const r of replies) expect(decodeSystemReply(encodeSystemReply(r))).toEqual(r);
    expect(JSON.parse(encodeSystemReply(replies[14]!)).error).toEqual({
      kind: "defect",
      message: "state.n is a bigint",
      phase: "state",
    });
    const failure = JSON.parse(encodeSystemReply(replies[4]!));
    expect(failure).toMatchObject({
      v: 4,
      ok: false,
      idle: true,
      error: { kind: "defect" },
      nextTimerNs: "9007199254740993",
      timers: { tui: "9007199254740993", server: null },
      events: [{ tNs: "1767225600000000000" }, { tNs: "18446744073709551615" }],
      decisions: { platform: { decisions: [{ pick: 1, runnable: ["7", "9"] }], labels: { "7": "gate a" }, forced: 2 }, runtime: { decisions: [], forced: 0 } },
    });
    expect(failure.out).toHaveLength(2);
    expect(failure.nodes).toEqual([{ name: "do:Inventory/concert-42" }]);

    const described = JSON.parse(encodeSystemReply(replies[7]!));
    expect(described.result).toEqual({ tests });
    expect(described).not.toHaveProperty("state");
    const choices = JSON.parse(encodeSystemReply(replies[8]!));
    expect(choices.result.choices[1]).toEqual({ weight: 3, action: { op: "Begin" } });
    const checked = JSON.parse(encodeSystemReply(replies[9]!));
    expect(checked).not.toHaveProperty("result");
    expect(checked.state).toEqual({ committed: 1 });
    const asserted = JSON.parse(encodeSystemReply(replies[11]!));
    expect(asserted.error).toEqual({ kind: "assert", message: "committed-agrees", failure: failures[0] });
    expect(asserted.state).toEqual({ committed: 0 });
    expect(JSON.parse(encodeSystemReply(replies[12]!))).toMatchObject({ pending: true, state: null });

    const acted = JSON.parse(encodeSystemReply(replies[13]!));
    expect(Object.keys(acted)).toEqual(["v", "id", "ok", "idle", "out", "nextTimerNs", "timers", "events", "done", "decisions", "nodes", "commands", "state"]);
    expect(acted.commands).toEqual([
      { send: { host: "client", action: { kind: "pay", amount: 3 }, id: "client#1" } },
      { send: { host: "edge", action: null, id: "edge#1" } },
      { serviceReply: { service: "payments", call: "payments#1", part: { status: 200, json: { ok: true } } } },
      { env: { kind: "advance", ms: 250 } },
    ]);
    expect(acted.state).toEqual({ sent: 1 });
    expect(JSON.parse(encodeSystemReply({ id: 15, ok: true, ...fields, commands: [] }))).not.toHaveProperty("commands");
  });

  describe("half a character (a lone surrogate) is refused, never changed", () => {
    // "hello👋".slice(0, 6) keeps the emoji's high surrogate alone; tear refuses `\ud83d` as a malformed frame.
    const wave = "hello\u{1F44B}";
    const cut = wave.slice(0, 6);
    const reply = (result: unknown, state: unknown = null): SystemReply => ({ id: 1, ok: true, result, ...fields, state });
    const refused = /holds half a character \(a lone surrogate\) and can't be sent as JSON: /;
    const raw = (json: string): unknown => (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(json);

    test("in a reply's result, the message names its key and shows the string", () => {
      expect(() => encodeSystemReply(reply({ label: cut }))).toThrow(
        'the app string at key "label" holds half a character (a lone surrogate) and can\'t be sent as JSON: "hello\\ud83d"',
      );
    });

    test("in state, an array and a lone low half", () => {
      expect(() => encodeSystemReply(reply(null, { label: cut }))).toThrow(refused);
      expect(() => encodeSystemReply(reply(["\uDC4B"]))).toThrow(refused);
    });

    test("in a boxed string, one from another realm, one whose toString JSON reads, and raw JSON, escaped or not", () => {
      expect(() => encodeSystemReply(reply(new String(cut)))).toThrow(refused);
      expect(() => encodeSystemReply(reply(runInNewContext("new String(cut)", { cut })))).toThrow(refused);
      expect(() => encodeSystemReply(reply(Object.assign(new String("ok"), { toString: () => cut })))).toThrow(refused);
      expect(() => encodeSystemReply(reply({ label: raw('"\\uD83D"') }))).toThrow(refused);
      expect(() => encodeSystemReply(reply({ label: raw('"\uD800"') }))).toThrow(refused);
      expect(() => encodeSystemReply(reply({ label: raw('"\uDC4B"') }))).toThrow(refused);
    });

    test("in a key, in either order next to a key holding U+FFFD", () => {
      expect(() => encodeSystemReply(reply({ [cut]: 1, "hello\uFFFD": 2 }))).toThrow("an app key holds half a character");
      expect(() => encodeSystemReply(reply({ "hello\uFFFD": 2, [cut]: 1 }))).toThrow("an app key holds half a character");
    });

    test("a long string's preview stops near 60 characters without splitting a pair", () => {
      const long = "x".repeat(59) + "\u{1F44B}" + "y".repeat(1000) + cut;
      expect(() => encodeSystemReply(reply({ long }))).toThrow(`can't be sent as JSON: "${"x".repeat(59)}"…`);
    });

    test("not in a whole emoji, an escaped pair, a key JSON drops, or text that spells an escape", () => {
      const sent = reply({ label: wave, [wave]: [wave], text: "\\ud83d" });
      expect(decodeSystemReply(encodeSystemReply(sent))).toEqual(sent);
      expect(decodeSystemReply(encodeSystemReply(reply({ label: raw('"\\ud83d\\udc4b"') })))).toEqual(reply({ label: "\u{1F44B}" }));
      expect(decodeSystemReply(encodeSystemReply(reply({ [cut]: undefined, keep: { toJSON: () => undefined } })))).toEqual(reply({}));
    });

    test("in an act request, and not in one with a whole emoji", () => {
      const act = (to: string): SystemRequest => ({ op: "act", node: "a", nowNs: 1n, action: { to }, schedules: {} });
      expect(() => encodeSystemRequest(1, act(cut))).toThrow(refused);
      expect(decodeSystemRequest(encodeSystemRequest(1, act(wave))).request).toEqual(act(wave));
    });
  });

  test("replies are validated strictly", () => {
    const good = JSON.parse(encodeSystemReply({ id: 1, ok: true, ...fields }));
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ ...good, idle: false }, /'idle' must be true/],
      [{ ...good, result: 1, pending: true }, /not both/],
      [{ ...good, pending: false }, /'pending' must be true/],
      [{ ...good, error: { kind: "defect", message: "x" } }, /unknown field 'error'/],
      [{ ...good, ok: false, error: { kind: "oops", message: "x" } }, /unknown error kind/],
      [{ ...good, ok: false }, /missing field 'error'/],
      [{ ...good, nextTimerNs: 5 }, /decimal u64/],
      [{ ...good, timers: { a: 5 } }, /timers.a/],
      [{ ...good, decisions: { runtime: { decisions: [], forced: 0 } } }, /missing field 'platform'/],
      [{ ...good, decisions: { ...good.decisions, platform: { decisions: [{ pick: 2, runnable: ["a", "b"] }], forced: 0 } } }, /outside its 2 candidates/],
      [{ ...good, decisions: { ...good.decisions, platform: [] } }, /must be an object/],
      [{ ...good, decisions: { ...good.decisions, platform: { decisions: [] } } }, /missing field 'forced'/],
      [{ ...good, decisions: { ...good.decisions, platform: { decisions: [], forced: 0, seed: "1" } } }, /unknown field 'seed'/],
      [{ ...good, decisions: { ...good.decisions, platform: { decisions: [], forced: 0, labels: { "1": 2 } } } }, /labels.1' must be a string/],
      [{ ...good, done: [{ id: 1 }] }, /exactly one/],
      [{ ...good, done: [{ id: 1, result: 1, stack: "at x" }] }, /'stack' comes only with its 'error'/],
      [{ ...good, ok: false, error: { kind: "defect", message: "x", stack: 1 } }, /stack/],
      [{ ...good, out: [{ ...messageToJson(messages[0]!), seq: "1" }] }, /no 'seq'/],
      [{ ...good, events: [{ node: "a", name: "b", tNs: 1 }] }, /tNs/],
      [{ ...good, out: undefined }, /missing field 'out'/],
      [{ ...good, commands: "x" }, /must be an array/],
      [{ ...good, commands: [{}] }, /exactly one of 'send', 'serviceReply' or 'env'/],
      [{ ...good, commands: [{ send: { host: "a", action: 1, id: "x" }, env: { kind: "advance", ms: 1 } }] }, /exactly one/],
      [{ ...good, commands: [{ teleport: {} }] }, /unknown command 'teleport'/],
      [{ ...good, commands: [{ send: { host: "", action: 1, id: "x" } }] }, /must not be empty/],
      [{ ...good, commands: [{ send: { host: "a", action: 1, id: "" } }] }, /must not be empty/],
      [{ ...good, commands: [{ send: { host: "a", action: 1, id: "x", extra: 1 } }] }, /unknown field 'extra'/],
      [{ ...good, commands: [{ send: null }] }, /must be an object/],
      [{ ...good, commands: [{ serviceReply: { service: "s", call: "", part: null } }] }, /must not be empty/],
      [{ ...good, commands: [{ serviceReply: { service: "", call: "c", part: null } }] }, /must not be empty/],
      [{ ...good, commands: [{ serviceReply: { service: "s", call: "c" } }] }, /missing field 'part'/],
      [{ ...good, commands: [{ env: null }] }, /must be an object/],
      [{ ...good, commands: [{ env: { kind: "" } }] }, /env.kind' must not be empty/],
      [{ ...good, commands: [{ env: {} }] }, /env\.kind'/],
      [
        {
          ...good,
          commands: [
            { send: { host: "a", action: 1, id: "same" } },
            { send: { host: "b", action: 2, id: "same" } },
          ],
        },
        /twice/,
      ],
      [{ ...good, ok: false, error: { kind: "assert", message: "x" } }, /needs 'failure'/],
      [{ ...good, ok: false, error: { kind: "defect", message: "x", failure: { message: "m" } } }, /comes only with an 'assert' error/],
      [{ ...good, ok: false, error: { kind: "assert", message: "x", failure: { message: "m", knownBug: false } } }, /'knownBug' must be true/],
      [{ ...good, ok: false, error: { kind: "assert", message: "x", failure: { message: "m", extra: 1 } } }, /unknown field 'extra'/],
      [{ ...good, ok: false, error: { kind: "assert", message: "x", failure: { message: "m", name: 1 } } }, /'name' must be a string/],
      [{ ...good, ok: false, error: { kind: "assert", message: "x", failure: { name: "n" } } }, /missing field 'message'/],
    ];
    for (const [value, match] of bad) expect(() => decodeSystemReply(JSON.stringify(value))).toThrow(match);
    expect(decodeSystemReply(JSON.stringify({ ...good, state: 5 }))).toMatchObject({ ok: true, state: 5 });
    expect(() => encodeSystemReply({ id: 1, ok: false, error: { kind: "assert", message: "x" }, ...fields })).toThrow(/needs 'failure'/);
    expect(() => encodeSystemReply({ id: 1, ok: false, error: { kind: "defect", message: "x", failure: failures[0]! }, ...fields })).toThrow(/comes only/);
    expect(() =>
      encodeSystemReply({
        id: 1,
        ok: true,
        ...fields,
        commands: [
          { send: { host: "a", action: 1, id: "same" } },
          { send: { host: "b", action: 2, id: "same" } },
        ],
      }),
    ).toThrow(/twice/);
    expect(() => encodeSystemReply({ id: 1, ok: true, ...fields, commands: [{ env: { kind: "" } as never }] })).toThrow(/env.kind/);
    expect(() => encodeSystemReply({ id: 1, ok: true, ...fields, commands: [{ env: null } as never] })).toThrow(/must be an object/);
    expect(() => encodeSystemReply({ id: 1, ok: true, ...fields, commands: [{ send: { host: "", action: 1, id: "x" } }] })).toThrow(/must not be empty/);
  });
});

describe("HTTP status and WebSocket close codes (review SF3)", () => {
  const resp = (status: number): Message => ({ conn: "c/1", from: "a", to: "b", kind: "response", status, headers: {}, body: { text: "" } });
  const close = (code: number): Message => ({ conn: "c/1", from: "a", to: "b", kind: "ws-close", code, reason: "" });

  test("encoding refuses a status outside 100..599 or a close code outside 0..65535", () => {
    for (const status of [Number.NaN, -1, 42, 99, 600, 200.5, Number.POSITIVE_INFINITY]) {
      expect(() => messageToJson(resp(status))).toThrow(/status/);
    }
    for (const code of [Number.NaN, -1, 65536, 1000.5]) {
      expect(() => messageToJson(close(code))).toThrow(/code/);
    }
    expect(messageToJson(resp(100))).toMatchObject({ status: 100 });
    expect(messageToJson(resp(599))).toMatchObject({ status: 599 });
  });

  test("decoding takes every close code in 0..65535 and nothing else", () => {
    for (const code of [0, 1000, 1006, 4999, 5000, 65535]) {
      expect(decodeMessage(messageToJson(close(code)))).toEqual(close(code));
    }
    for (const code of [-1, 65536, 1.5, "1000", null]) {
      expect(() => decodeMessage({ conn: "c/1", from: "a", to: "b", kind: "ws-close", code, reason: "" })).toThrow(/code/);
    }
    for (const status of [99, 600, 200.5, -200, "200", null]) {
      expect(() => decodeMessage({ conn: "c/1", from: "a", to: "b", kind: "response", status, headers: {}, body: { text: "" } })).toThrow(/status/);
    }
  });

  test("a reply carrying an invalid message fails to encode instead of sending null", () => {
    const reply: SystemReply = {
      id: 1,
      ok: true,
      idle: true,
      out: [resp(Number.NaN)],
      nextTimerNs: null,
      timers: {},
      events: [],
      done: [],
      decisions: { platform: { decisions: [], forced: 0 }, runtime: { decisions: [], forced: 0 } },
      nodes: [],
    };
    expect(() => encodeSystemReply(reply)).toThrow(/status/);
  });
});

describe("driver protocol", () => {
  const world: DriverWorld = {
    step: 4,
    snapshots: { client: { busy: false, count: 2 }, server: { sessions: { s1: { busy: false } } } },
    calls: [call, pendingCall],
    events: [{ node: "client", name: "submitted", tNs: TEAR_EPOCH_NS, data: { step: 4 } }],
    deliveries: [
      {
        from: "server",
        to: "client",
        label: "server>client:chunk GET /event",
        conn: "client/0",
        kind: "chunk",
        tNs: TEAR_EPOCH_NS,
        payload: { kind: "chunk", body: { text: 'data: {"type":"session.idle"}\n\n' } },
      },
      {
        from: "client",
        to: "server",
        label: "client>server:request POST /session/*/message",
        conn: "client/1",
        kind: "request",
        tNs: TEAR_EPOCH_NS + 1n,
        payload: {
          kind: "request",
          method: "POST",
          url: "http://server.tear.test/session/s1/message",
          headers: { "content-type": "application/json" },
          body: { text: '{"text":"hi"}' },
        },
      },
    ],
    nowNs: TEAR_EPOCH_NS,
  };
  const sent: Sent = { id: "client#1", step: 2, host: "client", action: { client: { kind: "type", text: "hi" } } };
  const roundTrip = (r: DriverRequest) => decodeDriverRequest(encodeDriverRequest(7, r));

  test("every driver op round-trips, with the world's u64 and calls exact", () => {
    const requests: DriverRequest[] = [
      { op: "describe" },
      { op: "open", seed: BIG, bug: null },
      { op: "open", seed: 0n, bug: "response-clobbers-sse" },
      { op: "choices", world },
      { op: "act", world, actions: [{ client: { kind: "type", text: "hi" } }] },
      { op: "act", world, actions: [{ client: { kind: "type", text: "hi" } }, { env: { kind: "advance", ms: 5 } }] },
      { op: "act", world, actions: [null] },
      { op: "reply", world, sent, reply: { ok: true } },
      { op: "reply", world, sent: { ...sent, step: 3, host: "llm", action: null }, reply: null },
      { op: "check", world },
      { op: "close" },
    ];
    for (const r of requests) expect(roundTrip(r)).toEqual({ id: 7, request: r });

    const open = JSON.parse(encodeDriverRequest(1, requests[1]!));
    expect(open).toEqual({ v: 4, id: 1, op: "open", seed: "18446744073709551615", bug: null });
    const choices = JSON.parse(encodeDriverRequest(2, requests[3]!));
    expect(choices).toMatchObject({ v: 4, id: 2, op: "choices" });
    expect(choices.world.step).toBe(4);
    expect(choices.world.nowNs).toBe("1767225600000000000");
    expect(choices.world.calls).toHaveLength(2);
    expect(choices.world.calls[0]).toMatchObject({ id: "llm#1", service: "llm", method: "POST", path: "/v1/chat", body: { messages: [{ role: "user", content: "hi" }] }, started: true });
    expect(choices.world.events).toEqual([{ node: "client", name: "submitted", tNs: "1767225600000000000", data: { step: 4 } }]);
    expect(choices.world.deliveries).toEqual([
      { from: "server", to: "client", label: "server>client:chunk GET /event", conn: "client/0", kind: "chunk", tNs: "1767225600000000000", payload: { kind: "chunk", body: { text: 'data: {"type":"session.idle"}\n\n' } } },
      { from: "client", to: "server", label: "client>server:request POST /session/*/message", conn: "client/1", kind: "request", tNs: "1767225600000000001", payload: { kind: "request", method: "POST", url: "http://server.tear.test/session/s1/message", headers: { "content-type": "application/json" }, body: { text: '{"text":"hi"}' } } },
    ]);
    expect(Object.keys(choices.world)).toEqual(["step", "snapshots", "calls", "events", "deliveries", "nowNs"]);

    const act = JSON.parse(encodeDriverRequest(3, requests[4]!));
    expect(Object.keys(act)).toEqual(["v", "id", "op", "world", "actions"]);
    expect(act.actions).toEqual([{ client: { kind: "type", text: "hi" } }]);
    expect(JSON.parse(encodeDriverRequest(4, { op: "act", world, actions: [undefined as never] })).actions).toEqual([null]);

    const reply = JSON.parse(encodeDriverRequest(5, requests[7]!));
    expect(Object.keys(reply)).toEqual(["v", "id", "op", "world", "sent", "reply"]);
    expect(reply.sent).toEqual(sent);
    expect(reply.reply).toEqual({ ok: true });
    expect(JSON.parse(encodeDriverRequest(6, { op: "reply", world, sent, reply: undefined })).reply).toBeNull();
  });

  test("driver requests are validated strictly", () => {
    const os = (line: string | object): void => {
      const text = typeof line === "string" ? line : JSON.stringify(line, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
      expect(() => decodeDriverRequest(text)).toThrow(ProtocolError);
    };
    const describe = { v: 4, id: 1, op: "describe" };
    os({ ...describe, seed: "1" });
    os({ ...describe, v: 2 });
    const open = { v: 4, id: 1, op: "open", seed: "1", bug: null };
    os({ ...open, seed: 1 });
    os({ ...open, bug: 1 });
    os({ ...open, bug: undefined });
    os({ ...open, bug: "" });
    os({ ...describe, op: "teleport" });
    const choices = { v: 4, id: 2, op: "choices", world };
    os({ ...choices, world: undefined });
    os({ ...choices, world: { ...world, step: -1 } });
    os({ ...choices, world: { ...world, nowNs: 5 } });
    os({ ...choices, world: { ...world, snapshots: [] } });
    os({ ...choices, world: { ...world, extra: 1 } });
    os({ ...choices, world: { ...world, calls: undefined } });
    os({ ...choices, world: { ...world, snapshots: { "": null } } });
    os({ ...choices, world: { ...world, events: [{ node: "client", name: "", tNs: TEAR_EPOCH_NS }] } });
    os({ ...choices, world: { ...world, calls: [call, call] } });
    os({ ...choices, world: { ...world, deliveries: undefined } });
    os({ ...choices, world: { ...world, deliveries: [{ ...world.deliveries[0]!, from: "" }] } });
    os({ ...choices, world: { ...world, deliveries: [{ ...world.deliveries[0]!, kind: "teleport", payload: { kind: "teleport" } }] } });
    os({ ...choices, world: { ...world, deliveries: [{ ...world.deliveries[0]!, payload: { kind: "end" } }] } });
    os({ ...choices, world: { ...world, deliveries: [{ ...world.deliveries[0]!, tNs: 1 }] } });
    os({ ...choices, world: { ...world, deliveries: [{ ...world.deliveries[0]!, extra: 1 }] } });
    expect(() => encodeDriverRequest(1, { op: "open", seed: 1n, bug: "" })).toThrow(/must not be empty/);
    expect(() => encodeDriverRequest(1, { op: "choices", world: { ...world, snapshots: { "": null } } })).toThrow(/empty node name/);
    expect(() => encodeDriverRequest(1, { op: "choices", world: { ...world, events: [{ node: "", name: "x", tNs: 1n }] } })).toThrow(/needs a node/);
    expect(() => encodeDriverRequest(1, { op: "choices", world: { ...world, deliveries: [{ ...world.deliveries[0]!, label: "" }] } })).toThrow(/must not be empty/);
    expect(() =>
      encodeDriverRequest(1, { op: "choices", world: { ...world, deliveries: [{ ...world.deliveries[0]!, payload: { kind: "end" } as never }] } }),
    ).toThrow(/does not match/);
    const act = { v: 4, id: 3, op: "act", world, actions: [{ client: 1 }] };
    os({ ...act, actions: undefined });
    os({ ...act, actions: [] });
    os({ ...act, actions: {} });
    os({ ...act, world: undefined });
    os({ ...act, action: 1 });
    os({ ...act, extra: 1 });
    const reply = { v: 4, id: 4, op: "reply", world, sent, reply: { ok: true } };
    os({ ...reply, world: undefined });
    os({ ...reply, sent: undefined });
    os({ ...reply, reply: undefined });
    os({ ...reply, sent: { ...sent, id: "" } });
    os({ ...reply, sent: { ...sent, host: "" } });
    os({ ...reply, sent: { ...sent, step: -1 } });
    os({ ...reply, sent: { ...sent, step: 1.5 } });
    os({ ...reply, sent: { ...sent, action: undefined } });
    os({ ...reply, sent: { ...sent, extra: 1 } });
    os({ ...reply, sent: null });
    os({ ...reply, outcome: "replied" });
    os({ ...reply, extra: 1 });
    const check = { v: 4, id: 5, op: "check", world };
    os({ ...check, world: undefined });
    os({ ...check, node: "client" });
    const close = { v: 4, id: 6, op: "close" };
    os({ ...close, world });
    expect(decodeDriverRequest(JSON.stringify(close)).request).toEqual({ op: "close" });
    expect(() => encodeDriverRequest(1, { op: "act", world, actions: [{ n: 1n }] })).toThrow(/bigint inside an app value/);
    expect(() => encodeDriverRequest(1, { op: "act", world, actions: [] })).toThrow(/must not be empty/);
    expect(() => encodeDriverRequest(1, { op: "reply", world, sent: { ...sent, id: "" }, reply: null })).toThrow(/must not be empty/);
    expect(() => encodeDriverRequest(1, { op: "reply", world, sent, reply: { n: 1n } })).toThrow(/bigint inside an app value/);
    // An action built from cut text is refused, not changed into one the test never chose.
    expect(() => encodeDriverRequest(1, { op: "act", world, actions: [{ to: "hello\u{1F44B}".slice(0, 6) }] })).toThrow(/holds half a character/);
  });

  test("driver replies round-trip results, state and assert failures", () => {
    const full: FailureWire = { name: "committed-agrees", message: "1 != 2", expected: 2, observed: 1, pattern: { committed: 2 }, knownBug: true, issue: "TICKET-1" };
    const commands: Command[] = [
      { send: { host: "client", action: { kind: "pay" }, id: "client#1" } },
      { serviceReply: { service: "payments", call: "payments#1", part: { status: 200, json: { ok: true } } } },
    ];
    const actResult: ActResult = { commands };
    const replies: DriverReply[] = [
      { id: 1, ok: true },
      { id: 2, ok: true, result: { choices: [{ action: { op: "Commit" } }, { weight: 2, name: "note", gen: { kind: "bool" } }] } },
      { id: 3, ok: true, state: { committed: 1 } },
      { id: 4, ok: false, error: { kind: "assert", message: "committed-agrees", failure: { name: "committed-agrees", message: "expected 1, observed 0", expected: 1, observed: 0 } }, state: { committed: 0 } },
      { id: 5, ok: false, error: { kind: "defect", message: "TypeError: boom", stack: "at open (/app/host.ts:3:9)" }, state: null },
      { id: 6, ok: true, result: { tests: [{ id: "two-host-chat", maxSteps: 12, hosts: ["client", "server"] }] } },
      { id: 7, ok: false, error: { kind: "assert", message: "committed-agrees: 1 != 2", failure: full }, state: { committed: 1 } },
      { id: 8, ok: true, result: actResult, state: { sent: 1 } },
      { id: 9, ok: true, result: { commands: [] } },
    ];
    for (const r of replies) expect(decodeDriverReply(encodeDriverReply(r))).toEqual(r);
    expect(JSON.parse(encodeDriverReply(replies[3]!))).toEqual({
      v: 4,
      id: 4,
      ok: false,
      error: { kind: "assert", message: "committed-agrees", failure: { name: "committed-agrees", message: "expected 1, observed 0", expected: 1, observed: 0 } },
      state: { committed: 0 },
    });
    expect(JSON.parse(encodeDriverReply(replies[2]!))).toMatchObject({ state: { committed: 1 } });
    expect(JSON.parse(encodeDriverReply(replies[6]!)).error.failure).toEqual(full);
    expect(JSON.parse(encodeDriverReply(replies[7]!))).toEqual({ v: 4, id: 8, ok: true, result: { commands }, state: { sent: 1 } });
    expect(JSON.parse(encodeDriverReply(replies[8]!)).result).toEqual({ commands: [] });
  });

  test("driver replies are validated strictly", () => {
    const good = JSON.parse(encodeDriverReply({ id: 1, ok: true, result: { choices: [] } }));
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ ...good, extra: 1 }, /unknown field 'extra'/],
      [{ ...good, v: 2 }, /unsupported protocol version/],
      [{ v: 4, id: 1, ok: false }, /missing field 'error'/],
      [{ v: 4, id: 1, ok: false, error: { kind: "oops", message: "x" } }, /unknown error kind/],
      [{ v: 4, id: 1, ok: false, error: { kind: "assert", message: "x" } }, /needs 'failure'/],
      [{ v: 4, id: 1, ok: false, error: { kind: "defect", message: "x", failure: { message: "m" } } }, /comes only/],
      [{ v: 4, id: 1, ok: false, error: { kind: "assert", message: "x", failure: { message: "m", knownBug: "yes" } } }, /'knownBug' must be true/],
    ];
    for (const [value, match] of bad) expect(() => decodeDriverReply(JSON.stringify(value))).toThrow(match);
    expect(decodeDriverReply(JSON.stringify({ ...good, state: [1, 2] }))).toMatchObject({ ok: true, state: [1, 2] });
    expect(() => encodeDriverReply({ id: 1, ok: false, error: { kind: "assert", message: "x" } })).toThrow(/needs 'failure'/);
  });
});

describe("schedules are decoded strictly (review v2 SF5)", () => {
  const act = (runtime: unknown) =>
    JSON.stringify({ v: 4, id: 1, op: "act", node: "n", nowNs: "1", action: null, schedules: { runtime } });

  test("a seed is a decimal u64 string, never a number or a padded string", () => {
    expect(() => decodeSystemRequest(act({ strategy: "random", seed: 42 }))).toThrow(/'seed' must be a decimal u64 string/);
    expect(() => decodeSystemRequest(act({ strategy: "random", seed: "007" }))).toThrow(/'seed' must be a decimal u64 string/);
    expect(() => decodeSystemRequest(act({ strategy: "pct", seed: "18446744073709551616" }))).toThrow(/64 bits/);
    expect(decodeSystemRequest(act({ strategy: "pct", seed: "18446744073709551615", depth: 3 })).request).toMatchObject({
      schedules: { runtime: { strategy: "pct", seed: 18446744073709551615n, depth: 3 } },
    });
  });

  test("unknown keys are refused, on the schedule and on each replay decision", () => {
    expect(() => decodeSystemRequest(act({ strategy: "random", seed: "1", sede: "2" }))).toThrow(/unknown field 'sede'/);
    expect(() => decodeSystemRequest(act({ replay: [], seed: "1" }))).toThrow(/unknown field 'seed'/);
    expect(() => decodeSystemRequest(act({ replay: [{ at: 0, pick: 1, label: "x" }] }))).toThrow(/unknown field 'label'/);
    expect(() => decodeSystemRequest(act({ replay: [{ at: 0 }] }))).toThrow(/missing field 'pick'/);
    expect(() => decodeSystemRequest(act({ replay: [{ at: 0, pick: 1, nth: 0 }] }))).toThrow(/'nth'/);
    expect(() => decodeSystemRequest(act({ strategy: "random", seed: "1", depth: 0 }))).toThrow(/'depth'/);
    expect(decodeSystemRequest(act({ replay: [{ at: 2, pick: 1, among: ["a", "b"], nth: 2 }], calls: 2 })).request).toMatchObject({
      schedules: { runtime: { replay: [{ at: 2, pick: 1, among: ["a", "b"], nth: 2 }], calls: 2 } },
    });
  });

  test("PCT depth is bounded", () => {
    expect(MAX_PCT_DEPTH).toBe(1024);
    expect(decodeSystemRequest(act({ strategy: "pct", seed: "1", depth: MAX_PCT_DEPTH })).request).toMatchObject({
      schedules: { runtime: { strategy: "pct", seed: 1n, depth: MAX_PCT_DEPTH } },
    });
    for (const depth of [MAX_PCT_DEPTH + 1, 0xffff_ffff]) {
      expect(() => decodeSystemRequest(act({ strategy: "pct", seed: "1", depth }))).toThrow(/'depth'/);
    }
    const request = (depth: number): SystemRequest => ({
      op: "act",
      node: "n",
      nowNs: 1n,
      action: null,
      schedules: { runtime: { strategy: "pct", seed: 1n, depth } },
    });
    expect(JSON.parse(encodeSystemRequest(1, request(MAX_PCT_DEPTH)))).toMatchObject({
      schedules: { runtime: { depth: MAX_PCT_DEPTH } },
    });
    expect(() => encodeSystemRequest(1, request(MAX_PCT_DEPTH + 1))).toThrow(/'depth'/);
  });
});
