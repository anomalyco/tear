/** The server node: the plain app in `app/server.ts` on Node.js, its `http.createServer().listen()` captured, on the default `builtins()` runtime. */
import { js } from "@anomaly/tear/host/js";
import type * as ServerApp from "../app/server.ts";

/** What the server took. */
export interface ServerSnap {
  orders: number;
}

export const serverHost = js<typeof ServerApp, never, ServerSnap>({
  engine: "node",
  // By path, never imported statically: it loads after the hooks, fresh for every trial.
  main: new URL("../app/server.ts", import.meta.url),
  observe: (app) => app.snapshot(),
});

export default serverHost;
