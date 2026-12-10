/**
 * A `js({ engine: "node" })` host on `isolate/main.ts`, which keeps a count in `isolate/state.ts`:
 * `fresh` loads the app by `main` (its modules afresh every trial), `keep` with `keepModules`.
 */
import { js } from "../../../../src/js/index.ts";

type Main = typeof import("./isolate/main.ts");
const keep = process.argv[2] === "keep";
const main = new URL("./isolate/main.ts", import.meta.url);

await js<Main, unknown>({
  engine: "node",
  ...(keep ? { keepModules: true, start: async () => (await import(main.href)) as Main } : { main }),
  act: (app, a) => ((a as { kind?: string } | null)?.kind === "plugins" ? app.plugins() : app.bump()),
  observe: (app) => app.seen(),
}).serve();
