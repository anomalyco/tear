import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { dst } from "../../src/index.ts";

test("planted infinite loop with live grandchild for whole-tree watchdog kill", () => {
  const readyFile = path.join(dst.dataDir, "grandchild-ready.txt");
  const child = spawn(
    process.execPath,
    [
      "-e",
      "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 10000);",
      readyFile,
    ],
    { stdio: "inherit" },
  );
  child.unref();

  // Busy-wait until the grandchild is alive and holding inherited stdout/stderr pipes.
  while (!fs.existsSync(readyFile)) {
    // spin
  }

  for (;;) {
    // intentionally hung
  }
});
