/**
 * A js() host that appends its real OS pid (`raw.pid`, not the virtual `process.pid`) to
 * `$RECYCLE_PID_LOG` at every trial's start, and says so on stderr. Nothing of it reaches a reply,
 * so --twice compares the same frames whichever process served a trial.
 */
import { appendFileSync } from "node:fs";
import { js } from "@tear/host/js";
import { builtins } from "@tear/host/builtins";
import { raw } from "@tear/host/system";

export const recycleHost = (maxTrials?: number) =>
  js({
    runtime: builtins(),
    ...(maxTrials === undefined ? {} : { maxTrials }),
    start: () => {
      const log = process.env["RECYCLE_PID_LOG"];
      if (log) appendFileSync(log, `${raw.pid}\n`);
      console.error("recycle: a trial starts");
      return {};
    },
    act: () => ({ pong: true }),
    observe: () => ({ ok: true }),
  });
