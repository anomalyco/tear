import { test } from "@tear/mbt";
import { js } from "../../src/js/index.ts";
import type { PingClient } from "./ws-ping-client.ts";
import type * as ServerApp from "./ws-ping-server.ts";

interface ServerSnap {
  connected: boolean;
  pings: number;
  pongs: number;
}

const server = js<typeof ServerApp, "ping" | "close", ServerSnap>({
  main: new URL("./ws-ping-server.ts", import.meta.url),
  act: (app, action) => {
    if (action === "ping") app.ping();
    else app.close();
    return null;
  },
  observe: (app) => app.snapshot(),
});

const client = js<PingClient, "connect" | "close", ReturnType<PingClient["snapshot"]>>({
  start: async (ctx) => (await import("./ws-ping-client.ts")).createClient(ctx.urls["server"]!),
  act: (app, action) => {
    if (action === "connect") app.connect();
    else app.close();
    return null;
  },
  observe: (app) => app.snapshot(),
});

export default test({
  id: "ws-ping-probe",
  hosts: { client, server },
  links: { client: ["server"] },
  maxSteps: 8,
  choices: () => [],
});
