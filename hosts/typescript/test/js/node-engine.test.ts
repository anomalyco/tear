/**
 * `js({ engine: "node" })`: host processes on real Node.js (`node`, or `TEAR_NODE`), started the
 * way tear starts them (`--import @tear/host/node-loader`, then the preloads). Node's own APIs go
 * through tear as Bun's do, an app's modules (and what they import) load afresh each trial unless
 * it keeps them, and an installed package's TypeScript under a real `node_modules` loads.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { effectHost } from "../../src/effect/index.ts";
import { CLOSING, OPEN } from "../../src/js/ws.ts";
import type { Message, SystemReply, TearEffectLayers } from "../../src/system/index.ts";
import { HANDSHAKES, type realHandshakes } from "./fixtures/node/ws-protocols.ts";
import { SUBCLASS_LOG, WS_SUBCLASS_LOG } from "./fixtures/node/ws-subclass.ts";
import { NODE, NODE_IMPORTS, T, URLS, json, msg, nodeImports, spawnNodeHost } from "./helpers.ts";

const FIX = join(import.meta.dir, "fixtures", "node");
const SHELL_URLS = { ...URLS, shell: "http://shell.tear.test" };
const scratch = mkdtempSync(join(tmpdir(), "tear-node-engine-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Okay = Extract<SystemReply, { ok: true }> & { result?: unknown };

function okay(r: SystemReply): Okay {
  if (!r.ok) throw new Error(`${r.error.kind}: ${r.error.message}`);
  return r as Okay;
}

/** A Node host process for one node, `solo`, with the usual requests. */
function nodeHost(file: string, args: string[] = [], cwd?: string, imports?: string[]) {
  const h = spawnNodeHost(file, args, cwd, imports);
  let seq = 0n;
  const dataDir = mkdtempSync(join(scratch, "data-"));
  return {
    ...h,
    open: (seed = 1n) => h.send({ op: "open", seed, nowNs: T, nodes: ["solo"], urls: SHELL_URLS, dataDir, bug: null, restart: false }),
    act: (action: unknown) => h.send({ op: "act", node: "solo", nowNs: T, action, schedules: {} }),
    deliver: (m: Message) => h.send({ op: "turn", node: "solo", nowNs: T, deliver: { ...m, seq: ++seq } as never, schedules: {} }),
    timers: (nowNs: bigint) => h.send({ op: "turn", node: "solo", nowNs, timers: true, schedules: {} }),
    settle: () => h.send({ op: "settle", node: "solo", nowNs: T }),
    close: () => h.send({ op: "close" }),
  };
}

const probes = () => nodeHost(join(FIX, "probe-host.ts"));

describe("a js({ engine: \"node\" }) host process", () => {
  test("runs on Node, not Bun, with the virtual pid", async () => {
    const h = probes();
    okay(await h.open());
    const seen = okay(await h.act({ probe: "engine" })).result as { node: string; bun: string; release: string; pid: number };
    expect(seen.release).toBe("node");
    expect(seen.bun).toBe("undefined");
    expect(seen.node).toMatch(/^\d+\.\d+\.\d+$/);
    expect(seen.pid).not.toBe(process.pid);
    okay(await h.close());
    expect(await h.exit()).toBe(0);
    expect(await h.stderr).toBe("");
  });

  test("node:crypto's randomUUID is the seed's, trial after trial", async () => {
    const h = probes();
    const draw = async (seed: bigint) => {
      okay(await h.open(seed));
      const ids = okay(await h.act({ probe: "uuid" })).result as string[];
      okay(await h.close());
      return ids;
    };
    const [a, b, c] = [await draw(5n), await draw(5n), await draw(6n)];
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(a[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    await h.exit();
  });

  test("node:http.createServer().listen() answers inbound requests, every Set-Cookie kept", async () => {
    const h = probes();
    okay(await h.open());
    const r = okay(await h.deliver({ conn: "c1", from: "client", to: "solo", kind: "request", method: "GET", url: "http://solo.tear.test/hi", headers: {}, body: null }));
    const res = r.out.find((m) => m.kind === "response") as Message & { status: number; headers: Record<string, string | string[]>; body: { text: string } };
    expect(res.status).toBe(200);
    expect(res.headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(res.body.text).toBe("hello /hi");
    okay(await h.close());
    await h.exit();
  });

  test("node:http takes another realm's Uint8Array, and refuses other buffers before the head goes out but an encoding after it, as real Node does", async () => {
    const h = probes();
    okay(await h.open());
    const get = (path: string) => h.deliver({ conn: path, from: "client", to: "solo", kind: "request", method: "GET", url: `http://solo.tear.test/${path}`, headers: {}, body: null });
    expect(okay(await get("foreign")).out).toMatchObject([{ kind: "response", status: 500, body: { text: "4" } }]);
    expect(okay(await get("encoding")).out).toMatchObject([{ kind: "response", status: 200, body: { text: "ERR_UNKNOWN_ENCODING, headersSent true" } }]);
    const sent = okay(await h.act({ probe: "http foreign" }));
    expect(sent.result).toBe("ERR_INVALID_ARG_TYPE");
    expect(sent.out).toMatchObject([{ kind: "request", body: { text: "4" } }]);
    okay(await h.close());
    await h.exit();
  });

  test("timer callbacks and AbortSignal.timeout's listeners run in the async context the timer was set in", async () => {
    const h = probes();
    okay(await h.open());
    okay(await h.act({ probe: "async context" }));
    okay(await h.timers(T + 5_000_000n));
    // As on real Node, the abort listener gets the context the signal was made in, not its own.
    expect(json(okay(await h.send({ op: "settle", node: "solo", nowNs: T + 5_000_000n })).result)).toEqual([["immediate", "set"], ["timeout", "set"], ["abort", "made"], ["after abort", "made"]]);
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  test("a MessagePort's listeners run in the async context its channel was made in", async () => {
    const h = probes();
    okay(await h.open());
    // As on real Node: not the context they were added in, nor the one the message was posted in.
    expect(json(okay(await h.act({ probe: "port context" })).result)).toEqual([
      ["port1", "made"],
      ["made in none", null],
      ["port2", "made"],
      ["after port2", "made"],
      ["port2", "made"],
      ["after port2", "made"],
    ]);
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  test("transferring a stream through a MessagePort fails the node: its chunks would arrive in no fixed order", async () => {
    const h = probes();
    okay(await h.open());
    const r = await h.act({ probe: "stream transfer" });
    expect(r.ok ? r : [r.error.kind, r.error.message]).toEqual(["unhooked-traffic", expect.stringContaining("MessagePort.postMessage() to a transferred ReadableStream")]);
    await h.close();
    await h.exit();
  });

  test("node:fs and node:fs/promises are local I/O, util.promisify(fs.read) included", async () => {
    const h = probes();
    okay(await h.open());
    expect(okay(await h.act({ probe: "fs" })).result).toEqual({ viaPromises: "kept", viaCallback: "kept", bytesRead: 4, exists: true });
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  test("--schedule holds fs.openAsBlob and its blobs' reads, and picks their order", async () => {
    const h = probes();
    const orders = new Set<string>();
    for (let seed = 1n; seed <= 12n; seed++) {
      okay(await h.open());
      const r = okay(await h.send({ op: "act", node: "solo", nowNs: T, action: { probe: "blob reads" }, schedules: { runtime: { strategy: "random", seed } } }));
      expect([...(r.result as string[])].sort()).toEqual(["file: kept", "made: kept!", "slice: ept"]);
      orders.add(String(r.result));
      const labels = Object.values(r.decisions["runtime"]!.labels ?? {});
      for (const op of ["fs.openAsBlob", "fs.openAsBlob.text"]) expect(labels.filter((l) => l.startsWith(`${op}:note.txt@probe-app.ts:`)).length).toBeGreaterThan(1);
      okay(await h.close());
    }
    expect(orders.size).toBeGreaterThan(1);
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  test("fs.openAsBlob checks the file when it's called, as on real Node, under --schedule too", async () => {
    const h = probes();
    for (const schedules of [{}, { runtime: { strategy: "random" as const, seed: 1n } }]) {
      okay(await h.open());
      const r = okay(await h.send({ op: "act", node: "solo", nowNs: T, action: { probe: "blob open" }, schedules }));
      expect(r.result).toEqual({ missing: "threw", changed: "NotReadableError" });
      okay(await h.close());
    }
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  test("--schedule keeps each port's messages and the immediates in order", async () => {
    const h = probes();
    const orders = new Set<string>();
    for (let seed = 1n; seed <= 50n; seed++) {
      okay(await h.open());
      const r = okay(await h.send({ op: "act", node: "solo", nowNs: T, action: { probe: "fifo" }, schedules: { runtime: { strategy: "random", seed } } }));
      const got = r.result as string[];
      expect(got.filter((s) => s.startsWith("p"))).toEqual(["p1", "p2", "p3"]);
      expect(got.filter((s) => s.startsWith("i"))).toEqual(["i1", "i2", "i3"]);
      orders.add(got.join(" "));
      okay(await h.close());
    }
    expect(orders.size).toBeGreaterThan(1);
    await h.exit();
    expect(await h.stderr).toBe("");
  }, 60_000);

  test("fetch with a ReadableStream body (duplex: \"half\") goes out through the switch", async () => {
    const h = probes();
    okay(await h.open());
    const r = okay(await h.act({ probe: "fetch stream" }));
    const req = r.out.find((m) => m.kind === "request") as Message & { method: string; url: string; body: { text: string } };
    expect([req.method, req.url, req.body.text]).toEqual(["POST", "http://server.tear.test/upload", "streamed body"]);
    okay(await h.deliver({ conn: req.conn, from: "server", to: "solo", kind: "response", status: 201, headers: {}, body: { text: "stored" } }));
    expect(json(okay(await h.settle()).result)).toEqual([["fetched", 201, "stored"]]);
    okay(await h.close());
    await h.exit();
  });

  test("ws, imported as ESM (named and default) and required, is tear's", async () => {
    const h = probes();
    okay(await h.open());
    const r = okay(await h.act({ probe: "ws" }));
    expect(r.result).toEqual({ esmNamed: "function", esmDefault: true, cjs: true, cjsServer: true });
    expect(r.out.map((m) => `${m.kind} ${m.to} ${(m as { url?: string }).url}`)).toEqual(["ws-open server ws://server.tear.test/live"]);
    okay(await h.close());
    await h.exit();
  });

  test("global WebSocket on Node defaults to blob (matching real Node) and supports arraybuffer/nodebuffer", async () => {
    const native = Bun.spawnSync({
      cmd: [
        NODE,
        "-e",
        [
          'const http = require("node:http");',
          'const crypto = require("node:crypto");',
          "const srv = http.createServer();",
          'srv.on("upgrade", (req, sock) => {',
          '  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");',
          '  sock.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");',
          "  sock.write(Buffer.from([0x82, 0x02, 7, 8]));",
          "});",
          'srv.listen(0, "127.0.0.1", () => {',
          '  const ws = new WebSocket("ws://127.0.0.1:" + srv.address().port + "/bin");',
          "  const initialBinaryType = ws.binaryType;",
          '  let earlyError = "";',
          '  try { ws.send("early"); } catch (err) { earlyError = `${err instanceof DOMException}:${err.name}:${err.message}`; }',
          '  ws.addEventListener("message", async (ev) => {',
          "    const isBlob = ev.data instanceof Blob;",
          "    const bytes = isBlob ? [...new Uint8Array(await ev.data.arrayBuffer())] : [];",
          "    console.log(JSON.stringify({ initialBinaryType, earlyError, isBlob, bytes }));",
          "    process.exit(0);",
          "  });",
          "});",
        ].join("\n"),
      ],
      timeout: 4_000,
    });
    if (!native.success) throw new Error(`Native Node WebSocket probe failed (${native.exitCode}): ${native.stderr.toString()}`);
    const realNode = JSON.parse(native.stdout.toString()) as {
      initialBinaryType: string;
      earlyError: string;
      isBlob: boolean;
      bytes: number[];
    };

    expect(realNode).toEqual({
      initialBinaryType: "blob",
      earlyError: "true:InvalidStateError:Sent before connected.",
      isBlob: true,
      bytes: [7, 8],
    });

    const h = probes();
    okay(await h.open());
    const init = okay(await h.act({ probe: "ws global" }));
    expect(init.result).toEqual({
      initialBinaryType: realNode.initialBinaryType,
      earlyError: realNode.earlyError,
      isWebSocket: true,
    });
    const openMsg = init.out[0] as Message;
    okay(await h.deliver({ conn: openMsg.conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }));
    okay(await h.deliver({ conn: openMsg.conn, from: "server", to: "solo", kind: "ws-message", body: { text: "hello" } }));
    okay(await h.deliver({ conn: openMsg.conn, from: "server", to: "solo", kind: "ws-message", body: { bytes: Buffer.from([7, 8]).toString("base64") } }));
    expect(okay(await h.settle()).result).toEqual([
      ["text", "hello"],
      ["blob", [7, 8]],
    ]);

    const h2 = probes();
    okay(await h2.open());
    const m = okay(await h2.act({ probe: "ws global mode" }));
    const [abOpen, bufOpen] = m.out as [Message, Message];
    const abReply = okay(await h2.deliver({ conn: abOpen.conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }));
    const bufReply = okay(await h2.deliver({ conn: bufOpen.conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }));
    expect(json(abReply.out)).toEqual([
      { conn: abOpen.conn, from: "solo", to: "server", kind: "ws-message", body: { text: "hi" } },
      { conn: abOpen.conn, from: "solo", to: "server", kind: "ws-message", body: { bytes: Buffer.from([1, 2]).toString("base64") } },
      { conn: abOpen.conn, from: "solo", to: "server", kind: "ws-message", body: { bytes: Buffer.from([3, 4]).toString("base64") } },
      { conn: abOpen.conn, from: "solo", to: "server", kind: "ws-message", body: { bytes: Buffer.from([5]).toString("base64") } },
    ]);
    expect(bufReply.out).toHaveLength(4);
    okay(await h2.deliver({ conn: abOpen.conn, from: "server", to: "solo", kind: "ws-message", body: { bytes: Buffer.from([11, 12]).toString("base64") } }));
    okay(await h2.deliver({ conn: bufOpen.conn, from: "server", to: "solo", kind: "ws-message", body: { bytes: Buffer.from([13, 14]).toString("base64") } }));
    expect(okay(await h2.settle()).result).toEqual([
      ["ab:recv", "arraybuffer", [11, 12]],
      ["buf:recv", "buffer", [13, 14]],
    ]);

    okay(await h.close());
    okay(await h2.close());
    await h.exit();
    await h2.exit();
  });

  test("the global WebSocket's error event is Node's own, however the connection failed", async () => {
    const native = Bun.spawnSync({
      cmd: [
        NODE,
        "--no-warnings",
        "--input-type=module",
        "-e",
        `
          import { createHash } from "node:crypto";
          import { createServer } from "node:net";
          import { closeConnecting, logFailure } from ${JSON.stringify(pathToFileURL(join(FIX, "ws-failure.ts")).href)};
          const log = [];
          const server = createServer((sock) => {
            sock.on("error", () => {});
            let head = "";
            const onData = (chunk) => {
              head += chunk.toString("latin1");
              if (!head.includes("\\r\\n\\r\\n")) return;
              sock.off("data", onData);
              const [, path, key] = /^GET .(\\w+)[^]*sec-websocket-key: (\\S+)/i.exec(head);
              if (path === "response") sock.end("HTTP/1.1 403 Forbidden\\r\\ncontent-length: 0\\r\\n\\r\\n");
              if (path === "cut") sock.end();
              if (path !== "lost") return;
              const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
              sock.end("HTTP/1.1 101 Switching Protocols\\r\\nupgrade: websocket\\r\\nconnection: Upgrade\\r\\nsec-websocket-accept: " + accept + "\\r\\n\\r\\n");
            };
            sock.on("data", onData);
          });
          const listen = () => new Promise((done) => server.listen(0, "127.0.0.1", () => done("ws://127.0.0.1:" + server.address().port)));
          const run = (what, socket) => new Promise((done) => {
            logFailure(what, socket, log);
            if (what === "closed") {
              closeConnecting(what, socket, log);
              setImmediate(done);
            } else socket.addEventListener("close", done);
          });
          const url = await listen();
          for (const what of ["response", "cut", "lost", "closed"]) await run(what, new WebSocket(url + "/" + what));
          await new Promise((done) => server.close(done));
          await run("refused", new WebSocket(url));
          console.log(JSON.stringify(log));
        `,
      ],
      timeout: 4_000,
    });
    if (!native.success) throw new Error(`Native Node WebSocket probe failed (${native.exitCode}): ${native.stderr.toString()}`);
    const log = JSON.parse(native.stdout.toString()) as unknown[][];
    const of = (what: string, from: unknown[]) => (from as unknown[][]).filter(([w]) => w === what);

    const h = probes();
    okay(await h.open());
    const conns = okay(await h.act({ probe: "ws failures" })).out.map((m) => m.conn);
    const from = { from: "server", to: "solo" };
    okay(await h.deliver({ ...from, conn: conns[0]!, kind: "response", status: 403, headers: {}, body: { text: "" } }));
    okay(await h.deliver({ ...from, conn: conns[1]!, kind: "reset", reason: "cut" }));
    okay(await h.deliver({ ...from, conn: conns[2]!, kind: "reset", reason: "solo isn't serving", refused: true }));
    okay(await h.deliver({ ...from, conn: conns[3]!, kind: "ws-accept", protocol: null }));
    okay(await h.deliver({ ...from, conn: conns[3]!, kind: "reset", reason: "cut" }));
    const seen = json(okay(await h.settle()).result) as unknown[];
    for (const what of ["response", "cut", "refused", "lost", "closed"]) {
      expect(of(what, seen)).toEqual(of(what, log));
      const first = [true, true, 2];
      const listener = what === "lost" ? [true, false, 0] : first; // behind a handler
      // Node 24 and 26 give the same event for each, with an error that says nothing.
      expect(of(what, seen)).toEqual([
        ...(what === "lost" ? [[what, "onopen", first], [what, "open", listener], [what, "onerror", first]] : []),
        [
          what,
          "ErrorEvent",
          2,
          "[object ErrorEvent]",
          expect.anything(),
          [],
          true,
          { message: "", filename: "", lineno: 0, colno: 0 },
          { message: "", filename: "", lineno: 0, colno: 0, error: "undefined" },
          [5, 0, -1, 5, 2147483648, 4294967295, 0].map((n) => [n, n]), // unlike on Bun, -1 stays -1
          ["TypeError", "TypeError", "TypeError"],
          [true, "TypeError", expect.arrayContaining(["message"])],
          3,
          listener,
        ],
        ...(what === "lost" ? [[what, "onclose", first]] : []),
        [what, 1006, "", false, listener],
        // Node gives both events inside close(), and ends at CLOSING.
        ...(what === "closed" ? [[what, "closed", 2], [what, "microtask", 2], [what, "immediate", 2]] : []),
      ]);
    }
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  test("the global WebSocket reads its protocols and checks the server's answer as real Node does", async () => {
    const script = `
      import { realHandshakes } from ${JSON.stringify(pathToFileURL(join(FIX, "ws-protocols.ts")).href)};
      console.log(JSON.stringify(await realHandshakes()));
      process.exit(0);
    `;
    const native = Bun.spawnSync({ cmd: [NODE, "--no-warnings", "--input-type=module", "-e", script], timeout: 4_000 });
    if (!native.success) throw new Error(`Native Node WebSocket probe failed (${native.exitCode}): ${native.stderr.toString()}`);
    const real = JSON.parse(native.stdout.toString()) as Awaited<ReturnType<typeof realHandshakes>>;

    const h = probes();
    okay(await h.open());
    const opens = okay(await h.act({ probe: "ws handshakes" })).out as Extract<Message, { kind: "ws-open" }>[];
    const asked: Record<string, string> = {};
    for (const { conn, url, protocols } of opens) {
      const i = Number(new URL(url).pathname.slice(1));
      asked[i] = protocols.join(", ");
      okay(await h.deliver({ conn, from: "server", to: "solo", kind: "ws-accept", protocol: HANDSHAKES[i]![1] ?? null }));
    }
    const logs = json(okay(await h.settle()).result) as unknown[][];
    for (const [i, [protocols]] of HANDSHAKES.entries()) {
      const label = `${i} ${protocols}`;
      expect({ label, asked: asked[i], log: logs[i] }).toEqual({ label, ...real[i] } as never);
    }
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  test("an app's subclass of the global WebSocket is its own class, and a socket, as on real Node", async () => {
    const h = probes();
    okay(await h.open());
    const [{ conn }] = okay(await h.act({ probe: "ws subclass" })).out as [Message];
    const from = { conn, from: "server", to: "solo" };
    okay(await h.deliver({ ...from, kind: "ws-accept", protocol: null }));
    okay(await h.deliver({ ...from, kind: "ws-message", body: { text: "sub hi" } }));
    okay(await h.deliver({ ...from, kind: "ws-close", code: 1000, reason: "bye" }));
    expect(json(okay(await h.settle()).result)).toEqual(SUBCLASS_LOG);
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  test("so is one of the ws package's, and a proxied class or socket still works", async () => {
    const h = probes();
    okay(await h.open());
    for (const { conn } of okay(await h.act({ probe: "ws package subclass" })).out) {
      const from = { conn, from: "server", to: "solo" };
      const [sent] = okay(await h.deliver({ ...from, kind: "ws-accept", protocol: null })).out as [Extract<Message, { kind: "ws-message" }>];
      const [closing] = okay(await h.deliver({ ...from, kind: "ws-message", body: sent.body })).out as [Extract<Message, { kind: "ws-close" }>];
      okay(await h.deliver({ ...from, kind: "ws-close", code: closing.code, reason: closing.reason }));
    }
    expect(json(okay(await h.settle()).result)).toEqual(WS_SUBCLASS_LOG);
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  // What ws 8.23.1 does over a real connection, on Node 22, 24 and 26.
  test("ws sends a detached Buffer as an empty frame, and throws for any other detached view or buffer", async () => {
    const h = probes();
    okay(await h.open());
    const { conn } = okay(await h.act({ probe: "ws buffers" })).out[0]!;
    const replies = [
      await h.deliver({ conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }),
      await h.deliver({ conn: "c/0", from: "c", to: "solo", kind: "ws-open", url: "ws://solo.tear.test/buffers", protocols: [] }),
    ];
    for (const r of replies) {
      const sent = okay(r).out.filter((m) => m.kind !== "ws-accept").map((m) => [m.kind, (m as { body?: unknown }).body]);
      expect(sent).toEqual([["ws-message", { bytes: "" }], ["ws-message", { text: "" }], ["ws-ping", { bytes: "" }], ["ws-pong", { bytes: "" }]]);
    }
    const each = [...Array(4).fill("sent"), ...Array(12).fill("TypeError")];
    expect(okay(await h.settle()).result).toEqual([...each, ...each]);
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  // What ws 8.23.4 and Node 22, 24 and 26 do over a real connection.
  test("a Blob goes out in its place, and what follows it waits until it's read, as in ws and Node", async () => {
    const h = probes();
    okay(await h.open());
    const opens = okay(await h.act({ probe: "ws blobs" })).out as Extract<Message, { kind: "ws-open" }>[];
    let logged = 0;
    /** What the node sent in a turn, and what the app logged. */
    const seen = async (r: SystemReply) => {
      const sent = okay(r).out.map((m) => {
        const { kind, body, code, reason } = m as { kind: string; body?: { text?: string; bytes?: string }; code?: number; reason?: string };
        if (body !== undefined) return `${kind} ${body.text ?? `<${Buffer.from(body.bytes!, "base64")}>`}`;
        return kind === "ws-close" || kind === "reset" ? `${kind} ${code ?? ""} ${reason}` : kind;
      });
      const log = (json(okay(await h.settle()).result) as unknown[][]).slice(logged);
      logged += log.length;
      return { sent, log };
    };
    /** Opens the connection the app made to `path`. */
    const accept = async (path: string) => {
      const { conn } = opens.find((m) => decodeURI(new URL(m.url).pathname) === `/${path}`)!;
      return seen(await h.deliver({ conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }));
    };
    const inOrder = ["ws-message <1>", "ws-message 2", "ws-ping <3>", "ws-message 4", "ws-pong <5>", "ws-close 4000 bye"];
    const callbacks = [
      ["state", 2],
      ["late", "WebSocket is not open: readyState 2 (CLOSING)"],
      ...["blob", "text", "ping", "blob as text", "pong"].map((what) => [what, "sent"]),
    ];
    expect(await accept("order")).toEqual({ sent: inOrder, log: callbacks });
    expect(await seen(await h.deliver({ conn: "c/0", from: "c", to: "solo", kind: "ws-open", url: "ws://solo.tear.test/blobs", protocols: [] }))).toEqual({
      sent: ["ws-accept", ...inOrder],
      log: callbacks,
    });
    const gone = "The socket was closed while the blob was being read";
    expect(await accept("terminated")).toEqual({ sent: ["reset  terminated"], log: [["blob", gone], ["text", gone], ["close", 1006]] });
    const unread = "The blob could not be read";
    expect(await accept("changed")).toEqual({ sent: ["reset  terminated"], log: [["file", unread], ["text", unread], ["error", unread], ["close", 1006]] });
    expect(await accept("too long")).toEqual({ sent: [], log: [["RangeError: The data size must not be greater than 125 bytes"]] });
    expect(await accept("slow terminated")).toEqual({ sent: ["reset  terminated"], log: [["slow", gone], ["queued", gone], ["close", 1006]] });
    const tooLong = "The data size must not be greater than 125 bytes";
    expect(await accept("liar ping")).toEqual({ sent: ["reset  terminated"], log: [["liar", tooLong], ["error", tooLong], ["close", 1006]] });
    expect(await accept("global")).toEqual({ sent: ["ws-message <1>", "ws-message 2"], log: [] });
    // Node writes the close frame ahead of a Blob it's still reading, so the peer never gets the rest.
    expect(await accept("global closed")).toEqual({ sent: ["ws-message 0", "ws-close 4000 bye"], log: [] });
    expect(await accept("global slow closed")).toEqual({ sent: ["ws-close 1000 bye"], log: [] });
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  // What ws 8.23.4 does over a real connection, on Node 22, 24 and 26.
  test("nothing goes out after a Blob that can't be read, whatever its callbacks and error listeners do, as in ws", async () => {
    const h = probes();
    okay(await h.open());
    const opens = okay(await h.act({ probe: "ws unreadable blobs" })).out as Extract<Message, { kind: "ws-open" }>[];
    const connOf = (path: string) => opens.find((m) => new URL(m.url).pathname === `/${path}`)!.conn;
    let logged = 0;
    const seen = async (r: SystemReply) => {
      const log = (json(okay(await h.settle()).result) as unknown[][]).slice(logged);
      logged += log.length;
      return {
        sent: r.out.filter((m) => m.kind !== "ws-accept").map((m) => ("body" in m ? `${m.kind} ${Buffer.from((m.body as { bytes: string }).bytes, "base64")}` : m.kind)),
        log,
        failed: r.ok ? null : r.error.message,
      };
    };
    const unread = "The blob could not be read";
    const closing = "WebSocket is not open: readyState 2 (CLOSING)";
    const [error, close] = [["error", unread, CLOSING], ["close", 1006]];
    const cases: [path: string, sent: string[], log: unknown[][], failed: string | null][] = [
      ["callback-sends", ["reset"], [["bad", unread, OPEN], ["after", unread, OPEN], error, close], null],
      ["queued-callbacks-send", ["ws-message 1", "reset"], [["good", "sent", OPEN], ...["bad", "queued", "after", "ping"].map((what) => [what, unread, OPEN]), error, close], null],
      ["callback-closes", ["reset"], [["bad", unread, OPEN], error, close], null],
      ["callback-retries-later", ["reset"], [["bad", unread, OPEN], error, ["retry", closing, CLOSING], close], null],
      // An error thrown fails the turn. In a callback, it stops there, as in ws. In a listener, the socket has ended.
      ["callback-throws", [], [["bad", unread, OPEN]], "callback threw"],
      ["listener-sends", ["reset"], [error, ["late", closing, CLOSING], close], null],
      ["listener-throws", ["reset"], [["bad", unread, OPEN], ["after", unread, OPEN], error, close], "listener threw"],
      ["no-listener", ["reset"], [close], unread],
    ];
    for (const [path, sent, log, failed] of cases) {
      const expected = { sent, log, failed: failed === null ? null : expect.stringContaining(failed) };
      expect({ path, ...(await seen(await h.deliver({ conn: connOf(path), from: "server", to: "solo", kind: "ws-accept", protocol: null }))) }).toEqual({ path, ...expected });
      const open = { conn: `c/${path}`, from: "c", to: "solo", kind: "ws-open", url: `ws://solo.tear.test/${path}`, protocols: [] } as const;
      expect({ path, ...(await seen(await h.deliver(open))) }).toEqual({ path, ...expected });
    }

    // Node's global WebSocket sends nothing more either, but its close frame.
    const conn = connOf("global");
    expect(await seen(await h.deliver({ conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }))).toMatchObject({ sent: [], failed: expect.stringContaining(unread) });
    const say = (text: string) => h.deliver({ conn, from: "server", to: "solo", kind: "ws-message", body: { text } });
    expect(okay(await say("more")).out).toEqual([]);
    expect(okay(await say("close")).out.map((m) => m.kind)).toEqual(["ws-close"]);
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  // What Node 24.20.0 and 26.12.1 do over a real connection.
  test("Node's global WebSocket reads a Blob when it's sent, and reports one it can't read once, as on real Node", async () => {
    const h = probes();
    okay(await h.open());
    const opens = okay(await h.act({ probe: "global unreadable blobs" })).out as Extract<Message, { kind: "ws-open" }>[];
    /** What goes out at each of a socket's steps, and the Blob whose error fails that turn. */
    const cases: Record<string, [sent: string[], unread: string | null][]> = {
      queued: [[["0", "1"], "a"]],
      later: [[[], "b"], [[], null], [[], null], [[], null], [["ws-close"], null]],
      "more blobs": [[[], "c"], [[], "d"], [[], null], [[], "e"]],
      closed: [[["ws-close"], "f"]],
      "closed first": [[["ws-close"], null], [[], "held"]],
      "as passed": [[["0", "1", "3", "4", "[object SharedArrayBuffer]", "0"], null]],
      "close in toString": [[["ws-close"], "h"]],
      "close in blob": [[["ws-close"], null]],
    };
    for (const [name, steps] of Object.entries(cases)) {
      const { conn } = opens.find((m) => decodeURI(new URL(m.url).pathname) === `/${name}`)!;
      okay(await h.deliver({ conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }));
      for (const [i, [sent, unread]] of steps.entries()) {
        const r = await h.act({ probe: name });
        const out = r.out.map((m) => {
          const { kind, body } = m as { kind: string; body?: { text?: string; bytes?: string } };
          return body === undefined ? kind : (body.text ?? Buffer.from(body.bytes!, "base64").toString());
        });
        const failed = r.ok ? null : r.error.message.split("\n")[0];
        expect({ name, i, out, failed }).toEqual({ name, i, out: sent, failed: unread && expect.stringContaining(`can't read ${unread}`) });
      }
    }
    expect(okay(await h.settle()).result).toEqual(["a", "b", "c", "d", "e", "f", "held", "g", "h", "converted while closing", "i"]);
    okay(await h.close());
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  for (const socket of ["ws", "global"] as const) {
    for (const how of ["resolve", "reject"] as const) {
      test(`a Blob sent on a ${socket} socket whose read ${how}s after its trial ended doesn't reach the next one`, async () => {
        const h = nodeHost(join(FIX, "late-read-host.ts"));
        const early = async (r: Promise<SystemReply>, expected = "ended early") =>
          expect(await r).toMatchObject({ ok: false, error: { message: expect.stringContaining(expected) } });
        for (const peerEnd of ["close", "reset", null] as const) {
          for (const atClose of [how, null]) {
            okay(await h.open());
            const { conn } = okay(await h.act({ socket, atClose })).out[0]!;
            await early(h.deliver({ conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }));
            if (peerEnd === "close") {
              await early(
                h.deliver({ conn, from: "server", to: "solo", kind: "ws-close", code: 1000, reason: "" }),
                socket === "ws" ? "The socket was closed while the blob was being read" : "ended early",
              );
            } else if (peerEnd === "reset") {
              await early(
                h.deliver({ conn, from: "server", to: "solo", kind: "reset", reason: "cut" }),
                socket === "ws" ? "The socket was closed while the blob was being read" : "ended early",
              );
            }
            okay(await h.close());
            expect(okay(await h.open()).out).toEqual([]);
            expect(okay(await h.act({ settle: how })).out).toEqual([]);
            okay(await h.close());
          }
        }
        expect(await h.exit()).toBe(0);
        expect(await h.stderr).toBe("");
      });
    }
  }

  test("two sockets' file Blobs go out in the order of the calls, whichever read ends first, --schedule included", async () => {
    const h = probes();
    const reads = new Set<string>();
    for (let seed = 1n; seed <= 12n; seed++) {
      okay(await h.open());
      const [a, b] = okay(await h.act({ probe: "ws file blobs" })).out as [Message, Message];
      okay(await h.deliver({ conn: a.conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }));
      const accepted = { conn: b.conn, from: "server", to: "solo", kind: "ws-accept", protocol: null } as const;
      const r = okay(await h.send({ op: "turn", node: "solo", nowNs: T, deliver: { ...accepted, seq: 100n } as never, schedules: { runtime: { strategy: "random", seed } } }));
      expect(r.out.map((m) => [m.conn, Buffer.from((m as { body: { bytes: string } }).body.bytes, "base64").length])).toEqual([[a.conn, 500_000], [b.conn, 5]]);
      reads.add(JSON.stringify(okay(await h.settle()).result));
      okay(await h.close());
    }
    expect(reads.size).toBe(2);
    await h.exit();
    expect(await h.stderr).toBe("");
  });

  test("ws client and server API on Node match ws: DOM events, nodebuffer default, Error on early send, and IncomingMessage", async () => {
    const h = probes();
    okay(await h.open());
    const init = okay(await h.act({ probe: "ws api" }));
    expect(init.result).toEqual({
      binaryType: "nodebuffer",
      earlyError: "false:Error:WebSocket is not open: readyState 0 (CONNECTING)",
      url: "ws://server.tear.test/api",
    });
    const conn = init.out[0]!.conn;
    okay(await h.deliver({ conn, from: "server", to: "solo", kind: "ws-accept", protocol: null }));
    okay(await h.deliver({ conn, from: "server", to: "solo", kind: "ws-message", body: { text: "hi" } }));
    okay(await h.deliver({ conn, from: "server", to: "solo", kind: "ws-message", body: { bytes: Buffer.from([9, 10]).toString("base64") } }));
    okay(await h.deliver({ conn, from: "server", to: "solo", kind: "ws-close", code: 1000, reason: "done" }));
    expect(okay(await h.settle()).result).toEqual([
      ["ael:open", "open", true],
      ["onopen", "open", true],
      ["ael:message", "string", false, "hi"],
      ["on:message", true, false, [104, 105]],
      ["onmessage", "string", false],
      ["ael:message", "object", true, [9, 10]],
      ["on:message", true, true, [9, 10]],
      ["onmessage", "object", true],
      ["onclose", 1000, "done", true],
    ]);
    okay(await h.close());
    await h.exit();

    const srv = probes();
    okay(await srv.open());
    okay(await srv.act({ probe: "ws server" }));
    okay(await srv.deliver({ conn: "peer/0", from: "client", to: "solo", kind: "ws-open", url: "ws://solo.tear.test/api?token=xyz", protocols: [] }));
    okay(await srv.deliver({ conn: "peer/0", from: "client", to: "solo", kind: "ws-message", body: { text: "hey" } }));
    expect(okay(await srv.settle()).result).toEqual([
      [
        "req",
        {
          isReadable: true,
          isRequest: false,
          url: "/api?token=xyz",
          host: "solo.tear.test",
          remoteAddress: "127.0.0.1",
          encrypted: false,
          connectionMatchesSocket: true,
          complete: true,
          httpVersion: "1.1",
          socketIsHooked: true,
        },
      ],
      ["srv:onmessage", "string", "hey"],
    ]);
    okay(await srv.close());
    await srv.exit();
  });

  test("node:child_process spawn goes to the spawn service through the switch", async () => {
    const h = probes();
    okay(await h.open());
    const r = okay(await h.act({ probe: "spawn" }));
    expect(r.result).toBe(60000);
    const req = r.out[0] as Message & { url: string; body: { text: string } };
    expect([req.kind, req.to, req.url, JSON.parse(req.body.text)]).toEqual(["request", "shell", "http://shell.tear.test/spawn", { cmd: ["echo", "hi"] }]);
    okay(await h.deliver({ conn: req.conn, from: "shell", to: "solo", kind: "response", status: 200, headers: { "content-type": "application/json" }, body: { text: JSON.stringify({ stdout: "hi\n" }) } }));
    expect(json(okay(await h.settle()).result)).toEqual([["stdout", "hi\n"], ["close", 0]]);
    okay(await h.close());
    await h.exit();
  });

  test("node:net fails the turn as unhooked-traffic", async () => {
    const h = probes();
    okay(await h.open());
    const r = await h.act({ probe: "net" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toContain("node:net");
    }
    await h.close();
    await h.exit();
  });
});

describe("an app's modules on Node", () => {
  /** Three trials of the isolate host, bumping its count twice in each: what each trial saw. */
  async function trials(mode: "fresh" | "keep") {
    const h = nodeHost(join(FIX, "isolate-host.ts"), [mode]);
    const seen: { count: number; loads: number; mainUrl: string }[] = [];
    for (let i = 0; i < 3; i++) {
      okay(await h.open());
      okay(await h.act({}));
      okay(await h.act({}));
      seen.push(okay(await h.settle()).result as (typeof seen)[number]);
      okay(await h.close());
    }
    expect(await h.exit()).toBe(0);
    expect(await h.stderr).toBe("");
    return seen;
  }

  test("by default main and what it imports (./state.ts) load afresh every trial", async () => {
    const seen = await trials("fresh");
    expect(seen.map((s) => [s.count, s.loads])).toEqual([[2, 1], [2, 1], [2, 1]]);
    expect(new Set(seen.map((s) => s.mainUrl)).size).toBe(3);
    expect(seen[0]!.mainUrl).toContain("?tear-isolate=");
  });

  test("with keepModules they load once, and their state lives on", async () => {
    const seen = await trials("keep");
    expect(seen.map((s) => [s.count, s.loads])).toEqual([[2, 1], [4, 1], [6, 1]]);
    expect(seen[0]!.mainUrl).not.toContain("?tear-isolate=");
  });

  test("a module imported by two queries stays two modules, its query and fragment kept", async () => {
    const h = nodeHost(join(FIX, "isolate-host.ts"), ["fresh"]);
    const runs: { urls: string[]; v: (string | null)[]; hashes: string[]; distinct: boolean }[] = [];
    for (let i = 0; i < 2; i++) {
      okay(await h.open());
      runs.push(okay(await h.act({ kind: "plugins" })).result as (typeof runs)[number]);
      okay(await h.close());
    }
    await h.exit();
    for (const [i, r] of runs.entries()) {
      expect(r.distinct).toBe(true);
      expect(r.v).toEqual(["a", "b"]);
      expect(r.hashes).toEqual(["#top", ""]);
      expect(r.urls[0]).toMatch(/\/plugin\.ts\?v=a&tear-isolate=\d+#top$/);
      expect(r.urls[1]).toMatch(/\/plugin\.ts\?v=b&tear-isolate=\d+$/);
      if (i > 0) expect(r.urls[0]).not.toBe(runs[0]!.urls[0]);
    }
    expect(await h.stderr).toBe("");
  });
});

describe("Effect on Node", () => {
  test("js({ engine: \"node\", runtime: effect({ patchBuiltins: true }) }): the same fibers, order and clock every run", async () => {
    const run = async () => {
      const h = nodeHost(join(FIX, "effect-host.ts"));
      okay(await h.open(3n));
      const first = okay(await h.act({}));
      const fired = okay(await h.timers(T + 5_000_000n));
      okay(await h.close());
      await h.exit();
      return JSON.stringify(json([first, fired]));
    };
    const a = await run();
    expect(a).toContain('"engine":"node"');
    expect(a).toContain("a0");
    expect(await run()).toBe(a);
  }, 30_000);
});

describe("effectHost({ engine })", () => {
  const opts = { layer: (tear: TearEffectLayers) => tear.runtime, observe: () => Effect.succeed(null) };

  test("is \"bun\" by default, or the engine it names", () => {
    expect(effectHost(opts).engine).toBe("bun");
    expect(effectHost({ ...opts, engine: "bun" }).engine).toBe("bun");
    expect(effectHost({ ...opts, engine: "node" }).engine).toBe("node");
  });

  test("refuses any other engine", () => {
    expect(() => effectHost({ ...opts, engine: "bogus" as never })).toThrow('effectHost({ engine }): engine must be "bun" or "node", got "bogus"');
    expect(() => effectHost({ ...opts, engine: null as never })).toThrow('effectHost({ engine }): engine must be "bun" or "node", got null');
  });
});

describe("TypeScript inside a real node_modules", () => {
  test("@tear/host copied into node_modules (no symlink) loads under the node loader, in a path with # and %", async () => {
    const root = mkdtempSync(join(scratch, "installed #1 100%-"));
    const host = join(root, "node_modules", "@tear", "host");
    mkdirSync(host, { recursive: true });
    cpSync(join(import.meta.dir, "..", "..", "src"), join(host, "src"), { recursive: true });
    cpSync(join(import.meta.dir, "..", "..", "package.json"), join(host, "package.json"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "installed", type: "module" }));
    writeFileSync(
      join(root, "host.ts"),
      [
        'import { js } from "@tear/host/js";',
        'await js({ engine: "node", main: new URL("./app.ts", import.meta.url), act: (app) => app.facts() }).serve();',
        "",
      ].join("\n"),
    );
    writeFileSync(join(root, "app.ts"), "export const facts = (): object => ({ release: process.release.name, bun: typeof Bun });\n");
    const imports = nodeImports(join(host, "src"));
    const h = nodeHost(join(root, "host.ts"), [], root, imports);
    okay(await h.open());
    expect(okay(await h.act({})).result).toEqual({ release: "node", bun: "undefined" });
    okay(await h.close());
    expect(await h.exit()).toBe(0);
    expect(await h.stderr).toBe("");

    // Without the loader, Node refuses the same files.
    const bare = nodeHost(join(root, "host.ts"), [], root, imports.slice(0, 1).concat(imports.slice(3)));
    expect(await bare.exit()).not.toBe(0);
    expect(await bare.stderr).toContain("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING");
  }, 30_000);
});

test("the node these tests run is real Node.js", () => {
  const r = Bun.spawnSync([NODE, ...NODE_IMPORTS.slice(0, 1), "-p", "process.release.name + ' ' + typeof Bun"]);
  expect(r.stdout.toString().trim()).toBe("node undefined");
});

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Windows can hold a temp dir handle briefly after child exit.
    }
  }
});

/** A directory outside the repository (and `/tmp/opencode`), where no `ws` resolves unless planted. */
function outside(): string {
  const dir = mkdtempSync(join(tmpdir(), "tear-node-engine-"));
  dirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "outside", type: "module" }));
  return dir;
}

/** A stand-in `ws` package, shaped as ws 8's `index.js`: every export on its `WebSocket`. */
function plantWs(dir: string): void {
  const pkg = join(dir, "node_modules", "ws");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "ws", version: "8.0.0", main: "index.js" }));
  writeFileSync(
    join(pkg, "index.js"),
    [
      "class WebSocket { constructor(url) { this.url = url; } }",
      "class WebSocketServer { constructor(opts) { this.opts = opts; } }",
      "for (const n of ['Receiver', 'Sender', 'PerMessageDeflate']) WebSocket[n] = class { static planted = n; };",
      "WebSocket.createWebSocketStream = () => 'stream';",
      "WebSocket.extension = { parse: () => 'extension' };",
      "WebSocket.subprotocol = { parse: () => 'subprotocol' };",
      "WebSocket.Server = WebSocketServer;",
      "WebSocket.WebSocket = WebSocket;",
      "WebSocket.WebSocketServer = WebSocketServer;",
      "module.exports = WebSocket;",
      "",
    ].join("\n"),
  );
}

/** Runs `code` as an ES module in `dir` on Node with `imports`: what it printed, and its stderr. */
function nodeEval(dir: string, imports: string[], code: string) {
  writeFileSync(join(dir, "probe.mjs"), code);
  const r = Bun.spawnSync([NODE, ...imports, join(dir, "probe.mjs")], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  return { out: r.stdout.toString().trim(), err: r.stderr.toString() };
}

/** Only the node loader: no `js()` host in the process. */
const LOADER_ONLY = NODE_IMPORTS.slice(0, 3);

const WS_NAMES = ["WebSocket", "WebSocketServer", "Server", "createWebSocketStream", "Receiver", "Sender", "PerMessageDeflate", "extension", "subprotocol"];

const WS_SHAPE = `
import { createRequire } from "node:module";
import def, * as ns from "ws";
const req = createRequire(import.meta.url)("ws");
console.log(JSON.stringify({
  names: ${JSON.stringify(WS_NAMES)}.filter((n) => ns[n] !== undefined),
  cjs: req === def,
  serverOnDefault: def.WebSocketServer === ns.WebSocketServer,
  planted: ns.PerMessageDeflate?.planted ?? null,
  extension: ns.extension?.parse?.() ?? null,
  subprotocol: ns.subprotocol?.parse?.() ?? null,
}));
`;

/**
 * A `js({ engine: "node" })` host on pure `effect()` (the escape watch) in a directory of its own
 * outside the repository: its app's escapes report their call sites, and no `ws` is installed.
 */
function watchedHost() {
  const dir = outside();
  const src = join(import.meta.dir, "..", "..", "src");
  writeFileSync(
    join(dir, "escapes.ts"),
    [
      'import * as dns from "node:dns";',
      'import { createConnection } from "node:net";',
      'import { promisify } from "node:util";',
      "export const swallow = async (f: () => unknown) => {",
      "  try {",
      "    await f();",
      "  } catch {",
      "    // The app swallows it.",
      "  }",
      '  return "swallowed";',
      "};",
      "export const probes: Record<string, () => unknown> = {",
      '  net: () => swallow(() => createConnection({ host: "127.0.0.1", port: 1 })),',
      '  dns: () => swallow(() => promisify(dns.lookup)("example.com")),',
      "  clock: () => swallow(() => Date.now()),",
      "};",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "app.ts"),
    [
      'import def, { WebSocketServer } from "ws";',
      'import { createRequire } from "node:module";',
      'import { probes as escapes, swallow } from "./escapes.ts";',
      "const d = def as unknown as Record<string, unknown>;",
      "export const probes: Record<string, () => unknown> = {",
      "  ...escapes,",
      '  shape: () => ({ cjs: createRequire(import.meta.url)("ws") === def, serverOnDefault: d["WebSocketServer"] === WebSocketServer, deflate: typeof d["PerMessageDeflate"] }),',
      "  listen: () => swallow(() => new WebSocketServer({ noServer: true })),",
      "};",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "host.ts"),
    [
      `import { js } from ${JSON.stringify(pathToFileURL(join(src, "js", "index.ts")).href)};`,
      `import { effect } from ${JSON.stringify(pathToFileURL(join(src, "effect", "index.ts")).href)};`,
      'type App = typeof import("./app.ts");',
      "await js<App, { probe: string }>({",
      '  engine: "node",',
      "  runtime: effect(),",
      '  start: async () => (await import("./app.ts")) as App,',
      "  act: (app, a) => app.probes[a.probe]!(),",
      "  observe: () => null,",
      "}).serve();",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "effect-host.ts"),
    [
      'import { Effect } from "effect";',
      `import { effectHost } from ${JSON.stringify(pathToFileURL(join(src, "effect", "index.ts")).href)};`,
      'import { probes } from "./escapes.ts";',
      "await effectHost({",
      "  layer: (tear) => tear.runtime,",
      "  act: (a: { probe: string }) => Effect.promise(async () => probes[a.probe]!()),",
      "  observe: () => Effect.succeed(null),",
      "}).serve();",
      "",
    ].join("\n"),
  );
  // `effect` resolves from the repository's copy.
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(
    join(import.meta.dir, "..", "..", "node_modules", "effect"),
    join(dir, "node_modules", "effect"),
    process.platform === "win32" ? "junction" : "dir",
  );
  return Object.assign(nodeHost(join(dir, "host.ts"), [], dir), {
    /** The same app on `effectHost()`, no platform: escapes go to the watch alone. */
    effectHost: () => nodeHost(join(dir, "effect-host.ts"), [], dir, [...NODE_IMPORTS.slice(0, 5), "--import", pathToFileURL(join(src, "system", "preload-builtins.ts")).href]),
  });
}

describe("escapes on Node name the app's call site", () => {
  /** The escape each probe makes, in two trials of one warm host process. */
  async function twice(h: ReturnType<typeof nodeHost>, probes: string[]) {
    const messages: Record<string, string[]> = {};
    for (let i = 0; i < 2; i++) {
      for (const probe of probes) {
        okay(await h.open());
        const r = await h.act({ probe });
        expect(r.ok, probe).toBe(false);
        if (!r.ok) (messages[probe] ??= []).push(`${r.error.kind}: ${r.error.message}`);
        await h.close();
      }
    }
    expect(await h.exit()).toBe(0);
    for (const [probe, [first, second]] of Object.entries(messages)) {
      expect(second, probe).toBe(first!);
      expect(first, probe).not.toContain("tear-isolate");
      expect(first, probe).toMatch(/called directly at .*\/(app|escapes)\.ts:\d+:\d+/);
      expect(first, probe).not.toContain("node:internal");
    }
    return messages;
  }

  test("the same in every trial of a warm js() host: no ?tear-isolate= in the site", async () => {
    const m = await twice(watchedHost(), ["listen", "clock"]);
    expect(m["listen"]![0]).toStartWith("unhooked-traffic: ");
    expect(m["clock"]![0]).toStartWith("unhooked-time: ");
  });

  test("promisify(dns.lookup) names the app's line, not node:internal/util", async () => {
    const m = await twice(watchedHost().effectHost(), ["dns", "net"]);
    expect(m["dns"]![0]).toContain("node:dns lookup");
  });
});

describe("ws on Node", () => {
  test("not installed: tear's shim, wrapped, so pure effect() catches new WebSocketServer() as unhooked-traffic", async () => {
    const h = watchedHost();
    okay(await h.open());
    expect(okay(await h.act({ probe: "shape" })).result).toEqual({ cjs: true, serverOnDefault: true, deflate: "undefined" });
    const r = await h.act({ probe: "listen" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toContain("ws WebSocketServer");
    }
    await h.close();
    expect(await h.exit()).toBe(0);
  });

  test("installed: every export of the package (PerMessageDeflate, extension, subprotocol too), under a js() host and without one", () => {
    const dir = outside();
    plantWs(dir);
    const expected = { names: WS_NAMES, cjs: true, serverOnDefault: true, planted: "PerMessageDeflate", extension: "extension", subprotocol: "subprotocol" };
    for (const imports of [NODE_IMPORTS, LOADER_ONLY]) {
      const r = nodeEval(dir, imports, WS_SHAPE);
      expect(r.err).toBe("");
      expect(JSON.parse(r.out)).toEqual(expected);
    }
  });
});

describe("ws on Node under effectHost()", () => {
  /**
   * An `effectHost({ engine: "node" })` (no `js()` in the process) whose app imports an installed
   * `ws` named, as the default and through `require`, in a directory of its own outside the
   * repository, so no other copy of `ws` can stand in for the planted one.
   */
  function wsEffectHost(mixed: boolean) {
    const dir = outside();
    plantWs(dir);
    const src = join(import.meta.dir, "..", "..", "src");
    writeFileSync(
      join(dir, "app.ts"),
      [
        'import def, { WebSocket } from "ws";',
        'import { createRequire } from "node:module";',
        "const req = createRequire(import.meta.url)(\"ws\") as new (url: string) => object;",
        "type Ctor = new (url: string) => object;",
        "export const probes: Record<string, () => unknown> = {",
        '  named: () => new (WebSocket as unknown as Ctor)("ws://example.com/live"),',
        '  default: () => new (def as unknown as Ctor)("ws://example.com/live"),',
        '  require: () => new req("ws://example.com/live"),',
        "};",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "host.ts"),
      [
        'import { Effect } from "effect";',
        `import { effect, effectHost } from ${JSON.stringify(pathToFileURL(join(src, "effect", "index.ts")).href)};`,
        "await effectHost({",
        '  engine: "node",',
        mixed ? "  runtime: effect({ patchBuiltins: true })," : "",
        "  layer: (tear) => tear.runtime,",
        '  act: (a: { probe: string }) => Effect.promise(async () => (await import("./app.ts")).probes[a.probe]!()).pipe(Effect.as("opened")),',
        "  observe: () => Effect.succeed(null),",
        "}).serve();",
        "",
      ].join("\n"),
    );
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    symlinkSync(
      join(import.meta.dir, "..", "..", "node_modules", "effect"),
      join(dir, "node_modules", "effect"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const imports = [...NODE_IMPORTS.slice(0, 5), "--import", pathToFileURL(join(src, "system", "preload-builtins.ts")).href];
    return nodeHost(join(dir, "host.ts"), [], dir, imports);
  }

  for (const mixed of [false, true]) {
    test(`an installed ws, imported named, default or required, is watched (${mixed ? "mixed" : "pure"})`, async () => {
      const h = wsEffectHost(mixed);
      for (const probe of ["named", "default", "require"]) {
        okay(await h.open());
        const r = await h.act({ probe });
        expect(r.ok, `${probe}: ${JSON.stringify(json(r))}`).toBe(false);
        if (!r.ok) {
          expect(r.error.kind, probe).toBe("unhooked-traffic");
          expect(r.error.message, probe).toContain("ws WebSocket");
        }
        await h.close();
      }
      expect(await h.exit()).toBe(0);
    }, 30_000);
  }
});

describe("TypeScript of each kind inside a real node_modules", () => {
  test(".cts and a CommonJS package's .ts run as CommonJS, .mts and a module package's .ts as ES modules, .d.ts not at all", () => {
    const dir = outside();
    const pkg = (name: string, json: object, files: Record<string, string>) => {
      const at = join(dir, "node_modules", name);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "package.json"), JSON.stringify({ name, ...json }));
      for (const [f, text] of Object.entries(files)) writeFileSync(join(at, f), text);
    };
    pkg("cjs-ts", { main: "index.ts" }, {
      "index.ts": 'const n: number = 1;\nmodule.exports = { n, cjs: typeof module !== "undefined" };\n',
      "extra.cts": 'const n: number = 3;\nmodule.exports = { n, cjs: typeof module !== "undefined" };\n',
    });
    pkg("esm-ts", { type: "module", exports: { ".": "./index.ts", "./extra.mts": "./extra.mts", "./types.d.ts": "./types.d.ts" } }, {
      "index.ts": 'export const n: number = 2;\nexport const esm: boolean = typeof module === "undefined";\n',
      "extra.mts": "export const n: number = 4;\n",
      "types.d.ts": "export declare const n: number;\n",
    });
    const r = nodeEval(
      dir,
      LOADER_ONLY,
      `
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const out = {
  required: require("cjs-ts"),
  requiredCts: require("cjs-ts/extra.cts"),
  imported: (await import("cjs-ts")).default,
  esm: { ...(await import("esm-ts")) },
  mts: (await import("esm-ts/extra.mts")).n,
};
try {
  await import("esm-ts/types.d.ts");
  out.dts = "loaded";
} catch (err) {
  out.dts = err.code;
}
console.log(JSON.stringify(out));
`,
    );
    expect(r.err).toBe("");
    expect(JSON.parse(r.out)).toEqual({
      required: { n: 1, cjs: true },
      requiredCts: { n: 3, cjs: true },
      imported: { n: 1, cjs: true },
      esm: { n: 2, esm: true },
      mts: 4,
      dts: "ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING",
    });
  });
});

describe("an Effect HTTP server on Node under pure effectHost()", () => {
  function httpEffectHost({ mixed = false, setup = "" } = {}) {
    const dir = outside();
    const src = join(import.meta.dir, "..", "..", "src");
    writeFileSync(
      join(dir, "host.ts"),
      [
        'import { Blob as NodeBlob } from "node:buffer";',
        'import { openAsBlob, writeFileSync } from "node:fs";',
        'import { createContext } from "node:vm";',
        'import { Effect, Layer } from "effect";',
        'import { HttpRouter, HttpServerResponse } from "effect/http";',
        `import { effect, effectHost } from ${JSON.stringify(pathToFileURL(join(src, "effect", "index.ts")).href)};`,
        "const log: string[] = [];",
        setup,
        'writeFileSync("big.txt", "x".repeat(1_000_000));',
        "const blob = (use: (b: Blob) => BodyInit) => Effect.promise(async () => HttpServerResponse.raw(new Response(use(await openAsBlob(\"big.txt\")))));",
        "const form = (b: Blob) => {",
        "  const data = new FormData();",
        '  data.append("file", b);',
        "  return data;",
        "};",
        'const evalWeak = new Function("return new WeakRef({})\\n//# sourceURL=node:internal/deps/undici/app.js");',
        "const Routes = Layer.mergeAll(",
        '  HttpRouter.add("GET", "/plain", HttpServerResponse.text("hi")),',
        '  HttpRouter.add("GET", "/blob", blob((b) => b)),',
        '  HttpRouter.add("GET", "/slice", blob((b) => b.slice(0, 500_000))),',
        '  HttpRouter.add("GET", "/tee", blob((b) => b.stream().tee()[0])),',
        '  HttpRouter.add("GET", "/new-blob", blob((b) => new Blob(new Set([b, "end"])))),',
        '  HttpRouter.add("GET", "/node-blob", blob((b) => new NodeBlob([b]) as Blob)),',
        '  HttpRouter.add("GET", "/new-file", blob((b) => new Blob([new File([b], "big.txt")]))),',
        '  HttpRouter.add("GET", "/form", blob((b) => form(b))),',
        '  HttpRouter.add("GET", "/clone", blob((b) => structuredClone(new Blob([b])))),',
        '  HttpRouter.add("GET", "/clone-nested", blob((b) => structuredClone({ files: [new File([b], "big.txt")] }).files[0]!)),',
        '  HttpRouter.add("GET", "/constructor", blob((b) => new (b.constructor as typeof Blob)([b]))),',
        '  HttpRouter.add("GET", "/slice-constructor", blob((b) => new (b.slice(1).constructor as typeof Blob)([b]))),',
        '  HttpRouter.add("GET", "/hang", Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void log.push("interrupted"))))),',
        '  HttpRouter.add("GET", "/weak", Effect.sync(() => HttpServerResponse.text(typeof new WeakRef({}).deref()))),',
        '  HttpRouter.add("GET", "/weak-eval", Effect.sync(() => HttpServerResponse.text(typeof evalWeak()))),',
        '  HttpRouter.add("GET", "/alloc", Effect.sync(() => HttpServerResponse.text(typeof Buffer.allocUnsafe(8)))),',
        '  HttpRouter.add("GET", "/vm", Effect.sync(() => HttpServerResponse.text(typeof createContext({})))),',
        '  HttpRouter.add("GET", "/binding", Effect.sync(() => HttpServerResponse.text(typeof (process as any).binding("buffer").createUnsafeArrayBuffer(8)))),',
        ");",
        "const App = HttpRouter.serve(Routes, { disableLogger: true, disableListenLog: true });",
        "await effectHost({",
        '  engine: "node",',
        mixed ? "  runtime: effect({ patchBuiltins: true })," : "",
        "  layer: (tear) => App.pipe(Layer.provide(tear.httpServer), Layer.provideMerge(tear.runtime)),",
        "  observe: () => Effect.succeed(log),",
        "}).serve();",
        "",
      ].join("\n"),
    );
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    symlinkSync(
      join(import.meta.dir, "..", "..", "node_modules", "effect"),
      join(dir, "node_modules", "effect"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const imports = [...NODE_IMPORTS.slice(0, 5), "--import", pathToFileURL(join(src, "system", "preload-builtins.ts")).href];
    return nodeHost(join(dir, "host.ts"), [], dir, imports);
  }
  const get = (conn: string, path: string) => msg.request(conn, "client", "solo", "GET", `http://solo.tear.test${path}`);

  test("answers a request", async () => {
    const h = httpEffectHost();
    okay(await h.open());
    expect(okay(await h.deliver(get("c1", "/plain"))).out).toMatchObject([{ kind: "response", status: 200, body: { text: "hi" } }]);
    okay(await h.close());
    expect(await h.exit()).toBe(0);
  }, 30_000);

  test("answers a file's Blob whole: its reads are local I/O", async () => {
    const h = httpEffectHost();
    okay(await h.open());
    const whole = { "/blob": 1_000_000, "/slice": 500_000, "/tee": 1_000_000, "/new-blob": 1_000_003, "/node-blob": 1_000_000, "/new-file": 1_000_000 };
    for (const [path, size] of Object.entries(whole)) {
      const { out } = okay(await h.deliver(get(`c${path}`, path)));
      expect(out.map((m) => [m.kind, (m as { body?: { text: string } }).body?.text.length]), path).toEqual([["response", size]]);
    }
    okay(await h.close());
    expect(await h.exit()).toBe(0);
  }, 30_000);

  for (const path of ["/clone", "/clone-nested", "/constructor", "/slice-constructor", "/form"]) {
    test(`answers a copy of a file's Blob whole: ${path}`, async () => {
      // Pure `effect()` refuses the random boundary of a `FormData` body.
      const h = httpEffectHost({ mixed: path === "/form" });
      okay(await h.open());
      const { out } = okay(await h.deliver(get("c1", path)));
      expect(out.map((m) => m.kind)).toEqual(["response"]);
      expect((out[0] as { body: { text: string } }).body.text).toContain("x".repeat(1_000_000));
      okay(await h.close());
      expect(await h.exit()).toBe(0);
    }, 30_000);
  }

  test("interrupts the handler when the client disconnects", async () => {
    const h = httpEffectHost();
    okay(await h.open());
    expect(okay(await h.deliver(get("c1", "/hang"))).out).toEqual([]);
    okay(await h.deliver(msg.reset("c1", "client", "solo")));
    expect(okay(await h.settle()).result).toEqual(["interrupted"]);
    okay(await h.close());
    expect(await h.exit()).toBe(0);
  }, 30_000);

  for (const setup of [
    "Error.stackTraceLimit = 0;",
    "Object.defineProperty(Error, 'stackTraceLimit', { value: 3, writable: false, configurable: false });",
    "Error.prepareStackTrace = (_err, sites) => sites;",
    "Error.prepareStackTrace = (err) => String(err);",
  ]) {
    test(`answers requests and still reports escapes when the app sets ${setup}`, async () => {
      const h = httpEffectHost({ setup });
      okay(await h.open());
      expect(okay(await h.deliver(get("c1", "/plain"))).out).toMatchObject([{ kind: "response", status: 200, body: { text: "hi" } }]);
      expect(okay(await h.deliver(get("c2", "/hang"))).out).toEqual([]);
      okay(await h.deliver(msg.reset("c2", "client", "solo")));
      expect(okay(await h.settle()).result).toEqual(["interrupted"]);
      const escapes = { "/weak": "new WeakRef()", "/alloc": "Buffer.allocUnsafe()", "/vm": "node:vm createContext()", "/binding": "process.binding('buffer')" };
      for (const [path, api] of Object.entries(escapes)) {
        const r = await h.deliver(get(`c${path}`, path));
        expect(r.ok, path).toBe(false);
        if (!r.ok) {
          expect(r.error.message).toStartWith(api);
          expect(r.error.message).toMatch(/called directly at .*host\.ts:/);
        }
      }
      await h.close();
      expect(await h.exit()).toBe(0);
    }, 30_000);
  }

  test("still watches the app's own WeakRef", async () => {
    const h = httpEffectHost();
    okay(await h.open());
    const r = await h.deliver(get("c1", "/weak"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/^new WeakRef\(\) called directly at .*host\.ts:/);
    await h.close();
    expect(await h.exit()).toBe(0);
  }, 30_000);

  test("still watches a WeakRef in the app's evaluated code that names itself after undici", async () => {
    const h = httpEffectHost();
    okay(await h.open());
    const r = await h.deliver(get("c1", "/weak-eval"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toStartWith("new WeakRef() called directly at ");
    await h.close();
    expect(await h.exit()).toBe(0);
  }, 30_000);
});
