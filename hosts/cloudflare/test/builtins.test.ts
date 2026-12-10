/**
 * `cloudflare()` declares the preloads that wrap Node's built-in modules on every runtime: started
 * with them, a Worker's static `import { randomUUID } from "node:crypto"` is seeded (or watched),
 * and its `node:net` and `node:child_process` imports never reach the OS.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { effect } from "@tear/host/effect";
import { builtins } from "@tear/host/builtins";
import { type SystemReply, type SystemRequest, decodeSystemReply, encodeSystemRequest, raw } from "@tear/host/system";
import { cloudflare } from "../src/index.ts";
import { type RuntimeKind, builtinsHost } from "./fixtures/builtins/options.ts";
import { T0, URLS } from "./helpers.ts";

const PKG = dirname(import.meta.dir);
const HOST = join(import.meta.dir, "fixtures", "builtins", "host.ts");

/** The host process for `kind`, started with exactly the preloads its host declares. */
async function hostProcess(kind: RuntimeKind, requests: SystemRequest[]): Promise<{ replies: SystemReply[]; stderr: string; code: number }> {
  const preload = builtinsHost(kind, { effect, builtins }, cloudflare).preload ?? [];
  const args = preload.flatMap((p) => ["--preload", Bun.resolveSync(p, PKG)]);
  const spawn = (raw as unknown as { spawn?: typeof Bun.spawn }).spawn ?? Bun.spawn;
  const proc = spawn(["bun", ...args, HOST, kind], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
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

/** Each path requested of the Worker in one trial with `seed`: its response text, or the failure's kind. */
async function trial(kind: RuntimeKind, seed: bigint, paths: string[]): Promise<string[]> {
  const dataDir = mkdtempSync(join(tmpdir(), "tear-cf-builtins-"));
  const requests: SystemRequest[] = [{ op: "open", seed, nowNs: T0, nodes: ["worker"], urls: URLS, dataDir, bug: null, restart: false }];
  for (const [i, path] of paths.entries()) {
    requests.push({
      op: "turn",
      node: "worker",
      nowNs: T0,
      deliver: { conn: `client/${i}`, from: "client", to: "worker", kind: "request", method: "GET", url: `${URLS.worker}${path}`, headers: {}, body: null, seq: BigInt(i + 1) },
      schedules: {},
    });
  }
  requests.push({ op: "close" });
  const { replies, stderr, code } = await hostProcess(kind, requests);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(replies[0]?.ok).toBe(true);
  return replies.slice(1, 1 + paths.length).map((r) => {
    if (!r.ok) return r.error.kind;
    const m = r.out.find((x) => x.to === "client");
    return m !== undefined && m.kind === "response" && "body" in m && m.body !== null && "text" in m.body ? m.body.text : "no response";
  });
}

describe("cloudflare(): the built-ins preload", () => {
  test("is declared on every runtime", () => {
    for (const kind of ["pure", "mixed", "builtins"] as const) {
      expect(builtinsHost(kind, { effect, builtins }, cloudflare).preload).toEqual(["@tear/host/preload", "@tear/host/preload-builtins"]);
    }
  });

  for (const kind of ["mixed", "builtins"] as const) {
    test(`${kind}: a static node:crypto randomUUID is seeded; node:net and node:child_process are refused`, async () => {
      const a = await trial(kind, 42n, ["/uuid", "/uuid", "/net", "/spawn"]);
      const again = await trial(kind, 42n, ["/uuid", "/uuid"]);
      const other = await trial(kind, 43n, ["/uuid"]);
      expect(a[0]).toMatch(/^escaped: [0-9a-f-]{36}$/);
      expect(a[1]).not.toBe(a[0]);
      expect(again).toEqual(a.slice(0, 2));
      expect(other[0]).not.toBe(a[0]);
      // The escape fails the request even though the Worker caught the error.
      expect(a.slice(2)).toEqual(["unhooked-traffic", "unhooked-traffic"]);
    });
  }

  test("pure effect(): a static node:crypto, node:net or node:child_process use fails as an escape", async () => {
    expect(await trial("pure", 42n, ["/uuid", "/net", "/spawn"])).toEqual(["unhooked-time", "unhooked-traffic", "unhooked-traffic"]);
  });
});
