/**
 * The job runner as a test: the runner host starts build and test jobs, each a subprocess
 * answered by the `shell` stand-in service (`POST /spawn`), all at once or streamed as NDJSON, then
 * ended (an exit 0) or cut (a `SIGKILL`). The user may cancel a running job, and a job still
 * running 30 s after it started times out; either kills it with `SIGTERM`.
 *
 * The choices read the runner's own snapshot and the calls the shell service has open, the way a
 * user would: a job is offered output and an end only while the runner says it is running, and
 * an answer goes to the call it started. The test's optional state keeps each job's outcome, so
 * `check` catches a finished job changing its mind.
 */
import {
  assert,
  choice,
  expect,
  reply,
  test,
  type Choice,
  type OpenCall,
  type ReplyPart,
  type World,
} from "@anomaly/tear/mbt";
import type { JobKind, RunnerSnap, Status } from "./app/runner.ts";
import { runnerHost } from "./hosts/runner.ts";

/** The app's 30 s job timeout (`app/runner.ts` exports the same; a host loads the app itself). */
export const TIMEOUT_MS = 30_000;
/** The version `git rev-parse --short HEAD` prints in the fixed trial. */
export const VERSION = "abc123";

const MAX_JOBS = 2;
const WORKDIR = "/workspace";

export type RunnerAction = { kind: "run"; job: JobKind } | { kind: "cancel"; job: string } | { kind: "version" };

/** A step: an action on the runner, an answer on a shell call, or the clock moving. */
export type Action = { runner: RunnerAction } | { shell: { call: string; part: ReplyPart } } | { env: { kind: "advance"; by: { ms: number } } };

/** What the test remembers: each job's outcome, and where its spawn request went. */
export interface Ref {
  jobs: Record<string, { kind: JobKind; status: Status }>;
  /** Job id → the shell call that runs it. */
  calls: Record<string, string>;
  /** Shell calls whose streamed answer has started. */
  streamed: Record<string, true>;
}

const COMMANDS: Record<JobKind, string[]> = { build: ["make", "build"], test: ["bun", "test"] };
const VERSION_CMD = ["git", "rev-parse", "--short", "HEAD"];

const snapshotOf = (w: World<Ref>): RunnerSnap => w.snapshots["runner"] as RunnerSnap;

/** The spawn service's open calls. */
const spawnCalls = (calls: readonly OpenCall[]): OpenCall[] => calls.filter((c) => c.service === "shell" && c.path === "/spawn");

/** The command a spawn call asked for, when its body is the JSON object the switch sends. */
function commandOf(call: OpenCall): string[] | null {
  const body = call.body as { cmd?: unknown } | null;
  if (typeof body !== "object" || body === null) return null;
  const cmd = body.cmd;
  return Array.isArray(cmd) && cmd.every((arg) => typeof arg === "string") ? (cmd as string[]) : null;
}

const sameCommand = (call: OpenCall, cmd: string[]): boolean => commandOf(call)?.join(" ") === cmd.join(" ");

/**
 * Pairs each job with the spawn call that started it: the runner answers `run` with the job's
 * id, and the request is open at the step's quiet, so the newest call for the job's command is
 * its own.
 */
function noteCalls(w: World<Ref>): void {
  const taken = new Set(Object.values(w.state.calls));
  for (const [id, job] of Object.entries(w.state.jobs)) {
    if (w.state.calls[id] !== undefined) continue;
    const call = spawnCalls(w.calls).find((c) => !taken.has(c.id) && sameCommand(c, COMMANDS[job.kind]));
    if (call === undefined) continue;
    expect(call, `job-${id}-spawn`).toMatch({
      service: "shell",
      method: "POST",
      path: "/spawn",
      body: { cmd: COMMANDS[job.kind], cwd: WORKDIR },
    });
    w.state.calls[id] = call.id;
    taken.add(call.id);
  }
}

/**
 * Locks in each running job's outcome as the last quiet reported it. A job's first finish is
 * final; the state keeps it so a later timer firing is caught as a change.
 */
function absorb(w: World<Ref>): void {
  const snap = snapshotOf(w);
  for (const [id, ref] of Object.entries(w.state.jobs)) {
    if (ref.status !== "running") continue;
    const job = snap.jobs[id];
    if (job !== undefined && job.status !== "running") ref.status = job.status;
  }
}

/** A stream's head and its first line, sent as one part. */
function together(...parts: ReplyPart[]): ReplyPart {
  let text = "";
  for (const part of parts) {
    if (part.kind !== "send" || part.text === undefined) throw new Error("together needs send parts");
    text += part.text;
  }
  return { kind: "send", text };
}

function choices(w: World<Ref>): Choice<Action>[] {
  const snap = snapshotOf(w);
  const out: Choice<Action>[] = [];
  const jobs = Object.entries(snap.jobs);
  if (jobs.length < MAX_JOBS) {
    out.push(choice({ runner: { kind: "run", job: "build" } }, 2));
    out.push(choice({ runner: { kind: "run", job: "test" } }, 2));
  }
  for (const [id, job] of jobs) {
    if (job.status !== "running") continue;
    const call = w.state.calls[id];
    if (call === undefined || !w.calls.some((c) => c.id === call)) continue;
    const open = (part: ReplyPart): Action => ({ shell: { call, part } });
    const streamed = w.state.streamed[call] === true;
    const stdout = reply.shellStdout(`${job.kind} step\n`);
    const stderr = reply.shellStderr("warning\n");
    out.push(choice(open(streamed ? stdout : together(reply.shellStreamHead(), stdout)), 2));
    out.push(choice(open(streamed ? stderr : together(reply.shellStreamHead(), stderr))));
    if (streamed) {
      out.push(choice(open(reply.end()), 2));
      out.push(choice(open(reply.cut())));
    } else {
      out.push(choice(open(reply.shellExit(0, { stdout: "ok\n" })), 2));
      out.push(choice(open(reply.shellExit(2, { stderr: "error\n" }))));
    }
    out.push(choice({ runner: { kind: "cancel", job: id } }));
  }
  out.push(choice({ env: { kind: "advance", by: { ms: TIMEOUT_MS } } }));
  // Last, so a run that drops it keeps every other choice where it was (it shrinks).
  const versionCalls = spawnCalls(w.calls).filter((c) => sameCommand(c, VERSION_CMD));
  if (snap.version === null && versionCalls.length === 0) out.push(choice({ runner: { kind: "version" } }));
  for (const call of versionCalls) {
    out.push(choice({ shell: { call: call.id, part: reply.shellExit(0, { stdout: `${VERSION}\n` }) } }, 2));
  }
  return out;
}

export const shellRunnerTest = test<Action, Ref>({
  id: "shell-runner",
  description: "a job runner whose subprocesses are answered by the shell service",
  maxSteps: 8,
  bug: "leaked-timeout",
  hosts: { runner: runnerHost },
  links: { runner: ["shell"] },
  services: ["shell"],
  // Time moves only when the test advances it, so it knows every job's timeout.
  horizonMs: 0,
  // A bounded run can end with a job's send waiting on its spawn call; the next step would
  // answer it, but this trial stopped at maxSteps.
  allowPending: true,
  state: (): Ref => ({ jobs: {}, calls: {}, streamed: {} }),

  choices,

  act(w, action) {
    // The world's snapshot is the quiet before this step: lock in what it showed.
    absorb(w);
    noteCalls(w);
    if ("runner" in action) {
      w.hosts.runner.send(action.runner);
    } else if ("shell" in action) {
      w.services.shell.reply(action.shell.call, action.shell.part);
      if (action.shell.part.kind === "send") w.state.streamed[action.shell.call] = true;
    } else {
      w.env.advance(action.env.by.ms);
    }
  },

  reply(w, sent, value) {
    if (sent.host !== "runner") return;
    const action = sent.action;
    if (action.kind === "run") {
      const expected = `j${Object.keys(w.state.jobs).length + 1}`;
      expect(value, "run-reply").toMatch({ job: expected });
      const started = value as { job: string; pid: number };
      assert(
        typeof started.pid === "number" && started.pid >= 60000,
        "run-pid",
        `a run's reply carries a PID, counted from 60000 (got ${String(started.pid)})`,
      );
      w.state.jobs[started.job] = { kind: action.job, status: "running" };
      noteCalls(w);
    } else if (action.kind === "cancel") {
      expect(value, "cancel-reply").toEqual({ cancelled: true });
    } else {
      expect(value, "version-reply").toEqual({ version: VERSION });
    }
  },

  check(w) {
    const snap = snapshotOf(w);
    for (const id of Object.keys(snap.jobs)) {
      assert(w.state.jobs[id] !== undefined, `job-${id}-known`, `the runner has job ${id}, which no action started`);
    }
    for (const [id, ref] of Object.entries(w.state.jobs)) {
      const job = snap.jobs[id];
      assert(job !== undefined, `job-${id}-present`, `the runner lost job ${id}`);
      expect(job.kind, `job-${id}-kind`).toEqual(ref.kind);
      // A running job may finish at any step; once it has, its outcome is locked.
      if (ref.status !== "running") expect(job.status, `job-${id}-status`).toEqual(ref.status);
    }
    for (const call of w.calls) {
      expect(call, `call-${call.id}-spawn`).toMatch({ service: "shell", method: "POST", path: "/spawn" });
    }
    if (snap.version !== null) expect(snap.version, "version").toEqual(VERSION);
  },
});

export default shellRunnerTest;
