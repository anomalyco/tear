/** Prints the error of `process.kill` on a subprocess of a dst test that has exited. */
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TEAR_DEFAULT_EPOCH_NS, initDstWorker } from "../../../src/dst/index.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tear-dst-kill-"));
const ctrl = initDstWorker({ suiteSeed: 42n, epochNs: TEAR_DEFAULT_EPOCH_NS, dataDir });
ctrl._beginTest({ file: "dst-exited-kill.ts", fullName: "exited child" });
const { pid } = childProcess.spawnSync(process.execPath, ["-e", "0"]);
let seen: unknown = null;
try {
  process.kill(pid, 0);
} catch (e) {
  const { code, errno, syscall } = e as NodeJS.ErrnoException;
  seen = { code, errno, syscall };
}
await ctrl._endTest();
ctrl.dispose();
fs.rmSync(dataDir, { recursive: true, force: true });
console.log(JSON.stringify(seen));
