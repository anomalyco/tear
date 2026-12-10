/** A host process whose app spawns through the `shell` fake service. */
import { js } from "../../../src/js/index.ts";
import { builtins } from "../../../src/builtins/index.ts";

type App = { run(way: string): unknown };

await js<App, { way: string }>({
  runtime: builtins(),
  spawn: process.argv[2] === "off" ? undefined : "shell",
  start: async () => (await import("./spawn-app.ts")).create(),
  act: (app, a) => app.run(a.way),
}).serve();
