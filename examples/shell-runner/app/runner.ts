/**
 * A job runner: it runs build and test commands, streams each one's stdout and stderr into the
 * job's log, lets the user cancel a job (`SIGTERM`), and gives every job a 30 s timeout. Builds go
 * through `Bun.spawn` (reading its streams), tests through `node:child_process` `spawn` (`data`
 * events), and the version through `execFile`. Plain code: nothing here knows about tear.
 *
 * The planted bug (`leaked-timeout`): the job's timeout isn't cleared when the job ends, so it
 * still fires 30 s after the start and marks a finished job as timed out.
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

export const TIMEOUT_MS = 30_000;
export const WORKDIR = "/workspace";

export type JobKind = "build" | "test";
export type Status = "running" | "succeeded" | "failed" | "cancelled" | "timed-out" | "killed";

export interface Job {
  kind: JobKind;
  pid: number;
  status: Status;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: string | number | null;
}

export interface RunnerSnap {
  jobs: Record<string, Job>;
  version: string | null;
}

async function pump(stream: ReadableStream<Uint8Array>, onText: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
  const tail = decoder.decode();
  if (tail !== "") onText(tail);
}

export function createRunner(opts: { bug: string | null }) {
  const jobs = new Map<string, Job>();
  const kills = new Map<string, (signal: NodeJS.Signals) => void>();
  let version: string | null = null;

  function start(kind: JobKind): { job: string; pid: number } {
    const id = `j${jobs.size + 1}`;
    const job: Job = { kind, pid: 0, status: "running", stdout: "", stderr: "", exitCode: null, signal: null };
    jobs.set(id, job);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = (code: number | null, signal: Job["signal"]) => {
      if (opts.bug !== "leaked-timeout") clearTimeout(timer);
      if (job.status === "running") job.status = signal !== null ? "killed" : code === 0 ? "succeeded" : "failed";
      job.exitCode = code;
      job.signal = signal;
    };
    if (kind === "build") {
      const proc = Bun.spawn(["make", "build"], { cwd: WORKDIR, stdout: "pipe", stderr: "pipe" });
      job.pid = proc.pid;
      kills.set(id, (signal) => proc.kill(signal));
      const out = pump(proc.stdout, (t) => (job.stdout += t));
      const err = pump(proc.stderr, (t) => (job.stderr += t));
      void Promise.all([proc.exited, out, err]).then(() => finished(proc.exitCode, proc.signalCode));
    } else {
      const child = spawn("bun", ["test"], { cwd: WORKDIR });
      job.pid = child.pid!;
      kills.set(id, (signal) => void child.kill(signal));
      child.stdout.setEncoding("utf8").on("data", (t: string) => (job.stdout += t));
      child.stderr.setEncoding("utf8").on("data", (t: string) => (job.stderr += t));
      child.on("close", (code, signal) => finished(code, signal));
    }
    timer = setTimeout(() => {
      job.status = "timed-out";
      kills.get(id)!("SIGTERM");
    }, TIMEOUT_MS);
    return { job: id, pid: job.pid };
  }

  return {
    run: start,
    cancel(id: string): { cancelled: boolean } {
      const job = jobs.get(id);
      if (job === undefined || job.status !== "running") return { cancelled: false };
      job.status = "cancelled";
      kills.get(id)!("SIGTERM");
      return { cancelled: true };
    },
    async version(): Promise<{ version: string }> {
      const { stdout } = await promisify(execFile)("git", ["rev-parse", "--short", "HEAD"]);
      version = stdout.trim();
      return { version };
    },
    snapshot(): RunnerSnap {
      return { jobs: Object.fromEntries([...jobs].map(([id, j]) => [id, { ...j }])), version };
    },
  };
}

export type Runner = ReturnType<typeof createRunner>;
