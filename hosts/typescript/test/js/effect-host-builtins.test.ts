/**
 * A pure `effectHost` declares the preloads that wrap the built-in modules: started with them, an
 * app's static `node:crypto`, `node:net` and `node:child_process` imports are watched, and so are
 * Bun's `undici` and `node-fetch`, so using them fails the request as an escape instead of reaching
 * the OS.
 */
import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { rawNet } from "../../src/js/index.ts";
import { effect, effectHost } from "../../src/effect/index.ts";
import { type SystemReply, type SystemRequest, decodeSystemReply, encodeSystemRequest } from "../../src/system/index.ts";
import { T, URLS } from "./helpers.ts";

const PKG = dirname(dirname(import.meta.dir));

/** A host process started with exactly `preload`, answering `requests` one at a time. */
async function hostProcess(preload: readonly string[], file: string, requests: SystemRequest[]): Promise<{ replies: SystemReply[]; stderr: string; code: number }> {
  const args = preload.flatMap((p) => ["--preload", Bun.resolveSync(p, PKG)]);
  const proc = rawNet.spawn!(["bun", ...args, file], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }) as unknown as {
    stdin: { write(s: string): void; flush(): void; end(): void };
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exited: Promise<number>;
  };
  const stderr = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const replies: SystemReply[] = [];
  for (const [i, request] of requests.entries()) {
    proc.stdin.write(encodeSystemRequest(i + 1, request));
    proc.stdin.flush();
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.startsWith("{")) {
          replies.push(decodeSystemReply(line));
          break;
        }
        continue;
      }
      const { value, done } = await reader.read();
      if (done) return { replies, stderr: await stderr, code: await proc.exited };
      buf += dec.decode(value, { stream: true });
    }
  }
  proc.stdin.end();
  return { replies, stderr: await stderr, code: await proc.exited };
}

const outcome = (r: SystemReply | undefined) => (r === undefined ? "no reply" : r.ok ? (r as { result?: unknown }).result : `${r.error.kind}`);

describe("a pure effectHost started with its own preloads", () => {
  test("declares the built-ins preload, like a mixed one", () => {
    const host = (runtime: ReturnType<typeof effect>) => effectHost({ runtime, layer: (tear) => tear.runtime, observe: () => Effect.succeed(null) });
    expect(host(effect()).preload).toEqual(["@tear/host/preload", "@tear/host/preload-builtins"]);
    expect(host(effect({ patchBuiltins: true })).preload).toEqual(["@tear/host/preload", "@tear/host/preload-builtins"]);
  });

  test("static node:crypto, node:net and node:child_process imports, undici and node-fetch are watched: each use fails as an escape", async () => {
    const preload = effectHost({ layer: (tear) => tear.runtime, observe: () => Effect.succeed(null) }).preload ?? [];
    const act = (api: string): SystemRequest => ({ op: "act", node: "solo", nowNs: T, action: { api }, schedules: {} });
    const { replies, stderr, code } = await hostProcess(preload, join(import.meta.dir, "fixtures", "esm-builtins-node.ts"), [
      { op: "open", seed: 42n, nowNs: T, nodes: ["solo"], urls: URLS, dataDir: "/tmp/opencode/tear-esm-builtins", bug: null, restart: false },
      act("uuid"),
      act("net"),
      act("spawn"),
      act("undici"),
      act("node-fetch"),
      { op: "close" },
    ]);
    expect(replies[0]?.ok).toBe(true);
    expect({ uuid: outcome(replies[1]), net: outcome(replies[2]), spawn: outcome(replies[3]), undici: outcome(replies[4]), nodeFetch: outcome(replies[5]) }).toEqual({
      uuid: "unhooked-time",
      net: "unhooked-traffic",
      spawn: "unhooked-traffic",
      undici: "unhooked-traffic",
      nodeFetch: "unhooked-traffic",
    });
    expect(stderr).toBe("");
    expect(code).toBe(0);
  });
});
