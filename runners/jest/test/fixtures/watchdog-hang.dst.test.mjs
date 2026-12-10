import { spawn } from "node:child_process";
import { test } from "@jest/globals";

test("infinite busy loop + spawned grandchild are killed by parent wall-clock watchdog", () => {
  spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1000)", "--", "__TEAR_WATCHDOG_GRANDCHILD__"],
    { stdio: "ignore" },
  );
  // eslint-disable-next-line no-constant-condition
  while (true) {}
});
