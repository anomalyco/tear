/**
 * The job runner, end to end. In process: the test's own hooks, with the shell service's answers
 * recorded by hand, show a job's subprocess going out as `POST /spawn`, its outcome locked in,
 * and the planted bug (a finished job's timeout still firing) caught by `check`. Then the real
 * `tear test` (`TEAR_BIN`, else a build in the repository's `target`, else `tear` on PATH):
 * the fixed runner passes and runs the same twice; with the bug planted, tear finds it, shrinks
 * it to a job, its exit and the clock passing the timeout, and replays it the same every time.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type SystemReply, type SystemRequest, TEAR_EPOCH_NS } from "@anomaly/tear/host/system";
import { TestFailure, type CheckWorld, type Choice, type OpenCall, type ReplyPart, type Sent } from "@anomaly/tear/mbt";
import type { Job, RunnerSnap, Status } from "../app/runner.ts";
import { runnerHost } from "../hosts/runner.ts";
import shellRunnerTest, { type Action, type Ref, TIMEOUT_MS } from "../runner.system.ts";

const ROOT = join(import.meta.dir, "..");
const URLS = { runner: "http://runner.tear.test", shell: "http://shell.tear.test" };
const MS = 1_000_000n;

describe("the test declaration", () => {
  test("runner.system.ts names the runner host, its link to the shell service and the test", () => {
    expect(shellRunnerTest.kind).toBe("tear-test");
    expect(Object.keys(shellRunnerTest.hosts)).toEqual(["runner"]);
    expect(shellRunnerTest.links).toEqual({ runner: ["shell"] });
    expect(shellRunnerTest.services).toEqual(["shell"]);
    expect(shellRunnerTest.horizonMs).toBe(0);
    expect(shellRunnerTest.id).toBe("shell-runner");
    expect(shellRunnerTest.bug).toBe("leaked-timeout");
  });
});

const job = (status: Status, over: Partial<Job> = {}): Job => ({
  kind: "build",
  pid: 60000,
  status,
  stdout: "",
  stderr: "",
  exitCode: null,
  signal: null,
  ...over,
});

const spawnCall = (id: string, cmd: string[]): OpenCall => ({
  id,
  service: "shell",
  method: "POST",
  path: "/spawn",
  headers: {},
  body: { cmd, cwd: "/workspace" },
  started: true,
});

/** A world the test's hooks see, with its commands recorded instead of sent. */
interface Harness {
  world: CheckWorld<Ref>;
  sends: { host: string; action: unknown }[];
  replies: { service: string; call: string; part: ReplyPart }[];
  advances: number[];
}

function harness(snap: RunnerSnap, calls: OpenCall[] = [], state?: Ref): Harness {
  const out: Harness = {
    world: undefined as unknown as CheckWorld<Ref>,
    sends: [],
    replies: [],
    advances: [],
  };
  let n = 0;
  out.world = {
    state: state ?? { jobs: {}, calls: {}, streamed: {} },
    step: 1,
    seed: 1n,
    nowNs: TEAR_EPOCH_NS,
    snapshots: { runner: snap },
    apps: {},
    calls,
    events: [],
    hosts: {
      runner: {
        send: (action: unknown): Sent => {
          out.sends.push({ host: "runner", action });
          n += 1;
          return { id: `runner#${n}`, step: 1, host: "runner", action };
        },
      },
    },
    services: {
      shell: {
        reply: (call: string, part: ReplyPart): void => {
          out.replies.push({ service: "shell", call, part });
        },
      },
    },
    env: {
      hold: () => {},
      release: () => {},
      advance: (ms: number) => {
        out.advances.push(ms);
      },
      cut: () => {},
      restart: () => {},
      evict: () => {},
    },
    emit: () => {},
    collect: () => {},
  };
  return out;
}

/** A choice's action as the runner sees it: `runner/run`, `shell` or `env`. */
function label(c: Choice<Action>): string {
  if (!("action" in c)) return c.name;
  if ("runner" in c.action) return `runner/${c.action.runner.kind}`;
  return "shell" in c.action ? "shell" : "env";
}

describe("the test's hooks, in process", () => {
  test("choices read the runner's snapshot and the shell calls it has open", () => {
    expect(shellRunnerTest.choices(harness({ jobs: {}, version: null }).world).map(label)).toEqual([
      "runner/run",
      "runner/run",
      "env",
      "runner/version",
    ]);
    const running = harness(
      { jobs: { j1: job("running") }, version: null },
      [spawnCall("shell#1", ["make", "build"])],
      { jobs: { j1: { kind: "build", status: "running" } }, calls: { j1: "shell#1" }, streamed: {} },
    );
    const offered = shellRunnerTest.choices(running.world);
    const shells = offered.filter((c) => "action" in c && "shell" in c.action) as Extract<Choice<Action>, { action: Action }>[];
    expect(shells.map((c) => (c.action as { shell: { call: string } }).shell.call)).toEqual([
      "shell#1",
      "shell#1",
      "shell#1",
      "shell#1",
    ]);
    expect(offered.map(label)).toContain("runner/cancel");
  });

  test("a run's reply records the job and pairs it with its spawn call", () => {
    const h = harness({ jobs: {}, version: null }, [spawnCall("shell#1", ["make", "build"])]);
    const sent: Sent = { id: "runner#1", step: 1, host: "runner", action: { kind: "run", job: "build" } };
    shellRunnerTest.reply!(h.world, sent, { job: "j1", pid: 60000 });
    expect(h.world.state.jobs).toEqual({ j1: { kind: "build", status: "running" } });
    expect(h.world.state.calls).toEqual({ j1: "shell#1" });
  });

  test("act sends the action and locks in the quiet's finished jobs before it", () => {
    const state: Ref = { jobs: { j1: { kind: "build", status: "running" } }, calls: { j1: "shell#1" }, streamed: {} };
    const h = harness({ jobs: { j1: job("succeeded") }, version: null }, [], state);
    shellRunnerTest.act!(h.world, { env: { kind: "advance", by: { ms: TIMEOUT_MS } } });
    expect(h.world.state.jobs).toEqual({ j1: { kind: "build", status: "succeeded" } });
    expect(h.advances).toEqual([TIMEOUT_MS]);
    const run = harness({ jobs: {}, version: null });
    shellRunnerTest.act!(run.world, { runner: { kind: "run", job: "build" } });
    expect(run.sends).toEqual([{ host: "runner", action: { kind: "run", job: "build" } }]);
  });

  test("check catches a finished job that changes its outcome", () => {
    const state: Ref = { jobs: { j1: { kind: "build", status: "succeeded" } }, calls: { j1: "shell#1" }, streamed: {} };
    const changed = harness({ jobs: { j1: job("timed-out", { signal: "SIGTERM" }) }, version: null }, [], state);
    let failure: TestFailure | undefined;
    try {
      shellRunnerTest.check!(changed.world);
    } catch (err) {
      if (err instanceof TestFailure) failure = err;
      else throw err;
    }
    expect(failure?.failure.name).toBe("job-j1-status");
    expect(failure?.failure.expected).toBe("succeeded");
    expect(failure?.failure.observed).toBe("timed-out");
    shellRunnerTest.check!(harness({ jobs: { j1: job("succeeded") }, version: null }, [], state).world);
  });
});

/** The runner host in this process, with the shell service answered by hand. */
async function runnerNode(bug: string | null) {
  const d = runnerHost.dispatcher();
  let id = 0;
  let seq = 0n;
  const ok = (r: SystemReply) => {
    if (!r.ok) throw new Error(`${r.error.kind}: ${r.error.message}`);
    return r as Extract<SystemReply, { ok: true }> & { result?: unknown };
  };
  const send = async (request: SystemRequest) => ok(await d.handle(++id, request));
  await send({
    op: "open",
    test: shellRunnerTest.id,
    seed: 1n,
    nowNs: TEAR_EPOCH_NS,
    nodes: ["runner"],
    urls: URLS,
    dataDir: "/tmp/opencode/tear-shell-runner",
    bug,
    restart: false,
  });
  return {
    act: (action: unknown, nowNs = TEAR_EPOCH_NS) => send({ op: "act", node: "runner", nowNs, action, schedules: {} }),
    answer: (conn: string, v: unknown) =>
      send({
        op: "turn",
        node: "runner",
        nowNs: TEAR_EPOCH_NS,
        deliver: { conn, from: "shell", to: "runner", kind: "response", status: 200, headers: { "content-type": "application/json" }, body: { text: JSON.stringify(v) }, seq: ++seq },
        schedules: {},
      }),
    timers: (nowNs: bigint) => send({ op: "turn", node: "runner", nowNs, timers: true, schedules: {} }),
    observe: async (nowNs = TEAR_EPOCH_NS) => (await send({ op: "settle", node: "runner", nowNs })).result as { jobs: Record<string, { status: string }> },
    close: () => d.handle(++id, { op: "close" }),
  };
}

describe("a job, in process", () => {
  for (const [bug, status] of [
    [null, "succeeded"],
    ["leaked-timeout", "timed-out"],
  ] as const) {
    test(`a build that exits 0, then 30 s pass: ${status}${bug === null ? "" : " with the bug"}`, async () => {
      const n = await runnerNode(bug);
      const started = await n.act({ kind: "run", job: "build" });
      expect(started.result).toEqual({ job: "j1", pid: 60000 });
      expect(started.out.map((m) => [m.kind, m.to, (m as { url?: string }).url, (m as { body?: { text: string } }).body?.text])).toEqual([
        ["request", "shell", "http://shell.tear.test/spawn", JSON.stringify({ cmd: ["make", "build"], cwd: "/workspace" })],
      ]);
      await n.answer("runner/0", { exitCode: 0, stdout: "ok\n" });
      expect((await n.observe()).jobs["j1"]).toMatchObject({ status: "succeeded", stdout: "ok\n", exitCode: 0 });
      const later = TEAR_EPOCH_NS + BigInt(TIMEOUT_MS) * MS;
      const fired = await n.timers(later);
      expect(fired.out).toEqual([]);
      expect((await n.observe(later)).jobs["j1"]!.status).toBe(status);
      await n.close();
    });
  }
});

/** Whether `bin` is a tear that runs systems. */
function runsSystems(bin: string): boolean {
  try {
    const r = Bun.spawnSync([bin, "test", "--help"], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 && r.stdout.toString().includes(".system.ts");
  } catch {
    return false;
  }
}

function findTear(): string | null {
  const env = process.env["TEAR_BIN"];
  if (env !== undefined && env !== "") {
    if (!existsSync(env)) throw new Error(`TEAR_BIN is ${env}, which doesn't exist`);
    return env;
  }
  const candidates = ["target/release", "target/debug"].map((dir) => join(ROOT, "..", "..", dir, "tear")).filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(runsSystems) ?? null;
}

const TEAR = findTear();

interface Report {
  status: string;
  failure?: {
    kind: { kind: string; name?: string };
    replayToken: string;
    steps: { tag: string }[];
  } | null;
  twice?: { same: boolean };
}

function tear(file: string, args: string[]): Report {
  const r = Bun.spawnSync([TEAR!, "test", file, ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const text = r.stdout.toString();
  try {
    return JSON.parse(text) as Report;
  } catch {
    throw new Error(`tear ${args.join(" ")} printed no report:\n${text}\n${r.stderr.toString()}`);
  }
}

describe.skipIf(TEAR === null)("the runner under the real tear test", () => {
  test(
    "the fixed runner passes 200 runs and runs the same twice",
    () => {
      const fixed = tear("runner.system.ts", ["--runs", "200"]);
      expect(fixed.status).toBe("pass");
      expect(tear("runner.system.ts", ["--runs", "50", "--twice"]).twice?.same).toBe(true);
    },
    300_000,
  );

  test(
    "the planted leaked timeout is found, shrunk to a job, its exit and 30 s, and replayed the same",
    () => {
      // A fixed seed, so the shrunk run is the same every time this test runs.
      const found = tear("runner.system.ts", ["--plant-bug", "--runs", "200", "--seed", "2"]);
      expect(found.status).toBe("fail");
      const f = found.failure!;
      expect(f.kind.kind).toBe("assert");
      expect(f.kind.name).toBe("job-j1-status");
      expect(f.steps.map((s) => s.tag)).toEqual(["runner/run", "shell", "env/advance"]);
      const fingerprint = (r: Report) => JSON.stringify({ status: r.status, kind: r.failure?.kind, steps: r.failure?.steps });
      const first = tear("runner.system.ts", ["--plant-bug", "--replay", f.replayToken]);
      expect(first.status).toBe("fail");
      for (let i = 0; i < 4; i++) expect(fingerprint(tear("runner.system.ts", ["--plant-bug", "--replay", f.replayToken]))).toBe(fingerprint(first));
      expect(tear("runner.system.ts", ["--plant-bug", "--replay", f.replayToken, "--twice"]).twice?.same).toBe(true);
    },
    300_000,
  );

  test(
    "without the link to the shell service, the subprocess is unhooked traffic",
    () => {
      const r = tear("test/unlinked.system.ts", ["--runs", "20"]);
      expect(r.status).toBe("fail");
      expect(JSON.stringify(r.failure?.kind)).toContain("nhooked");
    },
    300_000,
  );
});
