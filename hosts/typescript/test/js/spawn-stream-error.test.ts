/**
 * S4-07: a `node:child_process` child whose streamed answer fails after `spawn` still emits `exit`
 * before `close`, and one spawned with an aborted signal sends nothing and takes no connection.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { URLS, drive, json, msg, ok } from "./helpers.ts";

const require = createRequire(import.meta.url);
const cp = () => require("node:child_process") as typeof import("node:child_process");

type A = { kind: string; aborted?: boolean };

function host() {
  const log: unknown[] = [];
  return drive(
    js<null, A>({
      runtime: builtins(),
      spawn: "shell",
      start: () => null,
      act: (_app, a) => {
        if (a.kind === "log") return log.splice(0);
        const ac = new AbortController();
        if (a.aborted === true) ac.abort();
        const child = cp().spawn("make", [], { signal: ac.signal });
        child.on("spawn", () => log.push(["spawn"]));
        child.on("error", (e: NodeJS.ErrnoException) => log.push(["error", e.code]));
        child.on("exit", (code, signal) => log.push(["exit", code, signal]));
        child.on("close", (code, signal) => log.push(["close", code, signal]));
        return child.pid;
      },
    }),
    "client",
  );
}

let current: ReturnType<typeof host> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});

async function opened() {
  const h = (current = host());
  ok(await h.open({ urls: { ...URLS, shell: "http://shell.tear.test" } }));
  return h;
}

const ndjson = (conn: string) => msg.streamHead(conn, "shell", "client", { "content-type": "application/x-ndjson" });

describe("S4-07: spawn is always paired with exit", () => {
  for (const [what, chunk, code] of [
    ["an { error } line", `${JSON.stringify({ error: "EIO" })}\n`, "EIO"],
    ["a line that isn't JSON", "not json\n", "EPROTO"],
  ] as const) {
    test(`${what} after the stream's head: spawn, error, exit, close`, async () => {
      const h = await opened();
      ok(await h.act({ kind: "spawn" }));
      ok(await h.deliver(ndjson("client/0")));
      ok(await h.deliver(msg.chunk("client/0", "shell", "client", chunk)));
      expect(ok(await h.act({ kind: "log" })).result).toEqual([["spawn"], ["error", code], ["exit", null, null], ["close", null, null]]);
    });
  }

  test("an aborted signal sends nothing and leaves the first connection to the next spawn", async () => {
    const h = await opened();
    const aborted = ok(await h.act({ kind: "spawn", aborted: true }));
    expect(json(aborted.out)).toEqual([]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["spawn"], ["error", "ABORT_ERR"], ["exit", null, "SIGTERM"], ["close", null, "SIGTERM"]]);
    const next = ok(await h.act({ kind: "spawn" }));
    expect(json(next.out).map((m: { conn: string; kind: string }) => `${m.kind} ${m.conn}`)).toEqual(["request client/0"]);
  });
});
