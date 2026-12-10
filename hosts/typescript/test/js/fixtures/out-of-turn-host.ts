/**
 * A host process whose app arms a callback on a pipe tear doesn't track (opened before the trial):
 * the test writes to the pipe between turns, and the callback tries a way out, swallowing the error.
 */
import { lookup } from "node:dns";
import { closeSync, openSync, read, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { js } from "../../../src/js/index.ts";
import { builtins } from "../../../src/builtins/index.ts";

const fd = openSync(process.argv[2]!, "r+");
process.on("exit", () => closeSync(fd));

const ways: Record<string, () => unknown> = {
  fetch: () => fetch("http://llm.tear.test/v1/chat").catch(() => {}),
  // Never handled: an unhandled rejection on the node, as well as the refused call.
  "fetch unhandled": () => void fetch("http://llm.tear.test/late"),
  "node:net connect": () => connect(6379, "redis.internal").on("error", () => {}),
  "node:tls connect": () => tlsConnect(443, "api.example.com").on("error", () => {}),
  "node:dns lookup": () => lookup("llm.tear.test", () => {}),
};

const fired: string[] = [];

await js<null, { arm?: string }>({
  runtime: builtins(),
  start: () => null,
  act: (_app, a) => {
    if (a.arm === undefined) return fired;
    read(fd, Buffer.alloc(1), 0, 1, null, () => {
      fired.push(a.arm!);
      try {
        ways[a.arm!]!();
      } catch {
        // Swallowed: the trial must fail anyway.
      }
    });
    return "armed";
  },
  // With a marker path, stop records that it ran.
  stop: () => {
    if (process.argv[3] !== undefined) writeFileSync(process.argv[3], "stopped");
  },
}).serve();
