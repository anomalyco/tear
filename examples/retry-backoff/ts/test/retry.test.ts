/**
 * The example's own tests: the test declaration, its choices reading the real app and the calls
 * it holds open, and the oracle that catches the planted bug. Then the real `tear test`
 * (`TEAR_BIN`, else a build in the repository's target, else `tear` on PATH): the bug found,
 * shrunk to four steps and replayed, and the fixed app passing.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { TestFailure, type CheckWorld, type Choice, type HostCtx, type OpenCall, type Sent } from "@anomaly/tear/mbt";
import retry, { BUG, chatHost } from "../retry.tear.ts";
import type { Act, ChatAction, Obs, Oracle } from "../retry.types.ts";
import { ChatApp } from "../chat-app.ts";

const ROOT = join(import.meta.dir, "..");

type Hosts = { chat: typeof chatHost };

function context(bug?: string): HostCtx {
  return {
    seed: 0n,
    ...(bug === undefined ? {} : { bug }),
    services: { llm: "http://127.0.0.1:1" },
    dataDir: "",
  };
}

/** Exact actions by the host they name, or `llm/<part>`. */
function labels(choices: Choice<Act>[]): string[] {
  return choices.map((c) => {
    if (!("action" in c)) return c.name;
    const a = c.action;
    return "chat" in a ? a.chat.op : `llm/${a.llm.part.kind}`;
  });
}

const call: OpenCall = {
  id: "llm#1",
  service: "llm",
  method: "POST",
  path: "/v1/chat",
  headers: { "content-type": "application/json" },
  body: { prompt: "hi", attempt: 0 },
  started: true,
};

interface Harness {
  app: ChatApp;
  world: CheckWorld<Oracle, Hosts>;
  /** The calls the app has open; `choices` reads them from the world. */
  calls: OpenCall[];
  /** One tear step: act, the host answers each send, then reply and check. */
  step(action: Act): Promise<void>;
}

/** A trial's world, as tear builds it: the app, its snapshot at quiet, the oracle and the send handle. */
async function start(bug?: string): Promise<Harness> {
  const ctx = context(bug);
  const app = await chatHost.open(ctx);
  const calls: OpenCall[] = [];
  const sent: Sent<ChatAction>[] = [];
  let step = 0;
  const world: CheckWorld<Oracle, Hosts> = {
    state: { finished: [], busy: false, attempt: 0, text: false, interrupted: false },
    get step() {
      return step;
    },
    seed: 0n,
    ...(bug === undefined ? {} : { bug }),
    nowNs: 0n,
    get snapshots() {
      return { chat: app.snapshot() };
    },
    apps: { chat: app },
    get calls() {
      return calls;
    },
    events: [],
    hosts: {
      chat: {
        send(action: ChatAction): Sent<ChatAction> {
          const one = { id: `chat#${sent.length + 1}`, step, host: "chat", action };
          sent.push(one);
          return one;
        },
      },
    },
    services: { llm: { reply() {} } },
    env: { hold() {}, release() {}, advance() {}, cut() {}, restart() {}, evict() {} },
    emit() {},
    collect() {},
  };
  return {
    app,
    world,
    calls,
    async step(action: Act): Promise<void> {
      step += 1;
      await retry.act?.(world, action);
      const answered: { one: Sent<ChatAction>; reply: Obs }[] = [];
      for (const one of sent.splice(0)) answered.push({ one, reply: await chatHost.act(app, one.action, ctx) });
      for (const { one, reply } of answered) await retry.reply?.(world, one, reply);
      await retry.check?.(world);
    },
  };
}

/**
 * A trial one cut into the run: the oracle records the first call dropped before any text, and
 * the app is placed in the state that drop left it in (its retry is backing off).
 */
async function backingOff(buggy: boolean): Promise<Harness> {
  const h = await start(buggy ? BUG : undefined);
  h.app.entries.push({ text: "", finished: null });
  h.app.phase = "requesting";
  h.world.state.finished.push(null);
  h.world.state.busy = true;
  await h.step({ llm: { call: "llm#1", part: { kind: "cut" } } });
  h.app.phase = "backingOff";
  return h;
}

describe("the test declaration", () => {
  test("composes the chat app as a local host, with its service, bug and step budget", () => {
    expect(retry.kind).toBe("tear-test");
    expect(retry.id).toBe("retry-backoff-ts");
    expect(retry.bug).toBe(BUG);
    expect(retry.services).toEqual(["llm"]);
    expect(retry.maxSteps).toBe(10);
    expect(Object.keys(retry.hosts)).toEqual(["chat"]);
    expect(retry.hosts.chat).toBe(chatHost);
  });
});

describe("the choices read the real app and its open calls", () => {
  test("idle: send a prompt, interrupt or read", async () => {
    const h = await start();
    expect(labels(retry.choices(h.world))).toEqual(["Send", "Send", "Interrupt", "Read"]);
  });

  test("a call before the head: start it or cut it", async () => {
    const h = await start();
    h.app.phase = "requesting";
    h.calls.push(call);
    expect(labels(retry.choices(h.world))).toEqual(["llm/send", "llm/cut", "Interrupt", "Read"]);
  });

  test("once the head arrived: stream a chunk, end it or cut it", async () => {
    const h = await start();
    h.app.phase = "requesting";
    h.app.streaming = true;
    h.calls.push(call);
    expect(labels(retry.choices(h.world))).toEqual(["llm/send", "llm/end", "llm/cut", "Interrupt", "Read"]);
  });
});

describe("the oracle", () => {
  test("an interrupt inside the backoff aborts the entry", async () => {
    const h = await backingOff(false);
    await h.step({ chat: { op: "Interrupt" } });
    expect(h.app.entries[0]!.finished).toBe("aborted");
    await h.step({ chat: { op: "Read" } });
    expect(h.world.state).toEqual({ finished: ["aborted"], busy: false, attempt: 1, text: false, interrupted: true });
  });

  test("the planted bug leaves the entry unfinished and Read fails on it", async () => {
    const h = await backingOff(true);
    await h.step({ chat: { op: "Interrupt" } });
    expect(h.app.entries[0]!.finished).toBeNull();
    const err = await h.step({ chat: { op: "Read" } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TestFailure);
    const failure = (err as TestFailure).failure;
    expect(failure.name).toBe("transcript");
    expect(failure.expected).toEqual({ finished: ["aborted"], busy: false });
    expect(failure.observed).toEqual({ finished: [null], busy: false });
  });

  test("the buggy app only leaves the entry unfinished when interrupted in the backoff", () => {
    const app = new ChatApp("http://127.0.0.1:1", true);
    app.entries.push({ text: "", finished: null });
    app.phase = "requesting";
    app.interrupt();
    expect(app.entries[0]!.finished).toBe("aborted");
  });
});

/** Whether `bin` is a tear that runs single-host test files. */
function runsTests(bin: string): boolean {
  try {
    const r = Bun.spawnSync([bin, "test", "--help"], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 && r.stdout.toString().includes("*.tear.ts");
  } catch {
    return false;
  }
}

function findTear(): string | null {
  const env = process.env["TEAR_BIN"];
  if (env !== undefined && env !== "") {
    if (!existsSync(env)) throw new Error(`TEAR_BIN is ${env}, which doesn't exist`);
    return runsTests(env) ? env : null;
  }
  const candidates = ["target/release", "target/debug"]
    .map((dir) => join(ROOT, "..", "..", "..", dir, "tear"))
    .filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(runsTests) ?? null;
}

const TEAR = findTear();

interface Failure {
  kind: { kind: string; name?: string };
  origin: { operator: string };
  replayToken: string;
  steps: { step: { chat?: { op?: string }; llm?: { part?: { kind: string } } }; snapshot?: unknown }[];
}

interface Report {
  status: string;
  failure?: Failure | null;
  identical?: boolean | null;
}

function tear(args: string[]): Report {
  const r = Bun.spawnSync([TEAR!, "test", ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const text = r.stdout.toString();
  try {
    return JSON.parse(text) as Report;
  } catch {
    throw new Error(`tear ${args.join(" ")} printed no report:\n${text}\n${r.stderr.toString()}`);
  }
}

const steps = (r: Report): string[] =>
  (r.failure?.steps ?? []).map((s) => s.step.chat?.op ?? (s.step.llm === undefined ? "" : "llm"));

describe.skipIf(TEAR === null)("retry-backoff under the real tear test", () => {
  test(
    "the planted backoff interrupt is found, shrunk to four steps and replayed; the fixed app passes",
    () => {
      const found = tear(["retry.tear.ts", "retry-backoff-ts", "--seed", "3", "--runs", "80", "--plant-bug"]);
      expect(found.status).toBe("fail");
      expect(found.failure!.origin.operator).toBe("assert:transcript@/finished/0");
      expect(steps(found)).toEqual(["Send", "llm", "Interrupt", "Read"]);
      expect(found.failure!.steps[1]!.step.llm!.part!.kind).toBe("cut");
      expect(found.failure!.steps[1]!.snapshot).toEqual({ entries: 1, busy: true, backingOff: true });

      const again = tear(["retry.tear.ts", "retry-backoff-ts", "--plant-bug", "--replay", found.failure!.replayToken, "--twice"]);
      expect(again.status).toBe("fail");
      expect(again.identical).toBe(true);
      expect(again.failure!.origin.operator).toBe(found.failure!.origin.operator);
      expect(steps(again)).toEqual(steps(found));

      const fixed = tear(["retry.tear.ts", "retry-backoff-ts", "--seed", "3", "--runs", "80"]);
      expect(fixed.status).toBe("pass");
    },
    300_000,
  );
});
