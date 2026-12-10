/** The server node: the plain app in `app/server.ts`, its `Bun.serve` captured, on the default `builtins()` runtime. */
import { js } from "@anomaly/tear/host/js";
import type * as ServerApp from "../app/server.ts";

/** What the server node shows when observed: every session it knows, as plain data. */
export type ServerSnapshot = ReturnType<typeof ServerApp.snapshot>;

export const serverHost = js<typeof ServerApp>({
  // By path, never imported statically: it loads after the hooks, fresh for every trial.
  main: new URL("../app/server.ts", import.meta.url),
  env: ({ urls }) => ({ LLM_URL: urls["llm"]! }),
  observe: (app) => app.snapshot(),
});

export default serverHost;
