/**
 * The runner node: the plain app in `app/runner.ts` on the default `builtins()` runtime, its
 * subprocesses sent to the `shell` stand-in service through tear's switch (`spawn: "shell"`).
 */
import { js } from "@anomaly/tear/host/js";
import type { Runner, RunnerSnap } from "../app/runner.ts";
import type { RunnerAction } from "../runner.system.ts";

export const runnerHost = js<Runner, RunnerAction, RunnerSnap>({
  spawn: "shell",
  // Imported when a trial opens, never statically: it loads after the hooks.
  start: async (ctx) => (await import("../app/runner.ts")).createRunner({ bug: ctx.bug }),
  act: (app, a) => (a.kind === "run" ? app.run(a.job) : a.kind === "cancel" ? app.cancel(a.job) : app.version()),
  observe: (app) => app.snapshot(),
});

export default runnerHost;
