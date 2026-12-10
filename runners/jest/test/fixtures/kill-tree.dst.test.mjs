import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "@jest/globals";
import { dst } from "@tear/jest-runner";

test("spawns 2-level child tree and waits to be externally SIGKILLed", async () => {
  const ready = path.join(dst.dataDir, "ready.txt");
  const script =
    "const {spawn}=require('node:child_process');" +
    "spawn('/bin/sh',['-c','echo ready > ' + process.argv[1] + '; sleep 60'],{stdio:'ignore'}).unref();" +
    "setInterval(()=>{},1000);";
  spawn(process.execPath, ["-e", script, ready], {
    stdio: "ignore",
    env: { ...process.env },
  }).unref();
  while (!fs.existsSync(ready)) {
    // busy wait for grandchild to signal ready
  }
  process.stdout.write("__TEAR_JEST_KILL_TREE_READY__\n");
  await new Promise(() => {});
});
