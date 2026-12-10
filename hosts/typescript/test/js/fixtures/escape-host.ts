/** A host process whose actions try every way out, statically importing the built-ins. */
import { spawn } from "node:child_process";
import { request } from "node:http";
import { Socket, connect, createConnection } from "node:net";
import { Worker as ThreadWorker } from "node:worker_threads";
import { connect as tlsConnect } from "node:tls";
import { js } from "../../../src/js/index.ts";
import { builtins } from "../../../src/builtins/index.ts";

const ways: Record<string, () => unknown> = {
  "node:net connect": () => connect(6379, "redis.internal"),
  "node:net createConnection": () => createConnection({ host: "db.internal", port: 5432 }),
  "node:tls connect": () => tlsConnect(443, "api.example.com"),
  "node:http request": () => request("http://example.com/x"),
  "node:child_process spawn": () => spawn("git", ["status"]),
  "Bun.connect": () => Bun.connect({ hostname: "localhost", port: 5432, socket: { data() {} } }),
  "Bun.spawn": () => Bun.spawn(["git", "status"]),
  "node:net Socket.connect": () => new Socket().connect(11211, "cache.internal"),
  "node:worker_threads Worker": () => new ThreadWorker("./worker.js"),
  WebSocket: () => new WebSocket("ws://elsewhere.test/ws"),
  peer: () => void fetch("http://server.tear.test/ping").catch(() => {}),
};

await js<null, { api: string }>({
  runtime: builtins(),
  start: () => null,
  act: (_app, a) => {
    try {
      ways[a.api]!();
      return "escaped";
    } catch (err) {
      return `caught ${(err as Error).name}`;
    }
  },
}).serve();
