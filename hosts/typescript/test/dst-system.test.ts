import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DstController,
  type DstSystemSession,
  TEAR_MODE,
  TestFailure,
  fnv1a64,
  openSystem,
  resolvePlaywrightBrowsersPath,
} from "../src/dst/index.ts";
import { safeDirName, virtualPidForHost } from "../src/dst/system.ts";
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
import { reply, type ReplyPart, type ServicePart, streamHead } from "@tear/mbt";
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
  /** A switch with one open call, `llm#1`, from host `server` to fake service `llm`. */
  function openCall(): ReplaySwitch {
    const sw = new ReplaySwitch({
      hosts: [{ name: "server", nodes: ["server"] }],
      services: ["llm"],
      links: { server: ["llm"] },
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

  test("a chunked head given as its own part (what a sys.service().head() step sends) de-chunks the raw send after it", () => {
    // An earlier `tear export` wrote a failing streamed step as `sys.act(service, { call, part })`
    // with the raw part, after a `sys.service(..).head(..)` step that declared the stream chunked.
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

  test("a head split across sends reaches the app once it is whole, and a bad one fails", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", { kind: "send", text: "HTTP/1.1 200 OK\r\nX-A" });
    expect(appReceives(sw)).toEqual([]);
    sw.replyService("llm", "llm#1", { kind: "send", text: ": 1\r\n\r\nabc" });
    expect(appReceives(sw)).toEqual(streamed(200, "abc"));
    expect(() => openCall().replyService("llm", "llm#1", { kind: "send", text: "nope\r\n\r\n" })).toThrow('llm#1: bad status line "nope"');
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

  test("a chunk size is read as the fabric reads it: hex, an optional '+', and an extension after ';'", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.sseHead());
    sw.replyService("llm", "llm#1", { kind: "send", text: "+3\r\nabc\r\nA;ext=1\r\n0123456789\r\n" });
    expect(appReceives(sw)).toEqual(streamed(200, "abc0123456789"));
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

  test("a chunk size line that isn't UTF-8 is refused, even when the bad byte is in its extension", () => {
    const sw = openCall();
    sw.replyService("llm", "llm#1", reply.sseHead());
    const bytes = Buffer.from([0x31, 0x3b, 0xff, 0x0d, 0x0a, 0x61, 0x0d, 0x0a]).toString("base64"); // "1;\xff\r\na\r\n"
    expect(() => sw.replyService("llm", "llm#1", { kind: "send", bytes })).toThrow(/llm#1.*chunk size/);
    expect(appReceives(sw)).toEqual([{ kind: "response", status: 200, body: undefined, stream: true }]);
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
    // An earlier `tear export` wrote each successful streamed step this way: the head keeps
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

describe("openSystem() gives the test's act the reply parts tear test gives it", () => {
  const file = path.join(import.meta.dir, "fixtures/sse-parts.system.ts");
  const text = (part: ReplyPart) => (part as { text: string }).text;
  const chunked = { "cache-control": "no-cache", connection: "close", "content-type": "text/event-stream", "transfer-encoding": "chunked" };
  const RAW_HEAD = "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n\r\n";
  type Llm = ReturnType<DstSystemSession["service"]>;
  type Step = (llm: Llm) => Promise<void>;
  const at = ["POST", "/v1/chat"] as const;
  const end: Step = (llm) => llm.end(...at);

  /** What `act` got from `reply()` steps with these parts, and what the app got for them. */
  async function replies(given: readonly ServicePart[]) {
    const seen = (await import(file)) as { parts: ServicePart[]; steps: number[]; heads: unknown[] };
    for (const list of [seen.parts, seen.steps, seen.heads]) list.length = 0;
    const sys = await openSystem(file, { seed: 1n });
    try {
      await sys.act("app", "ask");
      for (const part of given) await sys.service("llm").reply(...at, part);
      const app = await sys.observe<{ text: string; done: boolean }>("app");
      return { parts: [...seen.parts], steps: [...seen.steps], heads: [...seen.heads], app };
    } finally {
      await sys.close();
    }
  }

  test("reply() passes on a plain response, and the app gets the headers tear test sends with it", async () => {
    const spec = { status: 418, json: { a: 1 }, headers: { "X-B": "1", "Content-Length": "99" } };
    expect(await replies([spec])).toEqual({
      parts: [spec],
      steps: [2],
      heads: [{ connection: "close", "content-length": "7", "content-type": "application/json", "x-b": "1" }],
      app: { text: '{"a":1}', done: true },
    });
  });

  test("reply() passes on a whole response part, as text or as bytes", async () => {
    const bytes = [...Buffer.from("HTTP/1.1 200 OK\r\nX-B: 1\r\n\r\n"), 0xff, 0x61];
    for (const [part, body] of [[reply.json(404, { e: [1, null] }), '{"e":[1,null]}'], [{ kind: "respond", bytes }, "\uFFFDa"]] as const) {
      const got = await replies([part as ReplyPart]);
      expect(got.parts).toEqual([part as ReplyPart]);
      expect(got.app).toEqual({ text: body, done: true });
    }
  });

  test("every part of a stream is a step of its own, also one that ends inside the head or a chunk", async () => {
    const given: ReplyPart[] = [
      { kind: "send", text: "HTTP/1.1 200 OK\r\nTransfer-Enc" },
      { kind: "send", text: "oding: chunked\r\n\r\n3\r\na" },
      { kind: "send", text: "bc\r\n1\r\nd\r\n" },
      { kind: "end" },
    ];
    expect(await replies(given)).toEqual({
      parts: given,
      steps: [2, 3, 4, 5],
      heads: [{ "transfer-encoding": "chunked" }],
      app: { text: "abcd", done: true },
    });
  });

  // Each step as an earlier `tear export` wrote it, and the part the recorded run gave `act` for it.
  const cases: { name: string; steps: [Step, ReplyPart][]; app: string }[] = [
    {
      name: "an SSE stream",
      steps: [
        [(llm) => llm.head(...at, { status: 200, headers: chunked }), reply.sseHead()],
        [(llm) => llm.send(...at, 'data: {"d":"é"}\n\n'), reply.sseJson({ d: "é" })],
        [end, reply.end()],
      ],
      app: 'data: {"d":"é"}\n\n',
    },
    {
      name: "an ndjson stream",
      steps: [
        [(llm) => llm.head(...at, { status: 200, headers: { connection: "close", "content-type": "application/x-ndjson", "transfer-encoding": "chunked" } }), reply.ndjsonHead()],
        [(llm) => llm.send(...at, '{"n":1}\n'), reply.ndjson({ n: 1 })],
        [end, reply.end()],
      ],
      app: '{"n":1}\n',
    },
    {
      name: "a head and an event in one part, then an event and the last chunk",
      steps: [
        [
          (llm) => llm.deliver(...at, [{ kind: "head", status: 200, headers: chunked }, { kind: "chunk", body: "data: 1\n\n" }]),
          { kind: "send", text: text(reply.sseHead()) + text(reply.sseJson(1)) },
        ],
        [
          (llm) => llm.deliver(...at, [{ kind: "chunk", body: "data: 2\n\n" }, { kind: "end" }]),
          { kind: "send", text: text(reply.sseJson(2)) + "0\r\n\r\n" },
        ],
      ],
      app: "data: 1\n\ndata: 2\n\n",
    },
    {
      name: "a chunk that isn't UTF-8",
      steps: [
        [(llm) => llm.head(...at, { status: 200, headers: chunked }), reply.sseHead()],
        [(llm) => llm.send(...at, new Uint8Array([0xff, 0x61])), { kind: "send", bytes: [0x32, 13, 10, 0xff, 0x61, 13, 10] }],
        [end, reply.end()],
      ],
      app: "\uFFFDa",
    },
    {
      name: "a body that isn't chunked",
      steps: [
        [(llm) => llm.head(...at, { status: 200, headers: { "content-type": "text/plain" } }), { kind: "send", text: RAW_HEAD }],
        [(llm) => llm.send(...at, "3\r\nabc\r\n"), { kind: "send", text: "3\r\nabc\r\n" }],
        [end, reply.end()],
      ],
      app: "3\r\nabc\r\n",
    },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const { parts } = (await import(file)) as { parts: ReplyPart[] };
      parts.length = 0;
      const sys = await openSystem(file, { seed: 1n });
      try {
        await sys.act("app", "ask");
        for (const [step] of c.steps) await step(sys.service("llm"));
        expect(parts).toEqual(c.steps.map(([, part]) => part));
        // `act` passed on a copy of each part, and the app still got the body.
        expect(await sys.observe<{ text: string; done: boolean }>("app")).toEqual({ text: c.app, done: true });
      } finally {
        await sys.close();
      }
    });
  }

  test("deliver() can still cut a stream after a chunk, which no single part can", async () => {
    const sys = await openSystem(file, { seed: 1n });
    try {
      await sys.act("app", "ask");
      await sys.service("llm").deliver(...at, [{ kind: "head", status: 200, headers: chunked }, { kind: "chunk", body: "x" }, { kind: "cut" }]);
      const { text: got, done } = await sys.observe<{ text: string; done: boolean }>("app");
      expect(done).toBe(true);
      expect(got).toStartWith("error: ");
    } finally {
      await sys.close();
    }
  });

  test("a head has the status line streamHead() writes", () => {
    const sw = new ReplaySwitch({ hosts: [], services: ["llm"], links: {}, epochNs: 0n, horizonNs: 0n });
    for (let status = 200; status < 600; status++) {
      const headers = { "transfer-encoding": "chunked", connection: "close" };
      expect(sw.sendPart("llm#1", [{ kind: "head", status, headers }])).toEqual({ kind: "send", text: streamHead(status) });
    }
  });
});
