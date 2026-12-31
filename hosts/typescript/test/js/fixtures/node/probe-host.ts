/** A `js({ engine: "node" })` host whose app probes Node's own APIs, one per act. */
import { runInNewContext } from "node:vm";
import { js } from "../../../../src/js/index.ts";
import type { Probes } from "./probe-app.ts";

// Of another realm. Made here because tear refuses `node:vm` inside a trial.
const foreign: ArrayBuffer = runInNewContext("Uint8Array.of(52).buffer");

await js<Probes, { probe: string }>({
  engine: "node",
  spawn: "shell",
  start: async (ctx) => (await import("./probe-app.ts")).create(ctx, foreign),
  act: (app, a) => app.run(a.probe),
  observe: (app) => app.log,
}).serve();
