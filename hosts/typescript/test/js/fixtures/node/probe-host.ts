/** A `js({ engine: "node" })` host whose app probes Node's own APIs, one per act. */
import { js } from "../../../../src/js/index.ts";
import type { Probes } from "./probe-app.ts";

await js<Probes, { probe: string }>({
  engine: "node",
  spawn: "shell",
  start: async (ctx) => (await import("./probe-app.ts")).create(ctx),
  act: (app, a) => app.run(a.probe),
  observe: (app) => app.log,
}).serve();
