import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import {
  FrameReassembler,
  decodeDriverReply,
  encodeDriverRequest,
  type DriverReply,
  type DriverRequest,
  type DriverWorld,
} from "@tear/host/system";
import { assert, choice, knownBug, reply, test as declare, type Choice, type ProcessHost } from "../src/index.ts";
import { serveDriverOn } from "../src/driver.ts";

type ChatAction =
  | { client: { kind: "type"; text: string } }
  | { client: { kind: "send" } }
  | { llm: { call: string; part: unknown } }
  | { env: { kind: "hold"; link: string } };

const host: ProcessHost = { serve: async () => {} };

const world = (step: number, snapshots: Record<string, unknown> = {}): DriverWorld => ({
  step,
  snapshots,
  calls: [],
  events: [],
  deliveries: [],
  nowNs: 1_767_225_600_000_000_000n,
});

async function run(target: Parameters<typeof serveDriverOn>[0], requests: DriverRequest[]): Promise<DriverReply[]> {
  const writes: string[] = [];
  const input = (async function* () {
    for (const request of requests) yield encodeDriverRequest(0, request).trimEnd();
  })();
  await serveDriverOn(target, input, (frame) => void writes.push(frame));
  const reassembler = new FrameReassembler();
  const frames: string[] = [];
  for (const line of writes.flatMap((w) => w.split("\n"))) {
    if (line.trim() === "") continue;
    const frame = reassembler.pushLine(line);
    if (frame !== null) frames.push(frame);
  }
  return frames.map(decodeDriverReply);
}

const chat = declare<
  ChatAction,
  { prompts: number; last: unknown },
  { client: ProcessHost; server: ProcessHost },
  readonly ["llm"]
>({
  id: "two-host-chat",
  description: "a chat",
  maxSteps: 12,
  bug: "response-clobbers-sse",
  services: ["llm"],
  hosts: { client: host, server: host },
  links: { client: ["server"], server: ["llm"] },
  allowPending: true,
  state: () => ({ prompts: 0, last: null }),
  choices: (w): Choice<ChatAction>[] => [
    choice({ client: { kind: "type", text: "hi" } }),
    ...w.calls
      .filter((c) => c.service === "llm")
      .flatMap((c) => [
        choice<ChatAction>({ llm: { call: c.id, part: reply.sseJson({ delta: "Hel" }) } }, 3),
        choice<ChatAction>({ llm: { call: c.id, part: { kind: "end" } } }),
      ]),
  ],
  reply: (w, sent, replyValue) => {
    w.state.prompts += 1;
    w.state.last = { sent, reply: replyValue };
  },
  check: (w) => {
    assert(
      (w.snapshots["client"] as { busy?: boolean } | undefined)?.busy ===
        ((w.snapshots["server"] as { busy?: boolean } | undefined)?.busy ?? false),
      "busy-agrees",
      "client and server disagree",
    );
  },
});

describe("the driver protocol", () => {
  test("describe lists the test, its hosts and allowPending", async () => {
    const [r] = await run(chat, [{ op: "describe" }]);
    expect(r).toMatchObject({
      ok: true,
      result: {
        tests: [
          {
            id: "two-host-chat",
            description: "a chat",
            maxSteps: 12,
            bug: "response-clobbers-sse",
            services: ["llm"],
            hosts: ["client", "server"],
            allowPending: true,
          },
        ],
      },
    });
  });

  test("open keeps the state, and choices reads the world and sends gen descriptions", async () => {
    const w = world(0, { client: { busy: false }, server: { busy: false } });
    const calls = [
      {
        id: "llm#1",
        service: "llm",
        method: "POST",
        path: "/v1/chat",
        headers: {},
        body: null,
        started: true,
      },
    ];
    const replies = await run(chat, [
      { op: "open", seed: 7n, bug: "response-clobbers-sse" },
      { op: "choices", world: { ...w, calls } },
    ]);
    expect(replies[0]).toMatchObject({ ok: true, state: { prompts: 0 } });
    expect(replies[1]).toMatchObject({
      ok: true,
      state: { prompts: 0 },
      result: {
        choices: [
          { weight: 1, action: { client: { kind: "type", text: "hi" } } },
          { weight: 3, action: { llm: { call: "llm#1", part: { kind: "send", text: expect.any(String) } } } },
          { weight: 1, action: { llm: { call: "llm#1", part: { kind: "end" } } } },
        ],
      },
    });
  });

  test("a state holding half a character fails open as protocol, and the driver still answers close", async () => {
    // "hello👋".slice(0, 6) holds a lone surrogate, which no frame can carry; the driver says so instead of exiting.
    const cut = declare<{ op: "Rename" }, { label: string }, { app: ProcessHost }>({
      id: "cut-label",
      maxSteps: 1,
      hosts: { app: host },
      state: () => ({ label: "hello\u{1F44B}".slice(0, 6) }),
      choices: () => [choice({ op: "Rename" as const })],
    });
    const replies = await run(cut, [{ op: "open", seed: 1n, bug: null }, { op: "close" }]);
    expect(replies.map((r) => [r.ok, r.ok ? undefined : r.error.kind])).toEqual([
      [false, "protocol"],
      [true, undefined],
    ]);
    expect(replies[0]).toMatchObject({
      error: { message: 'the reply couldn\'t be encoded: the app string at key "label" holds half a character (a lone surrogate) and can\'t be sent as JSON: "hello\\ud83d"' },
    });
  });

  test("act performs the default act and returns the commands in action order", async () => {
    const replies = await run(chat, [
      { op: "open", seed: 1n, bug: null },
      {
        op: "act",
        world: world(1, { client: { busy: true }, server: { busy: true } }),
        actions: [
          { client: { kind: "send" } },
          { llm: { call: "llm#1", part: { kind: "end" } } },
          { env: { kind: "hold", link: "client>server" } },
        ],
      },
    ]);
    expect(replies[1]).toEqual({
      id: 0,
      ok: true,
      result: {
        commands: [
          { send: { host: "client", action: { kind: "send" }, id: "client#1" } },
          { serviceReply: { service: "llm", call: "llm#1", part: { kind: "end" } } },
          { env: { kind: "hold", link: "client>server" } },
        ],
      },
      state: { prompts: 0, last: null },
    });
  });

  test("act passes raw advance and hold/release forms through unchanged", async () => {
    const replies = await run(chat, [
      { op: "open", seed: 1n, bug: null },
      {
        op: "act",
        world: world(1, { client: { busy: true }, server: { busy: true } }),
        actions: [
          { env: { kind: "advance", by: { ms: 250 } } },
          { env: { kind: "advance", by: { ms: 1.5 } } },
          { env: { kind: "advance", by: "next" } },
          { env: { kind: "advance", by: { ns: 5_000_000 } } },
          { env: { kind: "advance", by: { ns: "5000000" } } },
          { env: { kind: "advance", by: { ns: 9007199254740991 } } },
          { env: { kind: "advance", ms: 250 } },
          { env: { kind: "advance", ms: 1.5 } },
          { env: { kind: "hold", from: "client", to: "server" } },
          { env: { kind: "release", from: "client", to: "server" } },
        ],
      },
    ]);
    expect(replies[1]).toMatchObject({
      ok: true,
      result: {
        commands: [
          { env: { kind: "advance", by: { ms: 250 } } },
          { env: { kind: "advance", by: { ms: 1.5 } } },
          { env: { kind: "advance", by: "next" } },
          { env: { kind: "advance", by: { ns: 5_000_000 } } },
          { env: { kind: "advance", by: { ns: "5000000" } } },
          { env: { kind: "advance", by: { ns: 9007199254740991 } } },
          { env: { kind: "advance", by: { ms: 250 } } },
          { env: { kind: "advance", by: { ms: 1.5 } } },
          { env: { kind: "hold", link: "client>server" } },
          { env: { kind: "release", link: "client>server" } },
        ],
      },
    });
  });

  test("act rejects invalid advance shapes and malformed hold links clearly", async () => {
    const invalidAdvance: unknown[] = [
      { env: { kind: "advance", by: "later" } },
      { env: { kind: "advance", by: { us: 5 } } },
      { env: { kind: "advance", by: { ms: -1 } } },
      { env: { kind: "advance", by: { ms: "5" } } },
      { env: { kind: "advance", by: { ns: -1 } } },
      { env: { kind: "advance", by: { ns: 1.5 } } },
      { env: { kind: "advance", by: { ms: 5, ns: 5 } } },
      { env: { kind: "advance", by: {} } },
      { env: { kind: "advance" } },
      { env: { kind: "advance", ms: 5, ns: 7 } },
      { env: { kind: "advance", ms: "next" } },
      { env: { kind: "advance", ms: { ns: 25 } } },
      { env: { kind: "advance", by: { ns: 18446744073709551615 } } },
      { env: { kind: "advance", by: { ns: 18446744073709551616 } } },
      { env: { kind: "advance", by: { ms: 1e20 } } },
      { env: { kind: "advance", by: { ms: 2e19 } } },
    ];
    for (const action of invalidAdvance) {
      const replies = await run(chat, [
        { op: "open", seed: 1n, bug: null },
        { op: "act", world: world(1), actions: [action] },
      ]);
      expect(replies[1]).toMatchObject({ ok: false });
      expect((replies[1] as { error: { message: string } }).error.message).toContain("env.advance");
    }
    for (const action of [
      { env: { kind: "hold", from: "client" } },
      { env: { kind: "hold", from: "", to: "server" } },
      { env: { kind: "hold", link: "clientserver" } },
      { env: { kind: "release", to: "server" } },
    ]) {
      const replies = await run(chat, [
        { op: "open", seed: 1n, bug: null },
        { op: "act", world: world(1), actions: [action] },
      ]);
      expect(replies[1]).toMatchObject({ ok: false });
      expect((replies[1] as { error: { message: string } }).error.message).toContain("env.");
    }
  });

  test("a custom act advancing by a bigint ns is a clean env.advance defect", async () => {
    const custom = declare({
      id: "bigint-advance",
      hosts: { client: host },
      choices: () => [],
      act(w) {
        (w.env.advance as (by: unknown) => void)({ ns: 5000000n });
      },
    });
    const replies = await run(custom, [
      { op: "open", seed: 1n, bug: null },
      { op: "act", world: world(1), actions: [{ client: { kind: "send" } }] },
    ]);
    expect(replies[1]).toMatchObject({ ok: false });
    expect((replies[1] as { error: { message: string } }).error.message).toContain("env.advance");
  });

  test("a custom act sends through the world's handles and returns its commands", async () => {
    const custom = declare<ChatAction, { sent: number }, { client: ProcessHost }>({
      id: "custom",
      hosts: { client: host },
      state: () => ({ sent: 0 }),
      choices: () => [choice({ client: { kind: "send" } })],
      act(w, action) {
        w.hosts.client.send(action);
        w.state.sent += 1;
      },
    });
    const replies = await run(custom, [
      { op: "open", seed: 1n, bug: null },
      { op: "act", world: world(1), actions: [{ client: { kind: "send" } }] },
    ]);
    expect(replies[1]).toMatchObject({
      ok: true,
      result: { commands: [{ send: { host: "client", action: { client: { kind: "send" } }, id: "client#1" } }] },
      state: { sent: 1 },
    });
  });

  test("act runs every action in its array and keeps action order", async () => {
    const concurrent = declare<{ client: { n: number } }, { sent: number }, { client: ProcessHost }>({
      id: "concurrent",
      hosts: { client: host },
      state: () => ({ sent: 0 }),
      choices: () => [],
      act(w, action) {
        w.state.sent += 1;
        w.hosts.client.send(action);
      },
    });
    const replies = await run(concurrent, [
      { op: "open", seed: 1n, bug: null },
      { op: "act", world: world(1), actions: [{ client: { n: 1 } }, { client: { n: 2 } }] },
    ]);
    expect(replies[1]).toMatchObject({
      ok: true,
      result: {
        commands: [
          { send: { host: "client", action: { client: { n: 1 } }, id: "client#1" } },
          { send: { host: "client", action: { client: { n: 2 } }, id: "client#2" } },
        ],
      },
      state: { sent: 2 },
    });
  });

  test("reply runs the test's reply hook with the sent record and the reply", async () => {
    const replies = await run(chat, [
      { op: "open", seed: 1n, bug: null },
      {
        op: "reply",
        world: world(2, { client: { busy: false }, server: { busy: false } }),
        sent: { id: "client#1", step: 1, host: "client", action: { client: { kind: "send" } } },
        reply: { ok: true },
      },
    ]);
    expect(replies[1]).toEqual({
      id: 0,
      ok: true,
      state: {
        prompts: 1,
        last: { sent: { id: "client#1", step: 1, host: "client", action: { client: { kind: "send" } } }, reply: { ok: true } },
      },
    });
  });

  test("check passes at quiet and fails with an assertion failure", async () => {
    const replies = await run(chat, [
      { op: "open", seed: 1n, bug: null },
      { op: "check", world: world(0, { client: { busy: true }, server: { busy: true } }) },
      { op: "check", world: world(0, { client: { busy: true }, server: { busy: false } }) },
    ]);
    expect(replies[1]).toEqual({ id: 0, ok: true, state: { prompts: 0, last: null } });
    expect(replies[2]).toMatchObject({
      ok: false,
      error: { kind: "assert", message: "client and server disagree", failure: { name: "busy-agrees" } },
      state: { prompts: 0, last: null },
    });
  });

  test("check's state is read-only", async () => {
    const readOnly = declare({
      id: "read-only",
      hosts: { client: host },
      state: () => ({ n: 0 }),
      choices: () => [],
      check(w) {
        (w as { state: unknown }).state = { n: 1 };
      },
    });
    const replies = await run(readOnly, [
      { op: "open", seed: 1n, bug: null },
      { op: "check", world: world(0) },
    ]);
    expect(replies[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "check is read-only", phase: "check" },
    });
  });

  test("check's nested state is read-only too", async () => {
    const readOnly = declare({
      id: "nested-read-only",
      hosts: { client: host },
      state: () => ({ held: [0] }),
      choices: () => [],
      check(w) {
        (w.state as { held: number[] }).held.push(1);
      },
    });
    const replies = await run(readOnly, [
      { op: "open", seed: 1n, bug: null },
      { op: "check", world: world(0) },
    ]);
    expect(replies[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "check is read-only", phase: "check" },
    });
  });

  test("choices' state is read-only", async () => {
    const readOnly = declare({
      id: "choices-read-only",
      hosts: { client: host },
      state: () => ({ n: 0 }),
      choices(w) {
        (w as { state: unknown }).state = { n: 1 };
        return [];
      },
    });
    const replies = await run(readOnly, [
      { op: "open", seed: 1n, bug: null },
      { op: "choices", world: world(0) },
    ]);
    expect(replies[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "choices is read-only", phase: "choices" },
    });
  });

  test("a state JSON can't carry fails at open, naming the path", async () => {
    const bad = declare({
      id: "bad-state",
      hosts: { client: host },
      state: () => ({ held: new Set([1]) }) as never,
      choices: () => [],
    });
    const [r] = await run(bad, [{ op: "open", seed: 1n, bug: null }]);
    expect(r).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "state.held is a Set", phase: "state" },
    });
  });

  test("a hook that leaves the state non-JSON fails without carrying it", async () => {
    const bad = declare({
      id: "bad-act-state",
      hosts: { client: host },
      state: () => ({ n: 0 }),
      choices: () => [choice({ client: { kind: "send" } })],
      act(w) {
        (w.state as { n: unknown }).n = 1n;
      },
    });
    const replies = await run(bad, [
      { op: "open", seed: 1n, bug: null },
      { op: "act", world: world(1), actions: [{ client: { kind: "send" } }] },
    ]);
    expect(replies[1]).toMatchObject({ ok: false, error: { kind: "defect", phase: "state" } });
    expect((replies[1] as { error: { message: string } }).error.message).toContain("state.n is a bigint");
    expect("state" in (replies[1] as object)).toBe(false);
  });

  test("test-emitted events have node test and host events keep their node", async () => {
    const emits = declare<
      { client: { kind: "send" } },
      undefined,
      { client: ProcessHost; server: ProcessHost }
    >({
      id: "emits",
      hosts: { client: host, server: host },
      choices: () => [choice({ client: { kind: "send" } })],
      act(w, action) {
        w.emit("test-note", { n: 1 });
        w.hosts.client.send(action);
      },
      check(w) {
        const emitted = w.events.find((e) => e.name === "test-note");
        assert(emitted !== undefined, "emitted", "the test's own event is visible");
        assert(emitted.node === "test", "event-node", `event node was ${emitted.node}`);
        const hostEvent = w.events.find((e) => e.name === "host-note");
        assert(hostEvent !== undefined, "host-event", "the host's event is visible");
        assert(hostEvent.node === "server", "host-event-node", `host event node was ${hostEvent.node}`);
      },
    });
    const replies = await run(emits, [
      { op: "open", seed: 1n, bug: null },
      { op: "act", world: world(1), actions: [{ client: { kind: "send" } }] },
      {
        op: "check",
        world: {
          ...world(1, { client: null, server: null }),
          events: [{ node: "server", name: "host-note", tNs: 1_767_225_600_000_000_000n }],
        },
      },
    ]);
    expect(replies[1]).toMatchObject({ ok: true });
    expect(replies[2]).toMatchObject({ ok: true });
  });

  test("the world carries the step's deliveries to check", async () => {
    const delivered = declare({
      id: "delivered",
      hosts: { a: host, b: host },
      links: { a: ["b"] },
      choices: () => [],
      check: (w) => {
        const deliveries = w.deliveries ?? [];
        assert(deliveries.length === 1, "one-delivery", "the step delivered one message");
        const d = deliveries[0]!;
        const payload = d.payload;
        assert(d.from === "a" && d.to === "b" && d.kind === "chunk", "delivery");
        assert(d.label === "a>b:chunk GET /event", "label", d.label);
        assert(payload.kind === "chunk", "payload-kind");
        assert("text" in payload.body && payload.body.text === "data: 1\n\n", "payload");
      },
    });
    const w = {
      ...world(1, { a: null, b: null }),
      deliveries: [
        {
          from: "a",
          to: "b",
          label: "a>b:chunk GET /event",
          conn: "a/0",
          kind: "chunk" as const,
          tNs: 1n,
          payload: { kind: "chunk" as const, body: { text: "data: 1\n\n" } },
        },
      ],
    };
    const replies = await run(delivered, [
      { op: "open", seed: 1n, bug: null },
      { op: "check", world: w },
    ]);
    expect(replies[1]).toMatchObject({ ok: true });
  });

  test("a known bug is a structured assert failure with knownBug", async () => {
    const buggy = declare({
      id: "buggy",
      hosts: { a: host },
      choices: () => {
        knownBug("planted");
      },
    });
    const [, r] = await run(buggy, [{ op: "open", seed: 1n, bug: null }, { op: "choices", world: world(0) }]);
    expect(r).toMatchObject({
      ok: false,
      error: { kind: "assert", failure: { name: "planted", knownBug: true } },
    });
  });

  test("a thrown error is a defect; ops need an open trial", async () => {
    const exploding = declare({
      id: "exploding",
      hosts: { a: host },
      choices: () => {
        throw new Error("boom");
      },
    });
    const replies = await run(exploding, [
      { op: "open", seed: 1n, bug: null },
      { op: "choices", world: world(0) },
    ]);
    expect(replies[1]).toMatchObject({ ok: false, error: { kind: "defect", message: "boom" } });

    const [closed] = await run(chat, [{ op: "check", world: world(0) }]);
    expect(closed).toMatchObject({ ok: false, error: { kind: "not-open" } });
  });

  test("the frame Bun sometimes adds to a thrown error's stack doesn't change the reply", async () => {
    let frames: string[] = [];
    const exploding = declare({
      id: "exploding",
      hosts: { a: host },
      choices: () => {
        const err = new Error("boom");
        err.stack = ["Error: boom", ...frames].join("\n    ");
        throw err;
      },
    });
    const replyWith = async (stack: string[]) => {
      frames = stack;
      const [, r] = await run(exploding, [{ op: "open", seed: 1n, bug: null }, { op: "choices", world: world(0) }]);
      return r;
    };
    const app = "at choices (/app/counter.system.ts:22:32)";
    const driver = "at handle (/tear/mbt/typescript/src/driver.ts:383:30)";
    // An error the driver makes itself has no app frame.
    for (const stack of [[app, driver], [driver]]) {
      const plain = await replyWith(stack);
      expect(plain).toMatchObject({ ok: false, error: { kind: "defect", message: "boom" } });
      // Checked apart: Bun 1.4's toMatchObject writes a matcher into the object it checks, here plain.
      expect((plain as { error?: { stack?: string } }).error?.stack).toContain(stack[0]!);
      expect(await replyWith([...stack, "at processTicksAndRejections (native:7:39)"])).toEqual(plain);
    }
  });

  test("a thrown error's cause chain is part of the defect's message", async () => {
    const caused = declare({
      id: "caused",
      hosts: { a: host },
      choices: () => {
        throw new Error("Failed query: select 1", { cause: Object.assign(new Error("deadlock detected"), { code: "40P01" }) });
      },
    });
    const replies = await run(caused, [
      { op: "open", seed: 1n, bug: null },
      { op: "choices", world: world(0) },
    ]);
    expect(replies[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "Failed query: select 1\ncaused by: deadlock detected (code 40P01)" },
    });
  });

  test("a defect's message with its causes stays within the cap", async () => {
    const long = declare({
      id: "long",
      hosts: { a: host },
      choices: () => {
        throw new Error("x".repeat(5000), { cause: new Error("the cause") });
      },
    });
    const replies = await run(long, [
      { op: "open", seed: 1n, bug: null },
      { op: "choices", world: world(0) },
    ]);
    const message = (replies[1] as { error: { message: string } }).error.message;
    expect(message).toHaveLength(4096);
    expect(message.endsWith("…")).toBe(true);
  });

  test("a hook throwing a cross-realm error or a long plain object reads like any thrown value", async () => {
    let thrown: unknown;
    const throwing = declare({
      id: "foreign",
      hosts: { a: host },
      choices: () => {
        throw thrown;
      },
    });
    const ops = [
      { op: "open", seed: 1n, bug: null },
      { op: "choices", world: world(0) },
    ] as const;
    thrown = runInNewContext('new TypeError("inner", { cause: new Error("root") })');
    const foreign = await run(throwing, [...ops]);
    expect(foreign[1]).toMatchObject({ ok: false, error: { kind: "defect", message: "TypeError: inner\ncaused by: root" } });
    thrown = { message: "x".repeat(5000) };
    const long = await run(throwing, [...ops]);
    const message = (long[1] as { error: { message: string } }).error.message;
    expect(message).toHaveLength(4096);
    expect(message.endsWith("…")).toBe(true);
  });

  test("close ends the trial", async () => {
    const replies = await run(chat, [
      { op: "open", seed: 1n, bug: null },
      { op: "close" },
      { op: "choices", world: world(0) },
    ]);
    expect(replies[1]).toEqual({ id: 0, ok: true });
    expect(replies[2]).toMatchObject({ ok: false, error: { kind: "not-open" } });
  });

  test("preemptClose answers close immediately while act() is hung and drops late replies", async () => {
    let releaseAct!: () => void;
    const hanging = declare<{ op: "hang" }, undefined, { app: ProcessHost }>({
      id: "hang-driver",
      hosts: { app: host },
      choices: () => [choice({ op: "hang" as const })],
      async act() {
        await new Promise<void>((resolve) => {
          releaseAct = resolve;
        });
      },
    });

    const queued: string[] = [];
    let waiter: ((r: IteratorResult<string>) => void) | undefined;
    const push = (line: string) => {
      if (waiter !== undefined) {
        const w = waiter;
        waiter = undefined;
        w({ value: line, done: false });
      } else {
        queued.push(line);
      }
    };
    const lines: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<string>> {
            if (queued.length > 0) return Promise.resolve({ value: queued.shift()!, done: false });
            return new Promise((resolve) => {
              waiter = resolve;
            });
          },
        };
      },
    };

    const writes: string[] = [];
    const loop = serveDriverOn(hanging, lines, (frame) => void writes.push(frame), { preemptClose: true });

    push(encodeDriverRequest(1, { op: "open", seed: 1n, bug: null }).trimEnd());
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toHaveLength(1);

    push(encodeDriverRequest(2, { op: "act", world: world(1), actions: [{ op: "hang" }] }).trimEnd());
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toHaveLength(1);

    push(encodeDriverRequest(3, { op: "close" }).trimEnd());
    await Promise.race([
      loop,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for preempted driver close")), 300)),
    ]);

    const replies = writes.map((f) => decodeDriverReply(f));
    expect(replies.map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [3, true],
    ]);

    releaseAct();
    await new Promise((r) => setTimeout(r, 20));
    expect(writes).toHaveLength(2);
  });

  test("preemptClose propagates write failures immediately without unhandled rejections", async () => {
    const queued: string[] = [];
    let waiter: ((r: IteratorResult<string>) => void) | undefined;
    const push = (line: string) => {
      if (waiter !== undefined) {
        const w = waiter;
        waiter = undefined;
        w({ value: line, done: false });
      } else {
        queued.push(line);
      }
    };
    const lines: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<string>> {
            if (queued.length > 0) return Promise.resolve({ value: queued.shift()!, done: false });
            return new Promise((resolve) => {
              waiter = resolve;
            });
          },
        };
      },
    };
    let writes = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const loop = serveDriverOn(
        chat,
        lines,
        () => {
          writes += 1;
          throw new Error("write failed");
        },
        { preemptClose: true },
      );
      push(encodeDriverRequest(1, { op: "open", seed: 1n, bug: null }).trimEnd());
      await expect(
        Promise.race([
          loop,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), 300)),
        ]),
      ).rejects.toThrow("write failed");
      await new Promise((r) => setTimeout(r, 20));
      expect(writes).toBe(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("preemptDelayMs lets fast pipelined open+choices+close finish in order without preempting", async () => {
    const writes: string[] = [];
    const input = (async function* () {
      yield encodeDriverRequest(1, { op: "open", seed: 1n, bug: null }).trimEnd();
      yield encodeDriverRequest(2, { op: "choices", world: world(0) }).trimEnd();
      yield encodeDriverRequest(3, { op: "close" }).trimEnd();
    })();
    await serveDriverOn(chat, input, (frame) => void writes.push(frame), { preemptClose: true, preemptDelayMs: 40 });
    const replies = writes.map((f) => decodeDriverReply(f));
    expect(replies.map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [2, true],
      [3, true],
    ]);
  });
});
