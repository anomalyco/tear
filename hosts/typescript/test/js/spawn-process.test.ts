/**
 * `js({ spawn })` in a host process started with the preloads: the app imports
 * `node:child_process` statically (ESM) and with `require`, and both get the intercepted
 * `spawn`, `exec` and `execFile`; `Bun.spawn` too. Synchronous spawns still fail.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Message, SystemReply } from "../../src/system/index.ts";
import { T, URLS, json, spawnHost } from "./helpers.ts";

const SHELL_URLS = { ...URLS, shell: "http://shell.tear.test" };
const FIXTURE = join(import.meta.dir, "fixtures", "spawn-host.ts");

function bodyOf(m: Message): unknown {
  return JSON.parse((m as { body: { text: string } }).body.text);
}

describe("js({ spawn }) in a host process", () => {
  test("ESM and require imports of node:child_process, and Bun.spawn, go through the switch", async () => {
    const h = spawnHost(FIXTURE);
    let seq = 0n;
    const act = (way: string) => h.send({ op: "act", node: "solo", nowNs: T, action: { way }, schedules: {} });
    const answer = (conn: string, v: unknown) =>
      h.send({
        op: "turn",
        node: "solo",
        nowNs: T,
        deliver: { conn, from: "shell", to: "solo", kind: "response", status: 200, headers: { "content-type": "application/json" }, body: { text: JSON.stringify(v) }, seq: ++seq },
        schedules: {},
      });
    const okOut = (r: SystemReply) => {
      if (!r.ok) throw new Error(`${r.error.kind}: ${r.error.message}`);
      return r as Extract<SystemReply, { ok: true }> & { result?: unknown };
    };
    okOut(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: SHELL_URLS, dataDir: "/tmp/opencode/tear-bun-trial", bug: null, restart: false }));
    const ways = ["esm spawn", "esm exec", "esm execFile", "esm promisify(exec)", "require exec", "Bun.spawn"];
    const bodies: unknown[] = [];
    const pids: unknown[] = [];
    for (const [i, way] of ways.entries()) {
      const r = okOut(await act(way));
      pids.push(r.result);
      expect(r.out.map((m) => `${m.kind} ${m.to} ${(m as { url?: string }).url}`)).toEqual(["request shell http://shell.tear.test/spawn"]);
      bodies.push(bodyOf(r.out[0]!));
      okOut(await answer(`solo/${i}`, { stdout: `out ${i}\n` }));
    }
    expect(pids).toEqual([60000, 60001, 60002, 60003, 60004, 60005]);
    expect(bodies).toEqual([
      { cmd: ["git", "status"] },
      { cmd: ["echo hi"], shell: true },
      { cmd: ["ls", "-l"] },
      { cmd: ["uname"], shell: true },
      { cmd: ["whoami"], shell: true },
      { cmd: ["date"] },
    ]);
    expect(json(okOut(await act("log")).result)).toEqual([
      ["stdout", "out 0\n"],
      ["close", 0],
      ["exec", null, "out 1\n"],
      ["execFile", null, "out 2\n"],
      ["promisified", { stdout: "out 3\n", stderr: "" }],
      ["require exec", null, "out 4\n"],
      ["Bun.spawn", "out 5\n", 0],
    ]);
    const sync = await act("esm spawnSync");
    expect(sync.ok ? "ok" : `${sync.error.kind}: ${sync.error.message.split(" escapes")[0]}`).toBe("unhooked-traffic: solo: node:child_process spawnSync to ls");
    await h.send({ op: "close" });
    expect(await h.exit()).toBe(0);
  });

  test("a failing app callback fails the turn that ran it, and the host process lives on", async () => {
    const h = spawnHost(FIXTURE);
    let seq = 0n;
    const act = (way: string) => h.send({ op: "act", node: "solo", nowNs: T, action: { way }, schedules: {} });
    const answer = (conn: string, v: unknown) =>
      h.send({
        op: "turn",
        node: "solo",
        nowNs: T,
        deliver: { conn, from: "shell", to: "solo", kind: "response", status: 200, headers: { "content-type": "application/json" }, body: { text: JSON.stringify(v) }, seq: ++seq },
        schedules: {},
      });
    const outcome = (r: SystemReply) => (r.ok ? "ok" : `${r.error.kind}: ${r.error.message}`);
    expect(outcome(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: SHELL_URLS, dataDir: "/tmp/opencode/tear-bun-trial", bug: null, restart: false }))).toBe("ok");
    const results: string[] = [];
    for (const [i, [way, reply]] of ([
      ["no error listener", { error: "ENOENT" }],
      ["throwing close listener", {}],
      ["throwing onExit", {}],
    ] as const).entries()) {
      expect(outcome(await act(way))).toBe("ok");
      results.push(outcome(await answer(`solo/${i}`, reply)));
    }
    expect(outcome(await act("log"))).toBe("ok");
    await h.send({ op: "close" });
    expect(await h.exit()).toBe(0);
    expect(results.map((r) => r.split(":")[0])).toEqual(["defect", "defect", "defect"]);
    expect(results[0]).toContain("ENOENT");
    expect(results[1]).toContain("boom in close");
    expect(results[2]).toContain("boom in onExit");
  });

  test("without spawn, the same app's subprocesses fail as unhooked-traffic", async () => {
    const h = spawnHost(FIXTURE, ["off"]);
    const opened = await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: SHELL_URLS, dataDir: "/tmp/opencode/tear-bun-trial", bug: null, restart: false });
    expect(opened.ok).toBe(true);
    const results: string[] = [];
    for (const way of ["esm spawn", "esm exec", "require exec", "Bun.spawn"]) {
      const r = await h.send({ op: "act", node: "solo", nowNs: T, action: { way }, schedules: {} });
      results.push(r.ok ? "escaped" : `${r.error.kind}: ${r.error.message.split(" escapes")[0]}`);
    }
    await h.send({ op: "close" });
    expect(await h.exit()).toBe(0);
    expect(results).toEqual([
      "unhooked-traffic: solo: node:child_process spawn to git status",
      "unhooked-traffic: solo: node:child_process exec to echo hi",
      "unhooked-traffic: solo: node:child_process exec to whoami",
      "unhooked-traffic: solo: Bun.spawn to date",
    ]);
  });
});
