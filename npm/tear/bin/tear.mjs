#!/usr/bin/env node
import { spawn } from "node:child_process";
import os from "node:os";
import { resolveTearBinaryPath } from "../index.mjs";

let binPath;
try {
  binPath = resolveTearBinaryPath();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const child = spawn(binPath, process.argv.slice(2), {
  stdio: "inherit",
});

const FORWARDED_SIGNALS =
  process.platform === "win32"
    ? ["SIGINT", "SIGTERM"]
    : ["SIGINT", "SIGTERM", "SIGHUP"];

const handlers = new Map();
for (const sig of FORWARDED_SIGNALS) {
  const onSignal = () => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(sig);
      }
    } catch {
      // Child already exited.
    }
  };
  handlers.set(sig, onSignal);
  process.on(sig, onSignal);
}

const cleanupHandlers = () => {
  for (const [sig, fn] of handlers) {
    process.removeListener(sig, fn);
  }
};

child.on("error", (err) => {
  cleanupHandlers();
  process.stderr.write(`tear: failed to spawn "${binPath}": ${err.message}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  cleanupHandlers();
  if (signal) {
    const sigNum = os.constants.signals[signal];
    const exitCode = typeof sigNum === "number" ? 128 + sigNum : 1;
    if (process.platform !== "win32") {
      try {
        process.kill(process.pid, signal);
      } catch {
        // Fall through to POSIX 128 + signo exit code.
      }
    }
    process.exit(exitCode);
  }
  process.exit(code ?? 1);
});
