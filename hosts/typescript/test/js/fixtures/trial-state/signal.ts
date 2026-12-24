/** Node: restoring a trial's SIGTERM listener must leave Node's default signal handling intact. */
import { acquireProcessState, releaseProcessState } from "../../../../src/system/process-state.ts";

const holder = {};
acquireProcessState(holder);
process.on("SIGTERM", () => {});
releaseProcessState(holder);
process.kill(process.pid, "SIGTERM");
setTimeout(() => {
  console.log("survived");
  process.exit(0);
}, 100);
