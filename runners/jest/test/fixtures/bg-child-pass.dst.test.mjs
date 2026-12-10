import { spawn } from "node:child_process";
import { expect, test } from "@jest/globals";

test("passing test spawns unref'd background child", () => {
  const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "__TEAR_JEST_BG_CHILD__"], {
    stdio: "ignore",
    env: { ...process.env },
  });
  c.unref();
  expect(1).toBe(1);
});
