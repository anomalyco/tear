/**
 * The app's behaviour by hand, and each system's declaration as `tear test` reads it. The two
 * hosts are driven for real by `tear test chat.system.ts` (see the README); this file checks the
 * pieces that make those races possible without starting a trial.
 */
import { describe, expect, test } from "bun:test";
import { EPOCH_NS, TestFailure, type OpenCall, type World } from "@anomaly/tear/mbt";
import { MixedClient, applyEvent, busyAfterResponse, type ClientView } from "../app/client.ts";
import chatSystem from "../chat.system.ts";
import mixedSystem from "../mixed.system.ts";

const view = (over: Partial<ClientView> = {}): ClientView => ({ busy: false, transcript: [], inFlight: 0, ...over });

describe("the client's response handling", () => {
  test("keeps busy by default, whatever the response says", () => {
    expect(busyAfterResponse(new Set(), { busy: false })).toBe(true);
    expect(busyAfterResponse(new Set(), { busy: true })).toBe(true);
  });

  test("response-clobbers-sse sets busy false after every response", () => {
    expect(busyAfterResponse(new Set(["response-clobbers-sse"]), { busy: true })).toBe(false);
  });

  test("stale-response-busy trusts the response's snapshot", () => {
    expect(busyAfterResponse(new Set(["stale-response-busy"]), { busy: true })).toBe(true);
    expect(busyAfterResponse(new Set(["stale-response-busy"]), { busy: false })).toBe(false);
  });

  test("a busy event marks the view busy, and an idle event answers it", () => {
    const busy = applyEvent(view({ transcript: ["user: hi"] }), { type: "session.busy", session: "s1" });
    expect(busy).toEqual({ busy: true, transcript: ["user: hi"], inFlight: 0 });
    const idle = applyEvent(busy, { type: "session.idle", session: "s1", reply: "Hello" });
    expect(idle).toEqual({ busy: false, transcript: ["user: hi", "assistant: Hello"], inFlight: 0 });
  });
});

describe("the mixed client's render batching", () => {
  test("events wait for the 10 ms flush, then apply in order", async () => {
    const ui = new MixedClient("http://server.tear.test", new Set());
    ui.onEvent({ type: "session.busy", session: "s1" });
    ui.onEvent({ type: "session.idle", session: "s1", reply: "Hello" });
    expect(ui.view).toEqual({ busy: false, transcript: [], inFlight: 0 });
    expect(ui.renders).toBe(0);
    await Bun.sleep(25);
    expect(ui.view).toEqual({ busy: false, transcript: ["assistant: Hello"], inFlight: 0 });
    expect(ui.renders).toBe(1);
  });
});

const world = (over: Partial<World> = {}): World => ({
  state: undefined,
  step: 0,
  seed: 0n,
  nowNs: EPOCH_NS,
  snapshots: {},
  apps: {},
  calls: [],
  events: [],
  hosts: {},
  services: {},
  env: {
    hold() {},
    release() {},
    advance() {},
    cut() {},
    restart() {},
    evict() {},
  },
  emit() {},
  ...over,
});

const call = (id: string): OpenCall => ({
  id,
  service: "llm",
  method: "POST",
  path: "/v1/chat",
  headers: {},
  body: { messages: [{ role: "user", content: "hi" }] },
  started: true,
});


type CheckWorld = Parameters<NonNullable<typeof chatSystem.check>>[0];
type ReplySent = Parameters<NonNullable<typeof chatSystem.reply>>[1];

const checked = (w: World): CheckWorld => w as unknown as CheckWorld;
const sent = (action: unknown): ReplySent => ({ id: "client#1", step: 1, host: "client", action });
const session = (busy: boolean, transcript: string[]) => ({ sessions: { s1: { busy, transcript } } });

/** The identity a hook's failure reports, or `undefined` if it passed. */
function failureName(run: () => void): string | undefined {
  try {
    run();
    return undefined;
  } catch (err) {
    if (err instanceof TestFailure) return err.failure.name;
    throw err;
  }
}

describe("the test's hooks", () => {
  test("reply accepts the client's submit once the server has the prompt", () => {
    const w = world({ snapshots: { server: session(false, ["user: hi"]) } });
    expect(failureName(() => chatSystem.reply!(checked(w), sent({ kind: "submit", text: "hi" }), { submitted: true }))).toBeUndefined();
  });

  test("reply refuses anything but the submit reply", () => {
    const w = world({ snapshots: { server: session(false, ["user: hi"]) } });
    expect(failureName(() => chatSystem.reply!(checked(w), sent({ kind: "submit", text: "hi" }), { submitted: false }))).toBe(
      "submit-reply",
    );
  });

  test("reply refuses a prompt the server never took", () => {
    const w = world({ snapshots: { server: session(false, ["user: bye"]) } });
    expect(failureName(() => chatSystem.reply!(checked(w), sent({ kind: "submit", text: "hi" }), { submitted: true }))).toBe(
      "server-got-prompt",
    );
  });

  test("check refuses an assistant line the fake model never sent", () => {
    const w = world({
      snapshots: { client: view({ transcript: ["assistant: Bye"] }), server: session(false, ["assistant: Bye"]) },
    });
    expect(failureName(() => void chatSystem.check!(checked(w)))).toBe("server-answered");
  });
});

describe("the system declarations", () => {
  test("chat.system.ts: two hosts, one fake model, the pure client", () => {
    expect(chatSystem.kind).toBe("tear-test");
    expect(Object.keys(chatSystem.hosts)).toEqual(["client", "server"]);
    expect(chatSystem.links).toEqual({ client: ["server"], server: ["llm"] });
    expect(chatSystem.services).toEqual(["llm"]);
    expect(chatSystem.id).toBe("chat-effect");
  });

  test("its choices read the world: a prompt when idle, an answer per open model call", () => {
    const idle = world({ snapshots: { client: view() } });
    expect(chatSystem.choices(idle).map((c) => ("action" in c ? c.action : c.name))).toEqual([
      { client: { kind: "submit", text: "hi" } },
    ]);
    const inFlight = world({ snapshots: { client: view({ inFlight: 1, transcript: ["user: hi"] }) } });
    expect(chatSystem.choices(inFlight)).toEqual([]);
    const answered = chatSystem.choices(world({ snapshots: { client: view() }, calls: [call("llm#1")] }));
    expect(answered.map((c) => ("action" in c ? c.action : c.name))).toEqual([
      { llm: { call: "llm#1", part: { kind: "respond", text: expect.any(String) } } },
    ]);
  });

  test("mixed.system.ts: the mixed client on the same server", () => {
    expect(mixedSystem.kind).toBe("tear-test");
    expect(Object.keys(mixedSystem.hosts)).toEqual(["client", "server"]);
    expect(mixedSystem.services).toEqual(["llm"]);
    expect(mixedSystem.id).toBe("chat-mixed-effect");
  });
});
