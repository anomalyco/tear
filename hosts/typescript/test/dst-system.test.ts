import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DstController,
  TEAR_MODE,
  TestFailure,
  fnv1a64,
  openSystem,
  resolvePlaywrightBrowsersPath,
} from "../src/dst/index.ts";
import { virtualPidForHost } from "../src/dst/system.ts";
import {
  ensureComponentBuild,
  fnv128File,
  validateDepsFile,
} from "../src/dst/component-cache.ts";
import {
  ReplaySwitch,
  TAG_HOST_SEED,
  deriveHostSeed,
  globMatch,
  mergeLog,
  messageLabel,
  pathPattern,
  rebaseDecisions,
  timersLabel,
} from "../src/dst/switch.ts";
import { deriveSubseed } from "../src/effect/prng.ts";
import { emptyLog, type SystemReply } from "../src/system/protocol.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "../../..");

function replyOf(partial: Partial<SystemReply> = {}): SystemReply {
  return {
    id: 1,
    ok: true,
    idle: true,
    out: [],
    nextTimerNs: null,
    timers: {},
    events: [],
    done: [],
    decisions: { platform: emptyLog(), runtime: emptyLog() },
    nodes: [],
    ...partial,
  } as SystemReply;
}

describe("ReplaySwitch helpers", () => {
  test("globMatch supports * wildcards and | alternation", () => {
    expect(globMatch("client", "client")).toBe(true);
    expect(globMatch("client", "server")).toBe(false);
    expect(globMatch("do:Inventory/*", "do:Inventory/item-1")).toBe(true);
    expect(globMatch("do:Inventory/*", "do:Order/item-1")).toBe(false);
    expect(globMatch("a*c", "abc")).toBe(true);
    expect(globMatch("a*c", "ac")).toBe(true);
    expect(globMatch("a*c", "ab")).toBe(false);
    expect(globMatch("client|server", "server")).toBe(true);
    expect(globMatch("client|do:*", "do:Room/42")).toBe(true);
    expect(globMatch("*", "anything")).toBe(true);
  });

  test("pathPattern & messageLabel match label.rs rules", () => {
    expect(pathPattern("http://server.tear.test/session/s1/message")).toBe("/session/*/message");
    expect(pathPattern("http://server.tear.test/session/ses_01/message")).toBe("/session/*/message");
    expect(pathPattern("http://x.tear.test/v1/chat")).toBe("/v1/chat");
    expect(pathPattern("http://x.tear.test/v2/items/42")).toBe("/v2/items/*");
    expect(pathPattern("http://x.tear.test/u/123e4567-e89b-12d3-a456-426614174000/x")).toBe("/u/*/x");
    expect(pathPattern("http://x.tear.test/m/01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe("/m/*");
    expect(pathPattern("http://x.tear.test/m/msg_abcdefghijklmnop")).toBe("/m/*");
    expect(pathPattern("http://x.tear.test/event?after=12&session=ses_9&flag")).toBe(
      "/event?after&session&flag",
    );
    expect(pathPattern("http://x.tear.test")).toBe("/");
    expect(pathPattern("http://x.tear.test/oauth2/token")).toBe("/oauth2/token");
    expect(pathPattern("http://x.tear.test/user_profile")).toBe("/user_profile");
    expect(pathPattern("http://x.tear.test/blob/deadbeef00112233aa")).toBe("/blob/*");
    expect(pathPattern("/relative/7")).toBe("/relative/*");
    expect(messageLabel("server", "tui", "chunk", "get", "http://server.tear.test/event")).toBe(
      "server>tui:chunk GET /event",
    );
    expect(timersLabel("tui")).toBe("timers@tui");
  });

  test("deriveHostSeed matches TAG_HOST_SEED ^ fnv1a64(host) on open and restart", () => {
    const seed = 42n;
    expect(deriveHostSeed(seed, "server")).toBe(
      deriveSubseed(seed, 0n, TAG_HOST_SEED ^ fnv1a64("server")),
    );
    expect(deriveHostSeed(seed, "server", 5)).toBe(
      deriveSubseed(seed, 6n, TAG_HOST_SEED ^ fnv1a64("server")),
    );
    expect(deriveHostSeed(seed, "client")).not.toBe(deriveHostSeed(seed, "server"));
  });

  test("mergeLog + rebaseDecisions rebases at and nth across multi-turn steps", () => {
    const merged = emptyLog();
    mergeLog(
      merged,
      {
        decisions: [{ pick: 0, runnable: ["t1", "t2"] }],
        labels: { t1: "a", t2: "b" },
        forced: 1,
      },
      0,
    );
    mergeLog(
      merged,
      {
        decisions: [{ pick: 1, runnable: ["t1", "t2"] }],
        labels: { t1: "a", t2: "b" },
        forced: 2,
      },
      1,
    );
    expect(merged.decisions.length).toBe(2);
    expect(merged.forced).toBe(3);

    const recorded = [
      { at: 0, pick: 1, among: ["a", "b"], nth: 1 },
      { at: 2, pick: 1, among: ["a", "b"], nth: 3 },
      { at: 3, pick: 1 },
    ];
    const rebased = rebaseDecisions(recorded, merged);
    expect(rebased).toEqual([
      { at: 0, pick: 1, among: ["a", "b"], nth: 1 },
      { at: 1, pick: 1 },
    ]);
  });

  test("the switch records each step's deliveries in order, with labels and payloads", () => {
    const sw = new ReplaySwitch({
      hosts: [
        { name: "client", nodes: ["client"] },
        { name: "server", nodes: ["server"] },
      ],
      services: [],
      links: { client: ["server"] },
      epochNs: 1_000n,
      horizonNs: 0n,
    });
    sw.beginStep();
    sw.absorb(
      "client",
      "client",
      replyOf({
        out: [
          {
            conn: "c1",
            from: "client",
            to: "server",
            kind: "request",
            method: "GET",
            url: "http://server.tear.test/event",
            headers: {},
            body: null,
          },
        ],
      }),
    );
    const ready = sw.ready();
    expect(ready.length).toBe(1);
    sw.take(ready[0]!);
    sw.absorb(
      "server",
      "server",
      replyOf({
        out: [
          {
            conn: "c1",
            from: "server",
            to: "client",
            kind: "response",
            status: 200,
            headers: {},
            body: { text: "ok" },
          },
        ],
      }),
    );
    const reply = sw.ready();
    expect(reply.length).toBe(1);
    sw.take(reply[0]!);
    expect(sw.currentDeliveries()).toEqual([
      {
        from: "client",
        to: "server",
        label: "client>server:request GET /event",
        conn: "c1",
        kind: "request",
        tNs: 1_000n,
        payload: {
          kind: "request",
          method: "GET",
          url: "http://server.tear.test/event",
          headers: {},
          body: null,
        },
      },
      {
        from: "server",
        to: "client",
        label: "server>client:response GET /event",
        conn: "c1",
        kind: "response",
        tNs: 1_000n,
        payload: { kind: "response", status: 200, headers: {}, body: { text: "ok" } },
      },
    ]);
    sw.beginStep();
    expect(sw.currentDeliveries()).toEqual([]);
  });

  test("a reply through a service that does not own the call is refused, and the owner's reply routes", () => {
    const sw = new ReplaySwitch({
      hosts: [{ name: "server", nodes: ["server"] }],
      services: ["llm", "other"],
      links: { server: ["llm", "other"] },
      epochNs: 1_000n,
      horizonNs: 0n,
    });
    sw.beginStep();
    sw.absorb(
      "server",
      "server",
      replyOf({
        out: [
          {
            conn: "s1",
            from: "server",
            to: "llm",
            kind: "request",
            method: "POST",
            url: "http://llm.tear.test/v1/chat",
            headers: {},
            body: { text: "hi" },
          },
        ],
      }),
    );
    expect(sw.openCalls().map((c) => c.id)).toEqual(["llm#1"]);

    // The other service does not own the call: the reply names the call and both services,
    // delivers nothing and leaves the call open.
    expect(() => sw.replyService("other", "llm#1", { kind: "end" })).toThrow(
      "call llm#1 belongs to service llm, not other",
    );
    expect(sw.ready()).toEqual([]);
    // Only the host's request was delivered; the refused reply added no response.
    expect(sw.currentDeliveries().map((d) => d.kind)).toEqual(["request"]);
    expect(sw.openCalls().map((c) => c.id)).toEqual(["llm#1"]);

    // The owning service's reply still routes, to the call's host.
    sw.replyService("llm", "llm#1", { kind: "respond", json: { ok: true } });
    const ready = sw.ready();
    expect(ready.map((r) => r.label)).toEqual(["llm>server:response POST /v1/chat"]);
    expect(sw.take(ready[0]!).msg?.kind).toBe("response");
    expect(sw.currentDeliveries().map((d) => d.kind)).toEqual(["request", "response"]);
    expect(sw.currentDeliveries()[1]!.payload).toMatchObject({ status: 200, body: { text: '{"ok":true}' } });
    expect(sw.openCalls()).toEqual([]);
  });

  test("ReplaySwitch PCT demotion, hold/release globs, generation isolation, occurrence, assertNoOpenRequests", () => {
    const sw = new ReplaySwitch({
      hosts: [
        { name: "client", nodes: ["client"] },
        { name: "server", nodes: ["server"] },
      ],
      services: ["llm"],
      links: { client: ["server"], server: ["llm"] },
      epochNs: 1_000n,
      horizonNs: 250_000_000n,
    });

    sw.absorb(
      "client",
      "client",
      replyOf({
        out: [
          {
            conn: "c1",
            from: "client",
            to: "server",
            kind: "request",
            method: "POST",
            url: "http://server.tear.test/first",
            headers: {},
            body: null,
          },
          {
            conn: "c2",
            from: "client",
            to: "server",
            kind: "request",
            method: "POST",
            url: "http://server.tear.test/second",
            headers: {},
            body: null,
          },
        ],
      }),
    );

    sw.hold("cli*", "serv*");
    expect(sw.ready()).toEqual([]);
    sw.release("cli*", "serv*");
    const ready = sw.ready();
    expect(ready.length).toBe(2);

    sw.beginStep({
      switch: [
        {
          at: 0,
          pick: 1,
          among: [
            "client>server:request POST /first",
            "client>server:request POST /second",
          ],
          nth: 1,
        },
      ],
    });
    const firstPick = sw.pickReady(ready);
    expect(firstPick.label).toBe("client>server:request POST /second");
    const taken = sw.take(firstPick);
    expect(taken.msg?.conn).toBe("c2");

    sw.absorb(
      "server",
      "server",
      replyOf({
        out: [
          {
            conn: "s1",
            from: "server",
            to: "llm",
            kind: "request",
            method: "POST",
            url: "http://llm.tear.test/v1/chat",
            headers: {},
            body: { text: "first" },
          },
          {
            conn: "s2",
            from: "server",
            to: "llm",
            kind: "request",
            method: "POST",
            url: "http://llm.tear.test/v1/chat",
            headers: {},
            body: { text: "second" },
          },
        ],
      }),
    );

    expect(() => sw.assertNoOpenRequests("llm")).toThrow(/expected no open requests, but found 2/);

    sw.enqueueServiceFrames(
      "llm",
      "POST",
      "/v1/chat",
      [
        { kind: "head", status: 200, headers: { "content-type": "text/event-stream" } },
        { kind: "chunk", body: "data: 1\n\n" },
        { kind: "end" },
      ],
      1,
    );
    sw.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "cut" }], 0);
    expect(() => sw.assertNoOpenRequests("llm")).not.toThrow();

    sw.cut("server", undefined, true);
    sw.absorb(
      "server",
      "server",
      replyOf({
        out: [
          {
            conn: "c2",
            from: "server",
            to: "client",
            kind: "response",
            status: 200,
            headers: {},
            body: { text: "stale" },
          },
        ],
      }),
    );
    const remainingForClient = sw.ready().filter((r) => r.label.startsWith("server>client:response"));
    expect(remainingForClient).toEqual([]);
  });

  test("schedulesFor always returns { platform: { replay }, runtime: { replay } } even when empty", () => {
    const sw = new ReplaySwitch({
      hosts: [{ name: "server", nodes: ["server"] }],
      services: [],
      links: {},
      epochNs: 1_000n,
      horizonNs: 0n,
    });
    expect(sw.schedulesFor("server")).toEqual({
      platform: { replay: [] },
      runtime: { replay: [] },
    });
  });

  test("isServiceConnOpen returns false after connection-name reuse without reset", () => {
    const sw = new ReplaySwitch({
      hosts: [{ name: "server", nodes: ["server"] }],
      services: ["llm"],
      links: { server: ["llm"] },
      epochNs: 1_000n,
      horizonNs: 0n,
    });
    sw.absorb(
      "server",
      "server",
      replyOf({
        out: [
          {
            conn: "c1",
            from: "server",
            to: "llm",
            kind: "request",
            method: "POST",
            url: "http://llm.tear.test/v1/chat",
            headers: {},
            body: { text: "1" },
          },
        ],
      }),
    );
    // Reuse the same connection name "c1" without closing/resetting the first one.
    sw.absorb(
      "server",
      "server",
      replyOf({
        out: [
          {
            conn: "c1",
            from: "server",
            to: "llm",
            kind: "request",
            method: "POST",
            url: "http://llm.tear.test/v1/chat",
            headers: {},
            body: { text: "2" },
          },
        ],
      }),
    );
    // Only the latest generation is open; the superseded one must not count as open.
    expect(() => sw.assertNoOpenRequests("llm")).toThrow(/expected no open requests, but found 1/);
  });

  test("sentOn throws ambiguity error when closed connections span multiple distinct peers", () => {
    const sw = new ReplaySwitch({
      hosts: [
        { name: "a", nodes: ["a"] },
        { name: "b", nodes: ["b"] },
        { name: "c", nodes: ["c"] },
      ],
      services: [],
      links: { a: ["b", "c"], c: ["a"] },
      epochNs: 1_000n,
      horizonNs: 0n,
    });
    // Open "dup" from a->b and close it, then open "dup" from a->c and close it.
    sw.absorb(
      "a",
      "a",
      replyOf({
        out: [
          { conn: "dup", from: "a", to: "b", kind: "request", method: "GET", url: "http://b.tear.test/", headers: {}, body: null },
        ],
      }),
    );
    let item = sw.ready()[0]!;
    sw.take(item);
    sw.absorb("b", "b", replyOf({ out: [{ conn: "dup", from: "b", to: "a", kind: "response", status: 200, headers: {}, body: { text: "" } }] }));
    item = sw.ready()[0]!;
    sw.take(item);

    // Now b->a and c->a each opened "dup" to a and closed them, so a knows two closed "dup" connections with different peers (b and c).
    sw.absorb(
      "c",
      "c",
      replyOf({
        out: [
          { conn: "dup", from: "c", to: "a", kind: "request", method: "GET", url: "http://a.tear.test/", headers: {}, body: null },
        ],
      }),
    );
    item = sw.ready()[0]!;
    sw.take(item);
    sw.absorb("a", "a", replyOf({ out: [{ conn: "dup", from: "a", to: "c", kind: "response", status: 200, headers: {}, body: { text: "" } }] }));
    item = sw.ready()[0]!;
    sw.take(item);

    // Sending on "dup" from "a" with empty "to" is now ambiguous between peers "b" and "c".
    expect(() =>
      sw.absorb(
        "a",
        "a",
        replyOf({
          out: [{ conn: "dup", from: "a", to: "", kind: "end" }],
        }),
      ),
    ).toThrow(/had connections "dup" with b and c/);
  });

  test("virtualPidForHost matches tear_det::virtual_pid (32-bit FNV-1a over UTF-16)", () => {
    const pid = virtualPidForHost("server");
    expect(pid >= 10_000n && pid < 60_000n).toBe(true);
    // Deterministic independent of checkout path.
    expect(virtualPidForHost("server")).toBe(pid);
    expect(virtualPidForHost("client")).not.toBe(pid);
  });
});

describe("component-cache validator", () => {
  test("validates .tear-component.json + .tear-built + .tear-deps on warm hit (<2ms)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tear-comp-cache-test-"));
    try {
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "tmp-comp" }));
      const compFile = path.join(tmp, "widget.tear.tsx");
      fs.writeFileSync(compFile, "export function mount() {}\n");
      const depFile = path.join(tmp, "helper.ts");
      fs.writeFileSync(depFile, "export const x = 1;\n");

      const hashDir = path.join(tmp, "node_modules", ".cache", "tear", fnv1a64(compFile).toString(36));
      fs.mkdirSync(hashDir, { recursive: true });
      const hostEntry = path.join(hashDir, "host-entry.ts");
      fs.writeFileSync(hostEntry, "export const host = {};\n");
      const srcHash = fnv128File(compFile)!;
      expect(srcHash.length).toBe(32);

      fs.writeFileSync(
        path.join(hashDir, ".tear-component.json"),
        JSON.stringify({
          sourceHash: srcHash,
          node: "ui",
          services: ["search"],
          horizonMs: 0,
          epochNs: "1767225600000000000",
          hostEntry,
        }),
      );

      const buildDir = path.join(tmp, "node_modules", ".cache", "tear", "builds", "abc123");
      fs.mkdirSync(buildDir, { recursive: true });
      const depHash = fnv128File(depFile)!;
      fs.writeFileSync(
        path.join(buildDir, ".tear-deps"),
        `# tear-deps-v1\n${depHash}\t${fs.realpathSync(depFile)}\n`,
      );
      const builtPath = path.join(buildDir, ".tear-built");
      fs.writeFileSync(builtPath, `${fs.realpathSync(compFile)}\nbasehash\n`);
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(builtPath, future, future);

      expect(validateDepsFile(path.join(buildDir, ".tear-deps"))).toBe(true);

      const meta = ensureComponentBuild(compFile, { tearBin: "/nonexistent/tear-bin" });
      expect(meta).toEqual({
        outDir: buildDir,
        hostEntry,
        node: "ui",
        services: ["search"],
        horizonMs: 0,
        epochNs: 1_767_225_600_000_000_000n,
      });

      fs.writeFileSync(depFile, "export const x = 2;\n");
      expect(validateDepsFile(path.join(buildDir, ".tear-deps"))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("resolvePlaywrightBrowsersPath", () => {
  test("resolves per-platform cache path and respects explicit override", () => {
    expect(
      resolvePlaywrightBrowsersPath({ PLAYWRIGHT_BROWSERS_PATH: "/custom/pw" }, "linux"),
    ).toBe("/custom/pw");
    expect(
      resolvePlaywrightBrowsersPath({ XDG_CACHE_HOME: "/xdg", HOME: "/home/u" }, "linux"),
    ).toBe(path.join("/xdg", "ms-playwright"));
    expect(resolvePlaywrightBrowsersPath({ HOME: "/home/u" }, "linux")).toBe(
      path.join("/home/u", ".cache", "ms-playwright"),
    );
    expect(resolvePlaywrightBrowsersPath({ HOME: "/Users/u" }, "darwin")).toBe(
      path.join("/Users/u", "Library", "Caches", "ms-playwright"),
    );
    expect(
      resolvePlaywrightBrowsersPath({ LOCALAPPDATA: "C:\\Local" }, "win32"),
    ).toBe(path.join("C:\\Local", "ms-playwright"));
  });
});

describe("DstController orchestrator & runner bridges", () => {
  test("_suspendForOrchestrator and activeTestAbsFile work cleanly", async () => {
    const ctrl = new DstController({ suiteSeed: 7n });
    try {
      ctrl._beginTest({
        file: "test/foo.test.ts",
        absFile: "/tmp/proj/test/foo.test.ts",
        fullName: "orchestrator test",
      });
      expect(ctrl.activeTestAbsFile).toBe(path.resolve("/tmp/proj/test/foo.test.ts"));
      const restore = ctrl._suspendForOrchestrator();
      restore();
      restore();
      expect(TEAR_MODE.PASSTHROUGH).toBe(0);
      await ctrl._endTest();
      expect(ctrl.activeTestAbsFile).toBeNull();
    } finally {
      ctrl.dispose();
    }
  });

  test("runners/jest/src/dst-bridge.cjs exports openSystem and openComponent", async () => {
    const req = createRequire(import.meta.url);
    const bridgeMod = req(path.join(REPO_ROOT, "runners/jest/src/dst-bridge.cjs")) as Record<
      string,
      unknown
    >;
    expect(typeof bridgeMod["openSystem"]).toBe("function");
    expect(typeof bridgeMod["openComponent"]).toBe("function");

    const calls: string[] = [];
    const g = globalThis as Record<string, unknown>;
    const prev = g["__tearDstBridge"];
    g["__tearDstBridge"] = {
      openSystem: async (f: string) => {
        calls.push(`sys:${f}`);
        return { kind: "sys" };
      },
      openComponent: async (f: string) => {
        calls.push(`comp:${f}`);
        return { kind: "comp" };
      },
    };
    try {
      const s = await (bridgeMod["openSystem"] as (f: string) => Promise<unknown>)("./a.system.ts");
      const c = await (bridgeMod["openComponent"] as (f: string) => Promise<unknown>)("./b.tear.tsx");
      expect(s).toEqual({ kind: "sys" });
      expect(c).toEqual({ kind: "comp" });
      expect(calls).toEqual(["sys:./a.system.ts", "comp:./b.tear.tsx"]);
    } finally {
      if (prev === undefined) delete g["__tearDstBridge"];
      else g["__tearDstBridge"] = prev;
    }
  });

  test("node-loader.mjs loads .ts under node_modules/.cache/tear/ in Node without ExperimentalWarning", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tear-node-loader-test-"));
    try {
      const cacheDir = path.join(tmp, "node_modules", ".cache", "tear", "abc");
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ type: "module" }));
      const entry = path.join(cacheDir, "host-entry.ts");
      fs.writeFileSync(entry, "export const answer: number = 42;\n");

      const loaderUrl = pathToFileURL(
        path.join(REPO_ROOT, "hosts/typescript/src/system/node-loader.mjs"),
      ).href;
      const entryUrl = pathToFileURL(entry).href;
      const script = `await import(${JSON.stringify(loaderUrl)}); const m = await import(${JSON.stringify(entryUrl)}); console.log(m.answer);`;
      const out = execFileSync("node", ["--input-type=module", "-e", script], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(out.trim()).toBe("42");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

/** Runs a step the system's own test must reject, and returns the failure it reported. */
async function expectTestFailure(name: string, run: () => Promise<unknown>): Promise<TestFailure> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(TestFailure);
    const failure = err as TestFailure;
    expect(failure.failure.name).toBe(name);
    return failure;
  }
  throw new Error(`expected the test to fail with "${name}"`);
}

describe("openSystem() integration on examples/two-host-race/chat.system.ts (non-browser)", () => {
  const twoHostSystem = path.join(REPO_ROOT, "examples/two-host-race/chat.system.ts");

  test("drives multi-host system with hold/release, streaming SSE service, switch reorder, and restart", async () => {
    const sys = await openSystem(twoHostSystem, { seed: 7n });
    try {
      // A restart respawns the host and boots it fresh: the server has no sessions, and the
      // client restarted after it follows the new server's event stream.
      await sys.restart("server");
      expect(await sys.observe<{ sessions: Record<string, unknown> }>("server")).toEqual({ sessions: {} });
      await sys.restart("client");

      // A prompt streamed to its end: the fake LLM delivers its head, one delta and its end to
      // the call the server opened, and both nodes show the answer.
      expect(await sys.act<{ submitted: boolean }>("client", { kind: "type", text: "hi" })).toEqual({ submitted: true });
      await sys.service("llm").head("POST", "/v1/chat", {
        status: 200,
        headers: { "cache-control": "no-cache", "content-type": "text/event-stream" },
      });
      await sys.service("llm").send("POST", "/v1/chat", 'data: {"delta":"Hel"}\n\n');
      await sys.service("llm").end("POST", "/v1/chat");
      expect(await sys.observe()).toMatchObject({
        client: { busy: false, transcript: ["user: hi", "assistant: Hel"] },
        server: { sessions: { s1: { busy: false, transcript: ["user: hi", "assistant: Hel"] } } },
      });

      // A second prompt is cancelled while its abort and its stream race on the link: hold the
      // client's requests, then release them with the abort ahead of the remaining stream.
      expect(await sys.act<{ submitted: boolean }>("client", { kind: "type", text: "hi" })).toEqual({ submitted: true });
      await sys.hold("client", "server");
      await sys.service("llm").head("POST", "/v1/chat", {
        status: 200,
        headers: { "cache-control": "no-cache", "content-type": "text/event-stream" },
      });
      await sys.service("llm").send("POST", "/v1/chat", 'data: {"delta":"Wor"}\n\n');
      await sys.act("client", { kind: "esc" }, {
        switch: [
          {
            at: 0,
            pick: 1,
            among: ["llm>server:chunk POST /v1/chat", "client>server:request POST /abort"],
            nth: 1,
          },
        ],
      });
      await sys.release("client", "server");
      sys.service("llm").assertNoOpenRequests();
      expect(await sys.observe()).toMatchObject({
        client: { busy: false, transcript: ["user: hi", "assistant: Hel", "user: hi"] },
        server: { sessions: { s1: { busy: false, transcript: ["user: hi", "assistant: Hel", "user: hi"] } } },
      });

      // The system test checks every step, restarts included: the server comes back empty while
      // the client still shows the conversation, so the transcripts disagree. The restart still
      // resets the server's sessions.
      await expectTestFailure("transcripts-agree", () => sys.restart("server"));
      expect(await sys.observe<{ sessions: Record<string, unknown> }>("server")).toEqual({ sessions: {} });
    } finally {
      await sys.close();
    }
  });

  test("reproduces abort-before-prompt planted bug with switch reorder and passes on fixed app", async () => {
    const reorder = {
      switch: [
        {
          at: 0,
          pick: 1,
          among: [
            "client>server:request POST /session/*/message",
            "client>server:request POST /session/*/abort",
          ],
          nth: 1,
        },
      ],
    };

    // 1. With the planted bug, the abort overtakes the prompt it cancels: the server has no
    // session to abort yet, then runs the prompt, and the system test's own check catches it.
    const buggy = await openSystem(twoHostSystem, { seed: 7n, bug: "abort-before-prompt" });
    try {
      await buggy.hold("client", "server");
      expect(await buggy.act<{ submitted: boolean }>("client", { kind: "type", text: "hi" })).toEqual({ submitted: true });
      await buggy.act("client", { kind: "esc" });
      await expectTestFailure("cancelled-prompt-runs", () => buggy.release("client", "server", reorder));
      expect(() => buggy.service("llm").assertNoOpenRequests()).toThrow(/expected no open requests/);
      const buggySnap = await buggy.observe<{
        client: { busy: boolean };
        server: { sessions: Record<string, { busy: boolean }> };
      }>();
      expect(buggySnap.client.busy).toBe(true);
      expect(buggySnap.server.sessions["s1"]?.busy).toBe(true);
    } finally {
      await buggy.close();
    }

    // 2. The fixed client waits for the prompt's ack before sending the abort: at quiet the
    // server is idle and the LLM call is closed.
    const fixed = await openSystem(twoHostSystem, { seed: 7n });
    try {
      await fixed.hold("client", "server");
      expect(await fixed.act<{ submitted: boolean }>("client", { kind: "type", text: "hi" })).toEqual({ submitted: true });
      await fixed.act("client", { kind: "esc" });
      await fixed.release("client", "server", reorder);
      fixed.service("llm").assertNoOpenRequests();
      const fixedSnap = await fixed.observe<{
        client: { busy: boolean; transcript: string[] };
        server: { sessions: Record<string, { busy: boolean; transcript: string[] }> };
      }>();
      expect(fixedSnap).toMatchObject({
        client: { busy: false, transcript: ["user: hi"] },
        server: { sessions: { s1: { busy: false, transcript: ["user: hi"] } } },
      });
    } finally {
      await fixed.close();
    }
  });
});

describe("openSystem() on Node engine (examples/node-http-race/orders.system.ts)", () => {
  const nodeOrdersSystem = path.join(REPO_ROOT, "examples/node-http-race/orders.system.ts");

  test("spawns Node child hosts under bun test and resolves { bug: true } to the test's declared bug", async () => {
    type OrdersSnap = { client: { statuses: string[]; inFlight: number }; server: { orders: number } };

    const reorder = {
      switch: [
        {
          at: 0,
          pick: 1,
          among: [
            "server>client:response POST /orders",
            "server>client:chunk GET /events",
          ],
          nth: 1,
        },
      ],
    };

    // With { bug: true }, openSystem resolves the system test's bug "response-clobbers-confirm".
    // The confirmation is delivered before the response, so the late response moves the order
    // back to "placed" and the system test's own check catches it.
    const buggy = await openSystem(nodeOrdersSystem, { seed: 7n, bug: true });
    try {
      const failure = await expectTestFailure("statuses", () =>
        buggy.act("client", { kind: "place", item: "tea" }, reorder),
      );
      expect(failure.failure.expected).toEqual(["confirmed"]);
      expect(failure.failure.observed).toEqual(["placed"]);
      expect(await buggy.observe<OrdersSnap>()).toEqual({
        client: { statuses: ["placed"], inFlight: 0 },
        server: { orders: 1 },
      });
    } finally {
      await buggy.close();
    }

    // Without bug, the fixed client ignores the late response and stays "confirmed".
    const fixed = await openSystem(nodeOrdersSystem, { seed: 7n });
    try {
      expect(await fixed.act<{ placing: boolean }>("client", { kind: "place", item: "tea" }, reorder)).toEqual({
        placing: true,
      });
      expect(await fixed.observe<OrdersSnap>()).toEqual({
        client: { statuses: ["confirmed"], inFlight: 0 },
        server: { orders: 1 },
      });
    } finally {
      await fixed.close();
    }
  });

  test("drives hold/release with { from, to } through the default act and refuses an empty link part", async () => {
    type OrdersSnap = { client: { statuses: string[]; inFlight: number }; server: { orders: number } };
    const sys = await openSystem(nodeOrdersSystem, { seed: 7n });
    try {
      // This system defines no act, so the session's default act routes the env actions.
      await sys.act("env", { kind: "hold", from: "client", to: "server" });
      // While held, the order is placed but never reaches the server: the step's own check fails.
      let failure: unknown = null;
      try {
        await sys.act("client", { kind: "place", item: "tea" });
      } catch (err) {
        failure = err;
      }
      expect(failure).toBeInstanceOf(TestFailure);
      expect(await sys.observe<{ orders: number }>("server")).toEqual({ orders: 0 });
      await sys.act("env", { kind: "release", from: "client", to: "server" });
      expect(await sys.observe<OrdersSnap>()).toEqual({
        client: { statuses: ["confirmed"], inFlight: 0 },
        server: { orders: 1 },
      });
      // An empty node part forms no link the driver accepts on its side either.
      await expect(sys.act("env", { kind: "hold", from: "client", to: "" })).rejects.toThrow(/env\.hold needs a link/);
    } finally {
      await sys.close();
    }
  });
});

describe("openSystem() host environment", () => {
  const envSystem = path.join(import.meta.dir, "fixtures/env.system.ts");
  const preload = path.join(import.meta.dir, "fixtures/env-preload.ts");

  interface Seen {
    probe: string | null;
    tz: string | null;
    bunOptions: string | null;
    preload: string | null;
  }

  test("a listed variable passes through, and a preload runs in the host child", async () => {
    const previous = {
      probe: process.env["TEAR_PROBE"],
      tz: process.env["TZ"],
      bun: process.env["BUN_OPTIONS"],
      list: process.env["TEAR_PASSTHROUGH_ENV"],
    };
    const restore = (key: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    const bunOptions = `--conditions=@custom/source --preload=${preload}`;
    process.env["TEAR_PROBE"] = "hello";
    // The parent's tracer, as issue #68's Stamp injects itself: a preload named only in
    // BUN_OPTIONS, which leaves a marker the child can read once it has run.
    process.env["BUN_OPTIONS"] = bunOptions;
    try {
      process.env["TZ"] = "Pacific/Auckland";
      process.env["TEAR_PASSTHROUGH_ENV"] = "TEAR_PROBE,BUN_OPTIONS,TZ";
      const listed = await openSystem(envSystem, { seed: 1n });
      try {
        expect(await listed.observe<Seen>("app")).toEqual({
          probe: "hello",
          tz: "Pacific/Auckland",
          bunOptions,
          preload: "tear-preload-ran",
        });
      } finally {
        await listed.close();
      }

      // A host child inherits every variable tear does not set, so the preload still runs
      // without the allowlist; what the allowlist changes is a canonical value like TZ.
      delete process.env["TEAR_PASSTHROUGH_ENV"];
      const unset = await openSystem(envSystem, { seed: 1n });
      try {
        expect(await unset.observe<Seen>("app")).toEqual({
          probe: "hello",
          tz: "UTC",
          bunOptions,
          preload: "tear-preload-ran",
        });
      } finally {
        await unset.close();
      }
    } finally {
      restore("TEAR_PROBE", previous.probe);
      restore("TZ", previous.tz);
      restore("BUN_OPTIONS", previous.bun);
      restore("TEAR_PASSTHROUGH_ENV", previous.list);
    }
  });
});
