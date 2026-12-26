/**
 * A pure `effectHost` whose app statically imports `node:crypto`, `node:net` and
 * `node:child_process`, and requires `undici` and `node-fetch`: started with the host's own preloads,
 * every way out is watched.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { Effect } from "effect";
import { effectHost } from "../../../src/effect/index.ts";

const require = createRequire(import.meta.url);

const ways: Record<string, () => unknown> = {
  uuid: () => randomUUID(),
  net: () => createConnection({ host: "127.0.0.1", port: 1 }).on("error", () => {}) && "connected",
  spawn: () => spawn("true").on("error", () => {}) && "spawned",
  undici: () => require("undici").fetch("http://127.0.0.1:1/").catch(() => {}) && "fetched",
  "node-fetch": () => require("node-fetch")("http://127.0.0.1:1/").catch(() => {}) && "fetched",
};

await effectHost({
  layer: (tear) => tear.runtime,
  act: (a: { api: string }) =>
    Effect.sync(() => {
      try {
        return `escaped: ${String(ways[a.api]!())}`;
      } catch (err) {
        return `caught ${(err as Error).name}`;
      }
    }),
  observe: () => Effect.succeed(null),
}).serve();
