import { appendFileSync } from "node:fs";

/** Notes that this file's property ran, so a test can check which files ran and in what order. */
export function recordRun(file: string): void {
  if (process.env.REPLAY_RUN_LOG) appendFileSync(process.env.REPLAY_RUN_LOG, file + "\n");
}
