/**
 * A Worker that statically imports `node:crypto`, `node:net` and `node:child_process`: under
 * tear, `randomUUID` is seeded (patching runtimes) or an escape (pure `effect()`), and a socket or
 * process is an escape on every runtime.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";

const ways: Record<string, () => unknown> = {
  "/uuid": () => randomUUID(),
  "/net": () => createConnection({ host: "127.0.0.1", port: 1 }).on("error", () => {}) && "connected",
  "/spawn": () => spawn("true").on("error", () => {}) && "spawned",
};

export default {
  async fetch(req: Request): Promise<Response> {
    try {
      return new Response(`escaped: ${String(ways[new URL(req.url).pathname]!())}`);
    } catch (err) {
      return new Response(`caught ${(err as Error).name}`);
    }
  },
};
