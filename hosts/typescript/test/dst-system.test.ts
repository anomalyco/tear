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
import { keptConns, safeDirName, virtualPidForHost } from "../src/dst/system.ts";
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
import { reply } from "@tear/mbt";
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

  test("safeDirName names a host's directory per code point, as tear does, so names test() takes stay apart", () => {
    // test() takes 😀 and __ because tear gives them <trial>/_ and <trial>/__; openSystem must too.
    expect(safeDirName("😀")).toBe("_");
    expect(safeDirName("__")).toBe("__");
    expect(safeDirName("api.v1")).toBe("api_v1");
    expect(safeDirName("服务器")).toBe("___");
    expect(safeDirName("a-b_C9")).toBe("a-b_C9");
  });
});

// What `tear test` delivers for a fake service's reply parts is the reference: the Rust fabric
// (`crates/tear-mbt-core/src/system/fabric.rs`, `service_reply`) parses the head and strips
// HTTP/1.1 chunk framing. `openSystem()` (and so every exported test) replays the same parts
// through `ReplaySwitch.replyService`, so the app must read the same bytes there.
describe("ReplaySwitch replays a fake service's reply parts as tear test delivers them", () => {
  const newSwitch = (): ReplaySwitch =>
    new ReplaySwitch({
      hosts: [{ name: "server", nodes: ["server"] }],
      services: ["llm"],
      links: { server: ["llm"] },
      epochNs: 1_000n,
      horizonNs: 0n,
    });

  /** `sw` with one more open call, `llm#1` if it's new, from host `server` to fake service `llm`. */
  function openCall(sw = newSwitch(), conn = "s1", headers: Record<string, string> = {}): ReplaySwitch {
    const open = sw.openCalls().length;
    if (open === 0) sw.beginStep();
    sw.absorb(
      "server",
      "server",
      replyOf({
        out: [
          {
            conn,
            from: "server",
            to: "llm",
            kind: "request",
            method: "POST",
            url: "http://llm.tear.test/v1/chat",
            headers,
            body: { text: "hi" },
          },
        ],
      }),
    );
    expect(sw.openCalls()).toHaveLength(open + 1);
    return sw;
  }

  /** Delivers everything queued and returns what the app received from the service. */
  function appReceives(sw: ReplaySwitch): Array<Record<string, unknown>> {
    for (let ready = sw.ready(); ready.length > 0; ready = sw.ready()) sw.take(ready[0]!);
    return sw
      .currentDeliveries()
      .filter((d) => d.from === "llm")
      .map((d) => {
        const p = d.payload as Record<string, unknown>;
        if (p["kind"] === "response") return { kind: "response", status: p["status"], body: p["body"], stream: p["stream"] };
        if (p["kind"] === "chunk") return { kind: "chunk", text: (p["body"] as { text?: string }).text };
        return { kind: p["kind"] };
      });
  }

  const streamed = (status: number, text: string) => [
    { kind: "response", status, body: undefined, stream: true },
    { kind: "chunk", text },
  ];

  test("an SSE frame from reply.sseJson reaches the app without its HTTP/1.1 chunk framing", () => {
    const frame = reply.sseJson({ delta: "Hel" });
    // Fixture guard: the part really carries chunk framing, so the case is not vacuous.
    expect(frame).toEqual({ kind: "send", text: '17\r\ndata: {"delta":"Hel"}\n\n\r\n' });
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.sseHead());
    sw.replyService("llm", "llm#1", frame);
    sw.replyService("llm", "llm#1", reply.end());
    expect(appReceives(sw)).toEqual([...streamed(200, 'data: {"delta":"Hel"}\n\n'), { kind: "end" }]);
    expect(sw.openCalls()).toEqual([]);
  });

  test("ndjson lines and shell stdout reach the app as bare lines", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.ndjsonHead());
    sw.replyService("llm", "llm#1", reply.ndjson({ n: 1 }));
    sw.replyService("llm", "llm#1", reply.shellStdout("hi\n"));
    expect(appReceives(sw)).toEqual([
      ...streamed(200, '{"n":1}\n'),
      { kind: "chunk", text: '{"stdout":"hi\\n"}\n' },
    ]);
  });

  test("a chunked head given as its own part (what an exported sys.service().head() step sends) de-chunks the raw send after it", () => {
    // `tear export` writes a failing streamed step as `sys.act(service, { call, part })` with the
    // raw part, after a `sys.service(..).head(..)` step that declared the stream chunked.
    const sw = openCall();
    sw.enqueueServiceFrames("llm", "POST", "/v1/chat", [
      { kind: "head", status: 200, headers: { "content-type": "text/event-stream", "transfer-encoding": "chunked" } },
    ]);
    sw.replyService("llm", "llm#1", { kind: "send", text: '17\r\ndata: {"delta":"Hel"}\n\n\r\n' });
    expect(appReceives(sw)).toEqual(streamed(200, 'data: {"delta":"Hel"}\n\n'));
  });

  test("a chunk split across sends reaches the app once it is whole, counted in bytes", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.sseHead());
    // "é" is two UTF-8 bytes: the chunk size counts bytes, not string characters.
    const part = reply.sseJson({ d: "é" }) as { text: string };
    expect(part.text.startsWith("12\r\n")).toBe(true); // 18 bytes, though 17 characters
    sw.replyService("llm", "llm#1", { kind: "send", text: part.text.slice(0, 9) });
    expect(appReceives(sw)).toEqual([{ kind: "response", status: 200, body: undefined, stream: true }]);
    sw.replyService("llm", "llm#1", { kind: "send", text: part.text.slice(9) });
    expect(appReceives(sw)).toEqual(streamed(200, 'data: {"d":"é"}\n\n'));
  });

  test("a head split across sends reaches the app once it is whole", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", { kind: "send", text: "HTTP/1.1 200 OK\r\nTransfer-" });
    sw.replyService("llm", "llm#1", { kind: "send", text: "Encoding: chunked\r\n\r" });
    expect(appReceives(sw)).toEqual([]);
    sw.replyService("llm", "llm#1", { kind: "send", text: "\n3\r\na" });
    expect(appReceives(sw)).toEqual([{ kind: "response", status: 200, body: undefined, stream: true }]);
    sw.replyService("llm", "llm#1", { kind: "send", text: "bc\r\n" });
    expect(appReceives(sw)).toEqual(streamed(200, "abc"));
  });

  test("a raw send goes on from the bytes the wire frames before it left partial", () => {
    // `tear export` writes the steps before a failing one as wire frames, and that one as a raw send.
    const head = { kind: "head", status: 200, headers: { "transfer-encoding": "chunked" } } as const;
    const replay = (frames: Parameters<ReplaySwitch["enqueueServiceFrames"]>[3][], text: string) => {
      const sw = openCall();
      for (const step of frames) sw.enqueueServiceFrames("llm", "POST", "/v1/chat", step);
      sw.replyService("llm", "llm#1", { kind: "send", text });
      return appReceives(sw);
    };
    expect(replay([[head], [{ kind: "partial", body: "5\r\nhel" }]], "lo\r\n")).toEqual(streamed(200, "hello"));
    expect(replay([[{ kind: "partial", body: "HTTP/1.1 200 OK\r\nX-" }]], "Id: 7\r\n\r\nhi")).toEqual(streamed(200, "hi"));
    // "\u00e9" cut in half: the bytes left are not text.
    const cut = new Uint8Array([0x32, 0x0d, 0x0a, 0xc3]);
    const sw = openCall();
    sw.enqueueServiceFrames("llm", "POST", "/v1/chat", [head, { kind: "partial", body: cut }]);
    sw.replyService("llm", "llm#1", { kind: "send", bytes: Buffer.from([0xa9, 0x0d, 0x0a]).toString("base64") });
    expect(appReceives(sw)).toEqual(streamed(200, "\u00e9"));
    // Alone, this send is a whole chunk.
    expect(() => replay([[head], [{ kind: "partial", body: "5\r\nhel" }]], "3\r\nabc\r\n")).toThrow(/llm#1.*isn't followed by CRLF/);
    // Each partial adds to the ones before it, and a step that leaves nothing adds nothing.
    const added = ["5\r", "\nhe", "l"].map((body) => [{ kind: "partial", body }] as const);
    expect(replay([[head], ...added, []], "lo\r\n")).toEqual(streamed(200, "hello"));
    // A decoded frame has used them up, and only what follows it in its step is left.
    const chunk = { kind: "chunk", body: "hello" } as const;
    const more = [...streamed(200, "hello"), { kind: "chunk", text: "!" }];
    expect(replay([[head], ...added, [chunk]], "1\r\n!\r\n")).toEqual(more);
    expect(replay([[head], ...added, [chunk, { kind: "partial", body: "1\r" }]], "\n!\r\n")).toEqual(more);
    expect(replay([[{ kind: "partial", body: "HTTP/1.1 200" }], [head, { kind: "partial", body: "5\r\nhel" }]], "lo\r\n")).toEqual(
      streamed(200, "hello"),
    );
  });

  test("a response, an end or a cut drops the call's partial bytes, and another call keeps its own", () => {
    const partial = [{ kind: "partial", body: "HTTP/1.1 200 OK\r\nX-" }] as const;
    const whole = { kind: "respond", text: "HTTP/1.1 200 OK\r\n\r\nhi" };
    const last = { end: { kind: "end" }, reset: { kind: "cut" }, response: whole };
    for (const [kind, part] of Object.entries(last)) {
      const sw = openCall();
      openCall(sw, "s2");
      sw.enqueueServiceFrames("llm", "POST", "/v1/chat", partial);
      sw.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "partial", body: "HTTP/1.1 201 Created\r\nY-" }], 1);
      sw.replyService("llm", "llm#1", part);
      expect(appReceives(sw)).toMatchObject([{ kind }]);
      // The second call is the only one open now, with its own bytes.
      sw.replyService("llm", "llm#2", { kind: "send", text: "Id: 7\r\n\r\nyes" });
      expect(appReceives(sw).slice(1)).toEqual(streamed(201, "yes"));
    }
  });

  test("a part's bytes are base64 or byte values, as in the fabric", () => {
    const text = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n\u00e9\r\n";
    const bytes = Buffer.from(text);
    for (const given of [[...bytes], bytes.toString("base64"), bytes.toString("base64").replace(/=+$/, "")]) {
      const whole = openCall();
      whole.replyService("llm", "llm#1", { kind: "respond", bytes: given });
      expect(appReceives(whole)).toEqual([{ kind: "response", status: 200, body: { text: "\u00e9" }, stream: undefined }]);
      const sent = openCall();
      sent.replyService("llm", "llm#1", { kind: "send", bytes: given });
      expect(appReceives(sent)).toEqual(streamed(200, "\u00e9"));
    }
    // "\u00e9" cut in half.
    const split = openCall();
    split.replyService("llm", "llm#1", reply.sseHead());
    split.replyService("llm", "llm#1", { kind: "send", bytes: [50, 13, 10, 195] });
    split.replyService("llm", "llm#1", { kind: "send", bytes: [169, 13, 10] });
    expect(appReceives(split)).toEqual(streamed(200, "\u00e9"));
    for (const kind of ["respond", "send"]) {
      const refused = (part: object, error: RegExp) => expect(() => openCall().replyService("llm", "llm#1", { kind, ...part })).toThrow(error);
      for (const bad of [[256], [-1], [1.5], ["50"]]) refused({ bytes: bad }, /llm#1.*whole numbers in 0\.\.255/);
      refused({ bytes: "SFR_" }, /llm#1.*not base64/);
      refused({ text, bytes: [...bytes] }, /llm#1.*not both/);
      refused({ bytes: [50], extra: true }, /llm#1.*unknown field "extra"/);
    }
    expect(() => openCall().replyService("llm", "llm#1", { kind: "respond", status: 200, bytes: [256] })).toThrow(
      /llm#1.*unknown field "status"/,
    );
    expect(() => openCall().replyService("llm", "llm#1", { kind: "respond", status: 200, extra: true })).toThrow(
      /llm#1.*unknown field "extra"/,
    );
    expect(() => openCall().replyService("llm", "llm#1", { kind: "end", bytes: [1] })).toThrow(
      /llm#1.*comes only with respond or send/,
    );
    expect(() => openCall().replyService("llm", "llm#1", { kind: "cut", text: "x" })).toThrow(
      /llm#1.*comes only with respond or send/,
    );
    expect(() => openCall().replyService("llm", "llm#1", { kind: "end", extra: null })).toThrow(
      /llm#1.*unknown field "extra"/,
    );
    for (const kind of ["end", "cut"] as const) {
      for (const nulls of [{ text: null }, { bytes: null }, { text: null, bytes: null }]) {
        const sw = openCall();
        sw.replyService("llm", "llm#1", { kind, ...nulls });
        expect(appReceives(sw)).toEqual([{ kind: kind === "end" ? "end" : "reset" }]);
      }
    }
    // Null text/bytes alongside the other field is also accepted, as in Rust's Option<T>.
    const nullSend = openCall();
    nullSend.replyService("llm", "llm#1", { kind: "send", text, bytes: null });
    expect(appReceives(nullSend)).toEqual(streamed(200, "\u00e9"));
    const nullBytes = openCall();
    nullBytes.replyService("llm", "llm#1", { kind: "respond", text: null, bytes: [...bytes] });
    expect(appReceives(nullBytes)).toEqual([{ kind: "response", status: 200, body: { text: "\u00e9" }, stream: undefined }]);
  });

  test("split head terminators, chunk lines, trailers and buffered partial frames stay intact across many sends", () => {
    // Head terminator split one byte at a time, including empty sends in between.
    const sw1 = openCall();
    for (const piece of ["HTTP/1.1 200 OK", "", "\r", "\n", "Transfer-Encoding: chunked", "\r", "\n", "\r", "\n", "3", "\r", "\n", "a", "b", "c", "\r", "\n", "0", "\r", "\n", "X-One: 1", "\r", "\n", "X-Two: 2", "\r", "\n", "\r", "\n"]) {
      sw1.replyService("llm", "llm#1", { kind: "send", text: piece });
    }
    expect(appReceives(sw1)).toEqual([...streamed(200, "abc"), { kind: "end" }]);

    // Multiple partial frames before a send, including a bad trailer that leaves prior framing intact.
    const sw2 = openCall();
    sw2.replyService("llm", "llm#1", reply.sseHead());
    sw2.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "partial", body: "0\r\n" }]);
    sw2.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "partial", body: "X-A: 1\r\n" }]);
    expect(() => sw2.replyService("llm", "llm#1", { kind: "send", text: "bad-trailer\r\n" })).toThrow(/bad chunk trailer/);
    sw2.replyService("llm", "llm#1", { kind: "send", text: "X-B: 2\r\n\r\n" });
    expect(appReceives(sw2)).toEqual([{ kind: "response", status: 200, body: undefined, stream: true }, { kind: "end" }]);

    // Partial frame after validated trailers, followed by final CRLF.
    const sw3 = openCall();
    sw3.replyService("llm", "llm#1", reply.sseHead());
    sw3.replyService("llm", "llm#1", { kind: "send", text: "0\r\nX-A: 1\r\n" });
    sw3.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "partial", body: "X-B: 2\r\n" }]);
    sw3.replyService("llm", "llm#1", { kind: "send", text: "\r\n" });
    expect(appReceives(sw3)).toEqual([{ kind: "response", status: 200, body: undefined, stream: true }, { kind: "end" }]);

    // Partial frame carrying a complete head followed by an empty send.
    const sw4 = openCall();
    sw4.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "partial", body: "HTTP/1.1 200 OK\r\n\r\nhi" }]);
    sw4.replyService("llm", "llm#1", { kind: "send", text: "" });
    expect(appReceives(sw4)).toEqual(streamed(200, "hi"));

    // Alternating partial frames and raw sends across an incomplete head, chunk extension, and trailer
    // scan only newly added bytes (avoiding repeated full-buffer Buffer.concat).
    const sw5 = openCall();
    const origConcat = Buffer.concat;
    let concatBytes = 0;
    Buffer.concat = ((list: readonly Uint8Array[], totalLength?: number) => {
      const out = origConcat(list, totalLength);
      concatBytes += out.length;
      return out;
    }) as typeof Buffer.concat;
    try {
      const piece = "a".repeat(256);
      sw5.replyService("llm", "llm#1", { kind: "send", text: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nX-Pad: " });
      for (let i = 0; i < 64; i++) {
        sw5.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "partial", body: piece }]);
        sw5.replyService("llm", "llm#1", { kind: "send", text: piece });
      }
      sw5.replyService("llm", "llm#1", { kind: "send", text: "\r\n\r\n3;ext=" });
      for (let i = 0; i < 64; i++) {
        sw5.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "partial", body: piece }]);
        sw5.replyService("llm", "llm#1", { kind: "send", text: piece });
      }
      sw5.replyService("llm", "llm#1", { kind: "send", text: "\r\nabc\r\n0\r\nX-Tr: " });
      for (let i = 0; i < 64; i++) {
        sw5.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "partial", body: piece }]);
        sw5.replyService("llm", "llm#1", { kind: "send", text: piece });
      }
      sw5.replyService("llm", "llm#1", { kind: "send", text: "\r\n\r\n" });
    } finally {
      Buffer.concat = origConcat;
    }
    expect(appReceives(sw5)).toEqual([...streamed(200, "abc"), { kind: "end" }]);
    // Total payload across the 3 sections is ~96 KiB; rescanning prior parts on each partial exceeds 112 KiB.
    expect(concatBytes).toBeLessThan(112 * 1024);
  });

  test("a head that isn't UTF-8 is refused, as in the fabric", () => {
    const sw = openCall();
    // "HTTP/1.1 200 OK\r\nX: " and the byte 0xff.
    sw.replyService("llm", "llm#1", { kind: "send", bytes: "SFRUUC8xLjEgMjAwIE9LDQpYOiD/" });
    expect(() => sw.replyService("llm", "llm#1", { kind: "send", text: "\r\n\r\n" })).toThrow(/llm#1.*head isn't UTF-8/);
    expect(appReceives(sw)).toEqual([]);
  });

  test("a status line is read as the fabric reads it: its second word, in 100..599", () => {
    // The Rust side of this table is `a_stand_in_reply_needs_a_status_in_range` in fabric.rs.
    const status = (line: string) => {
      const sw = openCall();
      sw.replyService("llm", "llm#1", { kind: "send", text: line.slice(0, 12) });
      sw.replyService("llm", "llm#1", { kind: "send", text: line.slice(12) + "\r\n\r\n" });
      return appReceives(sw)[0]!["status"];
    };
    for (const line of ["HTTP/1.1 200 OK", "HTTP/1.1 200", "HTTP/1.1 200 ", "XYZ 200 OK", " 200 OK", "HTTP/1.1 0200 OK", "HTTP/1.1 +200 OK"]) {
      expect(status(line)).toBe(200);
    }
    for (const line of [
      "HTTP/1.1 200x OK",
      "HTTP/1.1  200 OK",
      "HTTP/1.1\t200 OK",
      "HTTP/1.1 200\tOK",
      "HTTP/1.1 999 OK",
      "HTTP/1.1 600 Odd",
      "HTTP/1.1 99 Low",
      "HTTP/1.1 -200 OK",
      "HTTP/1.1 2e2 OK",
      "HTTP/1.1",
    ]) {
      expect(() => status(line)).toThrow(/llm#1.*bad status line/);
    }
  });

  test("a header can be named constructor, and loses only the white space the fabric takes off", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", { kind: "send", text: "HTTP/1.1 200 OK\r\nconstructor: a\r\nConstructor: b\r\n" });
    sw.replyService("llm", "llm#1", { kind: "send", text: "X-Bom: \ufeffa\ufeff\r\nX-Nel: \u0085\u00a0b\t\r\n\r\n" });
    appReceives(sw);
    const sent = sw.currentDeliveries().find((d) => d.from === "llm")!.payload as { headers: object };
    expect(Object.entries(sent.headers)).toEqual([
      ["constructor", ["a", "b"]],
      ["x-bom", "\ufeffa\ufeff"],
      ["x-nel", "b"],
    ]);
  });

  test("a header named __proto__ fails the step that delivers it, as in tear test", () => {
    const text = "HTTP/1.1 200 OK\r\n__proto__: a\r\n\r\nhi";
    for (const part of [{ kind: "send", text }, { kind: "respond", text }]) {
      const sw = openCall();
      sw.replyService("llm", "llm#1", part);
      expect(() => appReceives(sw)).toThrow("'__proto__' key is forbidden in protocol values");
    }
    const sw = openCall();
    sw.enqueueServiceFrames("llm", "POST", "/v1/chat", [{ kind: "head", headers: { ["__proto__"]: "a" } }]);
    expect(() => appReceives(sw)).toThrow("'__proto__' key is forbidden in protocol values");
  });

  test("a request's header can be named constructor", () => {
    const sw = openCall(undefined, "s1", { Constructor: "a", constructor: "b" });
    expect(sw.openCalls()[0]!.headers).toEqual({ constructor: ["a", "b"] });
  });

  test("a byte order mark before chunked names another coding, so the body is not de-chunked", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", { kind: "send", text: "HTTP/1.1 200 OK\r\nTransfer-Encoding: " });
    sw.replyService("llm", "llm#1", { kind: "send", text: "\ufeffchunked\r\n\r\n" });
    sw.replyService("llm", "llm#1", { kind: "send", text: "5\r\nhello\r\n0\r\n\r\n" });
    expect(appReceives(sw)).toEqual(streamed(200, "5\r\nhello\r\n0\r\n\r\n"));
  });

  test("a test's own act gets one send part for a step's frames, or the frames when no send makes them", () => {
    const head = { kind: "head", status: 200, headers: { "transfer-encoding": "chunked" } } as const;
    const sw = openCall();
    expect(sw.sendPart("llm#1", [{ kind: "partial", body: "HTTP/1.1 2" }])).toEqual({ kind: "send", text: "HTTP/1.1 2" });
    expect(sw.sendPart("llm#1", [head, { kind: "chunk", body: new Uint8Array([0xc3]) }, { kind: "end" }])).toEqual({
      kind: "send",
      bytes: [...Buffer.from("HTTP/1.1 200 \r\ntransfer-encoding: chunked\r\n\r\n1\r\n"), 0xc3, ...Buffer.from("\r\n0\r\n\r\n")],
    });
    const chunk = { kind: "chunk", body: "a" } as const;
    for (const frames of [[chunk], [head, chunk, chunk], [head, { kind: "chunk", body: "" }], [{ kind: "head" }, chunk, { kind: "end" }]] as const) {
      expect(sw.sendPart("llm#1", frames)).toEqual({ kind: "frames", frames });
    }
    // A second head would be read as the body.
    sw.enqueueServiceFrames("llm", "POST", "/v1/chat", [head]);
    expect(sw.sendPart("llm#1", [head])).toEqual({ kind: "frames", frames: [head] });
  });

  test("a header line needs a colon and a valid name, as in the fabric", () => {
    for (const kind of ["respond", "send"]) {
      const answer = (line: string) => {
        const sw = openCall();
        sw.replyService("llm", "llm#1", { kind, text: "HTTP/1.1 200 OK\r\n" + line + "\r\n\r\n" });
        return appReceives(sw);
      };
      for (const line of ["X-Id:  7 ", "x.y!z:"]) expect(answer(line)).toHaveLength(1);
      for (const line of ["BrokenHeader", "X-Id: 7\r\nBrokenHeader"]) {
        expect(() => answer(line)).toThrow(/llm#1.*"BrokenHeader" has no colon/);
      }
      for (const line of ["X-Space : 1", " X-Fold: 1", "X Y: 1", ": 1", "X\u00e9: 1"]) {
        expect(() => answer(line)).toThrow(/llm#1.*bad header name/);
      }
    }
  });

  test("a whole response whose head never ends is refused, as in the fabric", () => {
    const sw = openCall();
    expect(() => sw.replyService("llm", "llm#1", { kind: "respond", text: "HTTP/1.1 200 OK\r\nX-Id: 7" })).toThrow(/llm#1.*no head/);
    expect(appReceives(sw)).toEqual([]);
  });

  test("the terminating chunk in a send ends the response", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", {
      kind: "send",
      text: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nX-A: 1\r\n\r\n",
    });
    expect(appReceives(sw)).toEqual([...streamed(200, "abc"), { kind: "end" }]);
    expect(sw.openCalls()).toEqual([]);
  });

  test("a whole chunked response is answered with its de-chunked body", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", {
      kind: "respond",
      text: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n",
    });
    expect(appReceives(sw)).toEqual([{ kind: "response", status: 200, body: { text: "abcde" }, stream: undefined }]);
  });

  test("a body that is not chunked passes through unchanged, even when it looks like chunk framing", () => {
    // Content-Length response: the body is the bytes after the head.
    const a = openCall();
    a.replyService("llm", "llm#1", { kind: "respond", text: "HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\n3\r\nabc\r\n" });
    expect(appReceives(a)).toEqual([{ kind: "response", status: 200, body: { text: "3\r\nabc\r\n" }, stream: undefined }]);
    // A streamed head with no Transfer-Encoding: every send is raw body bytes.
    const b = openCall();
    b.replyService("llm", "llm#1", { kind: "send", text: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n" });
    b.replyService("llm", "llm#1", { kind: "send", text: "3\r\nabc\r\n" });
    expect(appReceives(b)).toEqual(streamed(200, "3\r\nabc\r\n"));
    // A chunk frame part (what sys.service().send() and deliver() reply with) is already the
    // body: after a chunked head it is not de-chunked again.
    const c = openCall();
    c.replyService("llm", "llm#1", { kind: "head", status: 200, headers: { "transfer-encoding": "chunked" } });
    c.replyService("llm", "llm#1", { kind: "frames", frames: [{ kind: "chunk", body: "3\r\nabc\r\n" }] });
    expect(appReceives(c)).toEqual(streamed(200, "3\r\nabc\r\n"));
  });

  test("a leading byte order mark in a body reaches the app", () => {
    // The fabric's `Body::from_bytes` keeps U+FEFF; a decoder that strips it would change the body.
    const a = openCall();
    a.replyService("llm", "llm#1", { kind: "respond", text: "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n\uFEFFabc" });
    expect(appReceives(a)).toEqual([{ kind: "response", status: 200, body: { text: "\uFEFFabc" }, stream: undefined }]);
    const b = openCall();
    b.replyService("llm", "llm#1", reply.sseHead());
    b.replyService("llm", "llm#1", { kind: "send", text: "6\r\n\uFEFFabc\r\n" });
    expect(appReceives(b)).toEqual(streamed(200, "\uFEFFabc"));
  });

  test("a chunk size after a byte order mark is refused, as the fabric refuses it", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.sseHead());
    expect(() => sw.replyService("llm", "llm#1", { kind: "send", text: "\uFEFF3\r\nabc\r\n" })).toThrow("bad chunk size");
  });

  test("a chunk size is read as the fabric reads it: hex, and an extension after ';'", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.sseHead());
    sw.replyService("llm", "llm#1", { kind: "send", text: "03\r\nabc\r\nA;ext=1\r\n0123456789\r\n" });
    expect(appReceives(sw)).toEqual(streamed(200, "abc0123456789"));
  });

  test("a chunk size with a sign, white space or a control byte is refused, as the fabric refuses it", () => {
    for (const size of ["+3", " 3", "3 ", "\t3", "3 ;a=1", "\u00853", "3;a=\u00e9", '3;a="unclosed', '3;a="\\"', '3;a="\x00"', "3;a\nb", "3;a\rb", "3;\x00", "3;a\x00b", "3;a=\x0b", "3;a=\x7f"]) {
      const sw = openCall();
      sw.replyService("llm", "llm#1", reply.sseHead());
      expect(() => sw.replyService("llm", "llm#1", { kind: "send", text: size + "\r\nabc\r\n" })).toThrow(/llm#1.*bad chunk size/);
    }
  });

  test("a trailer line needs a valid name and no bare CR or LF, as in the fabric", () => {
    const respond = (lines: string) => {
      const sw = openCall();
      sw.replyService("llm", "llm#1", {
        kind: "respond",
        text: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n" + lines + "\r\n\r\n",
      });
      return appReceives(sw);
    };
    for (const lines of ["X-Sum: 1", "X-Sum:", "x.y!z: 1\r\nX-Sum: a:b"]) {
      expect(respond(lines)).toEqual([{ kind: "response", status: 200, body: { text: "abc" }, stream: undefined }]);
    }
    for (const lines of [": 1", " : 1", "X Y: 1", "X-Sum : 1", "X\u00e9: 1", "X-Sum: 1\r\n folded: 2", "X-Sum: 1\nX-Id: 2", "X-Sum: 1\rX-Id: 2"]) {
      expect(() => respond(lines)).toThrow(/llm#1.*bad chunk trailer/);
    }
  });

  test("a whole chunked response that is cut off or goes on is refused, as the fabric refuses it", () => {
    for (const [chunks, error] of [
      ["3\r\nabc\r\n5\r\nde", "inside a chunk"],
      ["3\r\nabc\r\n0\r\n", "inside a chunk (3 bytes left)"],
      ["3\r\nabc\r\n0\r\nX-Sum: 1\r\n", "inside a chunk (13 bytes left)"],
      ["3\r\nabc\r\n0\r\n\r\njunk", "after the last chunk"],
      ["3\r\nabc\r\n0\r\nX-Sum: 1\r\n\r\njunk", "after the last chunk"],
    ] as const) {
      const sw = openCall();
      const text = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n" + chunks;
      expect(() => sw.replyService("llm", "llm#1", { kind: "respond", text })).toThrow(error);
      expect(appReceives(sw)).toEqual([]);
    }
  });

  test("only a final chunked Transfer-Encoding token dechunks", () => {
    const framed = "3\r\nabc\r\n0\r\n\r\n";
    for (const te of ["x-chunked", "chunked, gzip", "chun\u212aed"]) {
      const sw = openCall();
      sw.replyService("llm", "llm#1", {
        kind: "respond",
        text: `HTTP/1.1 200 OK\r\nTransfer-Encoding: ${te}\r\n\r\n${framed}`,
      });
      expect(appReceives(sw)).toEqual([{ kind: "response", status: 200, body: { text: framed }, stream: undefined }]);
    }
    for (const te of ["chunked", "CHUNKED", "gzip, chunked"]) {
      const sw = openCall();
      sw.replyService("llm", "llm#1", {
        kind: "respond",
        text: `HTTP/1.1 200 OK\r\nTransfer-Encoding: ${te}\r\n\r\n${framed}`,
      });
      expect(appReceives(sw)).toEqual([{ kind: "response", status: 200, body: { text: "abc" }, stream: undefined }]);
    }
  });

  test("a streamed send refuses trailing bytes after the last chunk", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.sseHead());
    expect(() =>
      sw.replyService("llm", "llm#1", { kind: "send", text: "3\r\nabc\r\n0\r\n\r\njunk" }),
    ).toThrow(/llm#1.*bytes after the last chunk/);
    expect(appReceives(sw)).toEqual([{ kind: "response", status: 200, body: undefined, stream: true }]);
  });

  test("an empty body stays empty", () => {
    const b = openCall();
    b.replyService("llm", "llm#1", { kind: "respond", text: "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n" });
    expect(appReceives(b)).toEqual([{ kind: "response", status: 204, body: { text: "" }, stream: undefined }]);
    // A chunked head alone sends the head and no empty chunk.
    const c = openCall();
    c.replyService("llm", "llm#1", reply.sseHead());
    expect(appReceives(c)).toEqual([{ kind: "response", status: 200, body: undefined, stream: true }]);
  });

  test("a malformed chunk size is refused with the call named", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.sseHead());
    expect(() => sw.replyService("llm", "llm#1", { kind: "send", text: "zz\r\nabc\r\n" })).toThrow(/llm#1.*chunk size/);
  });

  test("a chunk size line that isn't UTF-8 is refused outside quotes and allowed inside quotes", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.sseHead());
    const unquoted = Buffer.from([0x31, 0x3b, 0xff, 0x0d, 0x0a, 0x61, 0x0d, 0x0a]).toString("base64"); // "1;\xff\r\na\r\n"
    expect(() => sw.replyService("llm", "llm#1", { kind: "send", bytes: unquoted })).toThrow(/llm#1.*chunk size/);
    expect(appReceives(sw)).toEqual([{ kind: "response", status: 200, body: undefined, stream: true }]);

    const quoted = openCall();
    quoted.replyService("llm", "llm#1", reply.sseHead());
    const quotedBytes = Buffer.from([
      0x33, 0x3b, 0x61, 0x3d, 0x22, 0xff, 0x22, 0x0d, 0x0a, 0x61, 0x62, 0x63, 0x0d, 0x0a,
    ]).toString("base64"); // `3;a="\xff"\r\nabc\r\n`
    quoted.replyService("llm", "llm#1", { kind: "send", bytes: quotedBytes });
    expect(appReceives(quoted)).toEqual(streamed(200, "abc"));
  });

  test("cutting the link drops a streamed call's buffered chunk framing", () => {
    const sw = openCall();
    const framing = (sw as unknown as { framing: Map<string, unknown> }).framing;
    sw.replyService("llm", "llm#1", reply.sseHead());
    sw.replyService("llm", "llm#1", { kind: "send", text: "3\r\na" });
    expect(framing.size).toBe(1);
    sw.cut("server");
    expect(sw.openCalls()).toEqual([]);
    expect(framing.size).toBe(0);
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

describe("openSystem() env.advance", () => {
  const sseSystem = path.join(import.meta.dir, "fixtures/sse.system.ts");

  test("converts fractional ms to ns before rounding, and keeps whole ms exact", async () => {
    const sys = await openSystem(sseSystem, { seed: 1n });
    try {
      const before = sys.nowNs();
      await sys.advance({ ms: 0.4 });
      expect(sys.nowNs() - before).toBe(400_000n);

      // Above 2^53 ns, ms * 1e6 would lose precision: whole ms multiply as integers.
      const afterSubMs = sys.nowNs();
      await sys.advance({ ms: 9_007_199_254_741 });
      expect(sys.nowNs() - afterSubMs).toBe(9_007_199_254_741_000_000n);
    } finally {
      await sys.close();
    }
  });

  test.each([-0.4, -1e-7, Number.NaN, Number.POSITIVE_INFINITY])("refuses %p ms", async (ms) => {
    const sys = await openSystem(sseSystem, { seed: 1n });
    try {
      await expect(sys.advance({ ms })).rejects.toThrow("advance: needs a non-negative duration");
    } finally {
      await sys.close();
    }
  });
});

describe("openSystem() restart", () => {
  const randomSystem = path.join(import.meta.dir, "fixtures/random.system.ts");

  test("a restarted host draws the random values it drew in tear test", async () => {
    // The snapshots `tear test random.system.ts --runs 1 --seed 7 --record` writes for these steps.
    const a1 = { random: 0.5989308411511899, uuid: "1057f272-f826-48e4-aaae-d2bf1f39d7c4" };
    const a2 = { random: 0.23437049984603042, uuid: "214b103a-ca21-4e24-b2fa-eccec4cd768c" };
    const b0 = { random: 0.30038828955822516, uuid: "cbedea55-2a68-45f3-839b-eaa1ed8d605f" };
    const b1 = { random: 0.8015691305719365, uuid: "d780ff77-6666-43e2-8463-9c674f0ddb41" };
    const sys = await openSystem(randomSystem, { seed: 7n });
    try {
      await sys.restart("a");
      expect(await sys.observe()).toEqual({ a: a1, b: b0 });
      await sys.advance({ ms: 5 });
      await sys.restart("b");
      expect(await sys.observe()).toEqual({ a: a1, b: b1 });
      await sys.restart("a");
      expect(await sys.observe()).toEqual({ a: a2, b: b1 });
    } finally {
      await sys.close();
    }
  });
});

describe("openSystem() evict", () => {
  test("a result that names no list of connections is a protocol error", () => {
    expect(keptConns("h", { kept: ["c/0"] })).toEqual(["c/0"]);
    for (const result of [null, {}, [["c/0"]], { kept: "c/0" }, { kept: ["c/0", 1] }, { kept: [], more: 1 }]) {
      expect(() => keptConns("h", result)).toThrow('host "h" protocol: the result of `evict` must be { kept: string[] }, got ');
    }
  });

  test("keeps a connection the host names, with a message held on its way", async () => {
    const sys = await openSystem(path.join(import.meta.dir, "fixtures/evict.system.ts"), { seed: 7n });
    try {
      await sys.hold("do:Room/a", "worker");
      await sys.act("client", "one");
      await sys.evict("do:Room/a");
      await sys.evict("do:Room/a");
      await sys.release("do:Room/a", "worker");
      await sys.act("client", "two");
      expect(await sys.observe<readonly string[]>("client")).toEqual(["one 1", "two 1"]);
    } finally {
      await sys.close();
    }
  });
});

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

describe("openSystem() WebSocket ping/pong", () => {
  const wsPingSystem = path.join(TEST_DIR, "fixtures/ws-ping.system.ts");
  type ServerSnap = { connected: boolean; pings: number; pongs: number };
  type ClientSnap = { opened: boolean; readyState: number };

  test("answers while the link is up, waits while held, and stops after a cut", async () => {
    const sys = await openSystem(wsPingSystem, { seed: 1n });
    try {
      await sys.act("client", "connect");
      expect(await sys.observe<ClientSnap>("client")).toMatchObject({ opened: true, readyState: 1 });
      expect(await sys.observe<ServerSnap>("server")).toMatchObject({
        connected: true,
        pings: 0,
        pongs: 0,
      });

      await sys.act("server", "ping");
      expect(await sys.observe<ServerSnap>("server")).toMatchObject({ pongs: 1, pings: 0 });

      await sys.hold("server", "client");
      await sys.act("server", "ping");
      expect(await sys.observe<ServerSnap>("server")).toMatchObject({ pongs: 1, pings: 0 });
      await sys.release("server", "client");
      expect(await sys.observe<ServerSnap>("server")).toMatchObject({ pongs: 2, pings: 0 });

      await sys.cut("server", "client");
      await sys.act("server", "ping");
      expect(await sys.observe<ServerSnap>("server")).toMatchObject({ pongs: 2, pings: 0 });
      expect(await sys.observe<ClientSnap>("client")).toMatchObject({ readyState: 3 });
    } finally {
      await sys.close();
    }
  });

  test("a ping queued while held is dropped when the link is cut", async () => {
    const sys = await openSystem(wsPingSystem, { seed: 1n });
    try {
      await sys.act("client", "connect");
      expect(await sys.observe<ServerSnap>("server")).toMatchObject({ connected: true, pongs: 0 });
      await sys.hold("server", "client");
      await sys.act("server", "ping");
      expect(await sys.observe<ServerSnap>("server")).toMatchObject({ pongs: 0 });
      await sys.cut("server", "client");
      await sys.release("server", "client");
      expect(await sys.observe<ServerSnap>("server")).toMatchObject({ pongs: 0 });
    } finally {
      await sys.close();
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

describe("openSystem() replays a streamed fake-service step as tear test delivers it", () => {
  const sseSystem = path.join(import.meta.dir, "fixtures/sse.system.ts");
  const FRAME = 'data: {"delta":"Hel"}\n\n';

  test("the app reads the SSE frame, not its chunk framing, from an exported raw send step", async () => {
    const sys = await openSystem(sseSystem, { seed: 1n });
    try {
      await sys.act("app", "ask");
      // The steps `tear export` writes for a failing streamed step: a de-chunked head, then the
      // failing step's raw part through `sys.act`.
      await sys.service("llm").head("POST", "/v1/chat", {
        status: 200,
        headers: { "content-type": "text/event-stream", "transfer-encoding": "chunked" },
      });
      const part = reply.sseJson({ delta: "Hel" });
      expect(part).toEqual({ kind: "send", text: '17\r\ndata: {"delta":"Hel"}\n\n\r\n' });
      await sys.act("llm", { call: "llm#1", part });
      await sys.act("llm", { call: "llm#1", part: reply.end() });
      expect(await sys.observe<{ text: string; done: boolean }>("app")).toEqual({ text: FRAME, done: true });
    } finally {
      await sys.close();
    }
  });

  test("a body sent with sys.service().send() after a chunked head reaches the app as given", async () => {
    // `tear export` writes each successful streamed step this way: the head keeps
    // `transfer-encoding: chunked`, and the chunk is the de-chunked body.
    const sys = await openSystem(sseSystem, { seed: 1n });
    try {
      await sys.act("app", "ask");
      await sys.service("llm").head("POST", "/v1/chat", {
        status: 200,
        headers: { "content-type": "text/event-stream", "transfer-encoding": "chunked" },
      });
      await sys.service("llm").send("POST", "/v1/chat", FRAME);
      await sys.service("llm").send("POST", "/v1/chat", new TextEncoder().encode("3\r\nabc\r\n"));
      await sys.service("llm").end("POST", "/v1/chat");
      expect(await sys.observe<{ text: string; done: boolean }>("app")).toEqual({ text: FRAME + "3\r\nabc\r\n", done: true });
    } finally {
      await sys.close();
    }
  });
});

describe("openSystem() replays a streamed step through a test's own act", () => {
  const replySystem = path.join(import.meta.dir, "fixtures/reply-act.system.ts");
  const chunked = { kind: "head", status: 200, headers: { "transfer-encoding": "chunked", constructor: "a" } } as const;

  test("act gets only documented reply parts, and the app gets every byte and header", async () => {
    const sys = await openSystem(replySystem, { seed: 1n });
    try {
      await sys.act("app", "ask");
      const llm = sys.service("llm");
      const deliver = (...frames: Parameters<typeof llm.deliver>[2]) => llm.deliver("GET", "/v1/chat", frames);
      // Two sends buffer the head, and the third ends inside a chunk.
      await deliver({ kind: "partial", body: "HTTP/1.1 200 OK\r\nTransfer-" });
      await deliver({ kind: "partial", body: "Encoding: chunked\r" });
      await deliver(chunked, { kind: "partial", body: "5\r\nhe" });
      await deliver({ kind: "partial", body: "ll" });
      await deliver({ kind: "chunk", body: "hello" }, { kind: "partial", body: "2\r\n" });
      await deliver({ kind: "partial", body: new Uint8Array([0xc3]) });
      await sys.act("llm", { call: "llm#1", part: { kind: "send", bytes: [0xa9, 13, 10] } });
      await llm.send("GET", "/v1/chat", "1\r\n!\r\n");
      await llm.end("GET", "/v1/chat");
      expect(await sys.observe<object>("app")).toEqual({
        headers: { "transfer-encoding": "chunked", constructor: "a" },
        text: "hello\u00e91\r\n!\r\n",
      });
    } finally {
      await sys.close();
    }
  });

  test("a body that isn't chunked is sent as it is", async () => {
    const sys = await openSystem(replySystem, { seed: 1n });
    try {
      await sys.act("app", "ask");
      const llm = sys.service("llm");
      await llm.head("GET", "/v1/chat", { headers: { "content-type": "text/plain" } });
      await llm.send("GET", "/v1/chat", "5\r\nhello\r\n");
      await llm.end("GET", "/v1/chat");
      expect(await sys.observe<object>("app")).toEqual({ headers: { "content-type": "text/plain" }, text: "5\r\nhello\r\n" });
    } finally {
      await sys.close();
    }
  });
});

describe("openSystem()'s world has the seed and collect, as in tear test", () => {
  const collectSystem = path.join(import.meta.dir, "fixtures/collect.system.ts");
  type Label = readonly [tag: string, category?: string];

  /** Runs one step whose `at` hook collects `labels`, and gives its failure's message. */
  async function step(at: "act" | "reply" | "check", labels: readonly Label[], seed: bigint | number = 7n): Promise<string | null> {
    const sys = await openSystem(collectSystem, { seed });
    try {
      await sys.act("app", { at, labels, seed: String(seed) });
      return null;
    } catch (err) {
      return (err as Error).message;
    } finally {
      await sys.close();
    }
  }

  test("check collects labels, and a repeated one counts once towards the limit of 64", async () => {
    expect(await step("check", [["ran"], ["ran", "phase"]])).toBeNull();
    const tags = Array.from({ length: 64 }, (_, i): Label => [`t${i}`]);
    expect(await step("check", [...tags, ...tags, ["t0", "events"]])).toBeNull();
    expect(await step("check", [...tags, ["t0", "phase"]])).toBe("collect: more than 64 labels in one check");
  });

  test("each check starts with no labels", async () => {
    const sys = await openSystem(collectSystem, { seed: 7n });
    try {
      for (const run of ["a", "b"]) {
        const labels = Array.from({ length: 64 }, (_, i): Label => [run + i]);
        await sys.act("app", { at: "check", labels, seed: "7" });
      }
    } finally {
      await sys.close();
    }
  });

  test("a label tear test refuses fails the step with the same message", async () => {
    expect(await step("check", [[""]])).toBe("collect: tag must be a non-empty string up to 1024 bytes");
    expect(await step("check", [["ran", ""]])).toBe("collect: category must be a non-empty string up to 256 bytes");
  });

  test("collect outside check fails the step", async () => {
    expect(await step("act", [["ran"]])).toBe("collect is only available in check");
    expect(await step("reply", [["ran"]])).toBe("collect is only available in check");
  });

  test("act, reply and check read the run's seed as a bigint", async () => {
    expect(await step("check", [], 12905205531164239171n)).toBeNull();
    expect(await step("check", [], 6)).toBeNull();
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
