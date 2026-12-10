/**
 * The example's own tests: the test declares both hosts, the links, the fake LLM and the one
 * test `tear test chat.system.ts` runs; its choices read the apps, `reply` asserts each host
 * reply and tracks the cancel, and its checks fail with their own identities when the real apps
 * disagree. Then the real `tear test` (`TEAR_BIN`, else a build in the repository's target,
 * else `tear` on PATH): each planted bug is found, shrunk and replayed, and the fixed app passes
 * twice.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { TestFailure, type Sent, type World } from "@anomaly/tear/mbt";
import chat from "../chat.system.ts";
import type { Act } from "../chat.system.ts";
import type { ClientSnapshot } from "../hosts/client.ts";
import type { ServerSnapshot } from "../hosts/server.ts";

const ROOT = join(import.meta.dir, "..");

type State = ReturnType<NonNullable<typeof chat.state>>;
type CheckWorld = Parameters<NonNullable<typeof chat.check>>[0];

interface Over {
  state?: State;
  client?: Partial<ClientSnapshot>;
  server?: ServerSnapshot;
  calls?: World<State>["calls"];
  events?: World<State>["events"];
  nowNs?: bigint;
}

const sent = (host: string, action: unknown): Sent => ({ id: `${host}#1`, step: 1, host, action });

function world(over: Over = {}): World<State> {
  return {
    state: over.state ?? chat.state!(),
    step: 0,
    seed: 0n,
    nowNs: over.nowNs ?? 0n,
    snapshots: {
      client: { busy: false, transcript: [], sending: false, inFlight: 0, idle: null, ...over.client },
      server: over.server ?? { sessions: {} },
    },
    apps: {},
    calls: over.calls ?? [],
    events: over.events ?? [],
    hosts: {
      client: { send: (action) => sent("client", action) },
      server: { send: (action) => sent("server", action) },
    },
    services: { llm: { reply() {} } },
    env: { hold() {}, release() {}, advance() {}, cut() {}, restart() {}, evict() {} },
    emit() {},
  };
}

const checked = (w: World<State>): CheckWorld => w as unknown as CheckWorld;

const session = (busy: boolean, transcript: string[] = []): ServerSnapshot => ({ sessions: { s1: { busy, transcript } } });

const call = {
  id: "llm#1",
  service: "llm",
  method: "POST",
  path: "/v1/chat",
  headers: { "content-type": "application/json" },
  body: { stream: true, messages: [{ role: "user", content: "hi" }] },
  started: true,
} as const;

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

const actions = (w: World<State>): (Act | null)[] =>
  chat.choices(w).map((c) => ("action" in c ? (c.action as Act) : null));

/** The test's LLM actions, with their call and part. */
const llmParts = (w: World<State>) => actions(w).flatMap((a) => (a !== null && "llm" in a ? [a.llm] : []));

describe("the two-host chat test", () => {
  test("names both hosts and the fake LLM each may reach", () => {
    expect(chat.kind).toBe("tear-test");
    expect(Object.keys(chat.hosts)).toEqual(["client", "server"]);
    expect(chat.links).toEqual({ client: ["server"], server: ["llm"] });
    expect(chat.services).toEqual(["llm"]);
    expect(chat.horizonMs).toBe(250);
  });

  test("runs one test with the planted response-clobbers-sse bug", () => {
    expect(chat.id).toBe("two-host-chat");
    expect(chat.maxSteps).toBe(12);
    expect(chat.bug).toBe("response-clobbers-sse");
  });
});

describe("the test's choices read the apps", () => {
  test("at boot: a prompt, a hold and a release", () => {
    const offered = actions(world());
    expect(offered).toContainEqual({ client: { kind: "type", text: "hi" } });
    expect(offered).toContainEqual({ env: { kind: "hold", link: "client>server" } });
    expect(offered).toContainEqual({ env: { kind: "release", link: "client>server" } });
  });

  test("Esc only while the client is busy or its prompt is still on its way", () => {
    expect(actions(world())).not.toContainEqual({ client: { kind: "esc" } });
    expect(actions(world({ client: { busy: true } }))).toContainEqual({ client: { kind: "esc" } });
    expect(actions(world({ client: { sending: true, inFlight: 1 } }))).toContainEqual({ client: { kind: "esc" } });
  });

  test("a reply part for every open LLM call: the head first, then chunks, the end and a cut", () => {
    const open = world({ calls: [call] });
    const first = llmParts(open);
    expect(first.map((a) => a.call)).toEqual(["llm#1", "llm#1"]);
    expect(first.map((a) => a.part.kind)).toEqual(["send", "cut"]);
    open.state.streaming = ["llm#1"];
    const next = llmParts(open);
    expect(next.map((a) => a.part.kind)).toEqual(["send", "end", "cut"]);
  });
});

describe("the test's reply hook asserts each host reply", () => {
  test("a prompt clears the cancel", () => {
    const w = world({ state: { streaming: [], cancelled: true } });
    chat.reply!(w, sent("client", { kind: "type", text: "hi" }), { submitted: true });
    expect(w.state.cancelled).toBe(false);
  });

  test("Esc records the cancel", () => {
    const w = world();
    chat.reply!(w, sent("client", { kind: "esc" }), { aborting: true });
    expect(w.state.cancelled).toBe(true);
  });

  test("a wrong prompt reply fails as submitted", () => {
    const w = world();
    expect(failureName(() => chat.reply!(w, sent("client", { kind: "type", text: "hi" }), { submitted: false }))).toBe(
      "submitted",
    );
  });
});

describe("the test's checks catch disagreement", () => {
  test("busy-agrees: the client is idle while the server runs", () => {
    const w = world({ server: session(true, ["user: hi"]), calls: [call] });
    expect(failureName(() => chat.check!(checked(w)))).toBe("busy-agrees");
  });

  test("idle-reaches-client: the idle shown inside 100 ms of its frame passes", () => {
    const w = world({
      server: session(false),
      client: { idle: { receivedAt: 1_000, shownAt: 1_010 } },
      nowNs: 5_000_000_000n,
    });
    expect(failureName(() => chat.check!(checked(w)))).toBeUndefined();
  });

  test("idle-reaches-client: a late idle fails", () => {
    const w = world({
      server: session(false),
      client: { idle: { receivedAt: 1_000, shownAt: 1_150 } },
    });
    expect(failureName(() => chat.check!(checked(w)))).toBe("idle-reaches-client");
  });

  test("idle-reaches-client: no idle by the deadline fails, at the deadline it passes", () => {
    const pending = { idle: { receivedAt: 1_000, shownAt: null } };
    const atDeadline = world({ server: session(false), client: pending, nowNs: 1_100_000_000n });
    const justAfter = world({ server: session(false), client: pending, nowNs: 1_100_000_001n });
    expect(failureName(() => chat.check!(checked(atDeadline)))).toBeUndefined();
    expect(failureName(() => chat.check!(checked(justAfter)))).toBe("idle-reaches-client");
  });

  test("cancelled-prompt-runs: the server runs a prompt the user cancelled", () => {
    const state = chat.state!();
    state.cancelled = true;
    const w = world({ state, client: { busy: true }, server: session(true, ["user: hi"]) });
    expect(failureName(() => chat.check!(checked(w)))).toBe("cancelled-prompt-runs");
  });

  test("cancelled-prompt-calls: a cancelled prompt leaves an LLM call open", () => {
    const state = chat.state!();
    state.cancelled = true;
    const w = world({ state, calls: [call] });
    expect(failureName(() => chat.check!(checked(w)))).toBe("cancelled-prompt-calls");
  });

  test("transcripts-agree: the client and server show different chats once idle", () => {
    const w = world({ client: { transcript: ["user: hi"] }, server: session(false, []) });
    expect(failureName(() => chat.check!(checked(w)))).toBe("transcripts-agree");
  });
});

/** Whether `bin` is a tear that runs `*.system.ts` tests. */
function runsSystem(bin: string): boolean {
  try {
    const r = Bun.spawnSync([bin, "test", "--help"], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 && r.stdout.toString().includes("*.system.ts");
  } catch {
    return false;
  }
}

function findTear(): string | null {
  const env = process.env["TEAR_BIN"];
  if (env !== undefined && env !== "") {
    if (!existsSync(env)) throw new Error(`TEAR_BIN is ${env}, which doesn't exist`);
    return runsSystem(env) ? env : null;
  }
  const repo = join(ROOT, "..", "..");
  const candidates = ["target/release", "target/debug"]
    .map((dir) => join(repo, dir, "tear"))
    .filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(runsSystem) ?? null;
}

const TEAR = findTear();

interface Failure {
  origin: { operator: string };
  replayToken: string;
  steps: unknown[];
}

interface Report {
  status: string;
  failure?: Failure | null;
  token?: string;
}

function tear(args: string[]): Report {
  const r = Bun.spawnSync([TEAR!, "test", ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const text = r.stdout.toString();
  try {
    return JSON.parse(text) as Report;
  } catch {
    throw new Error(`tear test ${args.join(" ")} printed no report:\n${text}\n${r.stderr.toString()}`);
  }
}

/** Runs a bug's exploration, checks its replay reproduces it, and returns the failure operator. */
function foundAndReplayed(bug: string[], expected: string): string {
  const found = tear(["chat.system.ts", ...bug, "--schedule", "pct", "--runs", "30"]);
  expect(found.status).toBe("fail");
  expect(found.failure!.origin.operator.startsWith(expected)).toBe(true);
  expect(found.failure!.steps.length).toBeGreaterThan(0);

  const again = tear(["chat.system.ts", "--test", "two-host-chat", ...bug, "--replay", found.failure!.replayToken]);
  expect(again.status).toBe("fail");
  expect(again.failure!.origin.operator).toBe(found.failure!.origin.operator);
  expect(again.token).toBe(found.failure!.replayToken);
  return found.failure!.origin.operator;
}

describe.skipIf(TEAR === null)("two-host-race under the real tear test", () => {
  test(
    "the declared response-clobbers-sse bug is found, shrunk and replayed",
    () => {
      expect(foundAndReplayed(["--plant-bug"], "assert:busy-agrees")).toBe("assert:busy-agrees");
    },
    300_000,
  );

  test(
    "abort-before-prompt is found, shrunk and replayed",
    () => {
      expect(
        foundAndReplayed(["--bug-name", "abort-before-prompt"], "assert:cancelled-prompt-").startsWith(
          "assert:cancelled-prompt-",
        ),
      ).toBe(true);
    },
    300_000,
  );

  test(
    "slow-idle-flush is found, shrunk and replayed",
    () => {
      expect(foundAndReplayed(["--bug-name", "slow-idle-flush"], "assert:idle-reaches-client")).toBe(
        "assert:idle-reaches-client",
      );
    },
    300_000,
  );

  test(
    "the fixed app passes every exchange twice",
    () => {
      const fixed = tear(["chat.system.ts", "--schedule", "pct", "--runs", "20", "--twice"]);
      expect(fixed.status).toBe("pass");
      expect(fixed.failure).toBeNull();
    },
    300_000,
  );
});
