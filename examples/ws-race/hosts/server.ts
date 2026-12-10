/** The server node: the plain app in `app/server.ts`, its `Bun.serve` (and WebSocket handlers) captured, on the default `builtins()` runtime. */
import { js } from "@anomaly/tear/host/js";
import type * as ServerApp from "../app/server.ts";

/** What the room holds, as the test reads it at quiet. */
export interface ServerSnap {
  members: string[];
  transcript: string[];
}

export const serverHost = js<typeof ServerApp, never, ServerSnap>({
  // By path, never imported statically: it loads after the hooks, fresh for every trial.
  main: new URL("../app/server.ts", import.meta.url),
  observe: (app) => app.snapshot(),
});

export default serverHost;
