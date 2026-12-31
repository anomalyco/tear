/** An app that runs subprocesses with ESM imports and with `require`, loaded after the hooks. */
import { exec, execFile, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";

const required = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");

function swallow(f: () => unknown): string {
  try {
    f();
  } catch {
    // The app ignores it.
  }
  return "swallowed";
}

export function create() {
  const log: unknown[] = [];
  let sleeper: ReturnType<typeof spawn> | null = null;
  const ways: Record<string, () => unknown> = {
    "esm spawn": () => {
      const child = spawn("git", ["status"]);
      child.stdout.on("data", (d: Buffer) => log.push(["stdout", d.toString()]));
      child.on("close", (code) => log.push(["close", code]));
      return child.pid;
    },
    "esm exec": () => exec("echo hi", (err, stdout) => log.push(["exec", err, stdout])).pid,
    "esm execFile": () => execFile("ls", ["-l"], (err, stdout) => log.push(["execFile", err, stdout])).pid,
    "esm promisify(exec)": () => {
      const p = promisify(exec)("uname");
      p.then((r) => log.push(["promisified", r]));
      return p.child.pid;
    },
    "require exec": () => required.exec("whoami", (err, stdout) => log.push(["require exec", err, stdout])).pid,
    "Bun.spawn": () => {
      const p = Bun.spawn(["date"], { stdout: "pipe" });
      void new Response(p.stdout).text().then(async (out) => log.push(["Bun.spawn", out, await p.exited]));
      return p.pid;
    },
    "esm spawnSync": () => required.spawnSync("ls"),
    "no error listener": () => spawn("nope").pid,
    "throwing close listener": () =>
      spawn("true").on("close", () => {
        throw new Error("boom in close");
      }).pid,
    "throwing onExit": () =>
      Bun.spawn(["true"], {
        onExit: () => {
          throw new Error("boom in onExit");
        },
      }).pid,
    sleep: () => {
      const child = spawn("sleep", ["60"]);
      child.on("exit", (code, signal) => log.push(["exit", code, signal]));
      sleeper = child;
      return child.pid;
    },
    "kill group": () => process.kill(-sleeper!.pid!, "SIGTERM"),
    "probe sleeper": () => {
      try {
        return process.kill(sleeper!.pid!, 0);
      } catch (e) {
        const { code, errno, syscall } = e as NodeJS.ErrnoException;
        return { code, errno, syscall };
      }
    },
    // Swallowed: the request still fails.
    "kill -1": () => swallow(() => process.kill(-1, "SIGTERM")),
    "kill 0": () => swallow(() => process.kill(0, "SIGTERM")),
    "kill 999999": () => swallow(() => process.kill(999999, "SIGKILL")),
    "kill self": () => swallow(() => process.kill(process.pid, "SIGTERM")),
    "kill self group": () => swallow(() => process.kill(-process.pid, "SIGTERM")),
    log: () => log.splice(0),
  };
  return { run: (way: string) => ways[way]!() };
}
