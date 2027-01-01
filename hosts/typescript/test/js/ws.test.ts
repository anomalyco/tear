/** WebSockets in-band (plan §7.4, §14.2): the client `WebSocket`, `Bun.serve`'s handlers, and the `ws` shim. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { constants } from "node:os";
import { Readable } from "node:stream";
import { getSystemErrorMap, types } from "node:util";
import { runInNewContext, runInThisContext } from "node:vm";
import { js } from "../../src/js/index.ts";
import { CLOSED, CLOSING, CONNECTING, OPEN, SocketArguments, TearBunClientWebSocket, TearClientWebSocket, TearServerWebSocket, Topics, WsServer, WsSocket, wsModule } from "../../src/js/ws.ts";
import { builtins } from "../../src/builtins/index.ts";
import type { Message } from "../../src/system/index.ts";
import type { WireMessage } from "../../src/system/protocol.ts";
import { suspendTimeHandler, wrapWs } from "../../src/system/hooks.ts";
import { HANDSHAKES, realHandshakes, shake } from "./fixtures/node/ws-protocols.ts";
import { logSubclass, logWsSubclass, SUBCLASS_LOG, WS_SUBCLASS_LOG } from "./fixtures/node/ws-subclass.ts";
import { URLS, drive, failed, json, msg, ok } from "./helpers.ts";

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

const ws = {
  accept: (conn: string, from: string, to: string, protocol: string | null = null): Message => ({ conn, from, to, kind: "ws-accept", protocol }),
  text: (conn: string, from: string, to: string, text: string): Message => ({ conn, from, to, kind: "ws-message", body: { text } }),
  bytes: (conn: string, from: string, to: string, bytes: number[]): Message => ({ conn, from, to, kind: "ws-message", body: { bytes: Buffer.from(bytes).toString("base64") } }),
  close: (conn: string, from: string, to: string, code = 1000, reason = ""): Message => ({ conn, from, to, kind: "ws-close", code, reason }),
  open: (conn: string, from: string, to: string, url: string, protocols: string[] = []): Message => ({ conn, from, to, kind: "ws-open", url, protocols }),
  ping: (conn: string, from: string, to: string, body?: { text: string } | { bytes: string }): Message => ({
    conn,
    from,
    to,
    kind: "ws-ping",
    ...(body === undefined ? {} : { body }),
  }),
  pong: (conn: string, from: string, to: string, body?: { text: string } | { bytes: string }): Message => ({
    conn,
    from,
    to,
    kind: "ws-pong",
    ...(body === undefined ? {} : { body }),
  }),
  reset: (conn: string, from: string, to: string, reason = "cut"): Message => ({ conn, from, to, kind: "reset", reason }),
};

/** The bytes of "ab" in buffers of another realm, made here because tear refuses `node:vm` inside a trial. */
const [foreignBuffer, foreignShared] = ["ArrayBuffer", "SharedArrayBuffer"].map((type) =>
  runInNewContext(`const buffer = new ${type}(2); new Uint8Array(buffer).set([97, 98]); buffer`),
) as [ArrayBuffer, SharedArrayBuffer];

/** Detached buffers of this realm and another, and views on them. */
const detached = [new ArrayBuffer(4), runInNewContext("new ArrayBuffer(4)") as ArrayBuffer].flatMap((buffer) => {
  const all = [buffer, new Uint8Array(buffer, 1, 2), new DataView(buffer, 1, 2)];
  structuredClone(buffer, { transfer: [buffer] });
  return all;
});

/** Views on a buffer that has shrunk past them. */
const shrunk = (() => {
  const buffer = new ArrayBuffer(4, { maxByteLength: 4 });
  const views = [new Uint8Array(buffer, 2, 2), new DataView(buffer, 2, 2)];
  buffer.resize(1);
  return views;
})();

/** A Buffer whose memory is gone. */
const detachedBuffer = Buffer.from(new ArrayBuffer(4), 1, 2);
structuredClone(detachedBuffer.buffer, { transfer: [detachedBuffer.buffer as ArrayBuffer] });

/** Views on 12 bytes that were cut to 4, of this realm and another: past the end, too long to fit, at the end, and still in bounds. */
const resized = [runInThisContext, runInNewContext].flatMap(
  (run) =>
    run(`[[8, 4], [8], [0, 12], [4], [0], [0, 4]].flatMap(([at, size]) => [Uint8Array, Int32Array, DataView].map((View) => {
      const buffer = new ArrayBuffer(12, { maxByteLength: 12 });
      new Uint8Array(buffer).set([97, 98, 99, 100]);
      const view = new View(buffer, at, size && size / (View.BYTES_PER_ELEMENT ?? 1));
      buffer.resize(4);
      return view;
    }))`) as (ArrayBufferView & { buffer: ArrayBuffer })[],
);

/** A Buffer that a resize left past the end. */
const shrunkBuffer = (() => {
  const memory = new ArrayBuffer(12, { maxByteLength: 12 });
  const buffer = Buffer.from(memory, 8, 4);
  memory.resize(4);
  return buffer;
})();

/** Buffers and views of "ab" with properties of their own, which lie or throw. */
const overridden = [(b: ArrayBuffer) => b, (b: ArrayBuffer) => new Uint8Array(b), (b: ArrayBuffer) => new DataView(b), (b: ArrayBuffer) => Buffer.from(b)].map((make) =>
  Object.defineProperties(make(Uint8Array.of(0x61, 0x62).buffer), {
    byteLength: { value: 1 },
    byteOffset: { value: 1 },
    buffer: { get: () => { throw new Error("overridden buffer"); } },
  }),
);

/** Text cut halfway through an emoji, whole text, and bytes that aren't UTF-8: half an emoji, encoded. */
const HALVES = ["hi 👋".slice(0, 4), "👋 hi".slice(1), "👋 é", new Uint8Array([0xed, 0xa0, 0xbd])];
/** What a message carries: its text, its bytes, or a close's code and reason. */
const carried = (m: Message): unknown => {
  if (m.kind === "ws-close") return [m.code, m.reason];
  const { body } = m as { body: { text: string } | { bytes: string } };
  return "text" in body ? body.text : [...Buffer.from(body.bytes, "base64")];
};

describe("the client WebSocket", () => {
  function client() {
    const log: unknown[] = [];
    let socket: WebSocket | null = null;
    return track(
      drive(
        js<{ log: unknown[] }, { kind: string; text?: string; code?: number }>({
          runtime: builtins(),
          start: () => ({ log }),
          act: (app, a) => {
            if (a.kind === "connect") {
              socket = new WebSocket("ws://server.tear.test/room", ["chat.v1"]);
              socket.binaryType = "arraybuffer";
              socket.onopen = () => log.push(["open", socket!.protocol, socket!.readyState]);
              socket.onmessage = (e) => log.push(["message", typeof e.data === "string" ? e.data : [...new Uint8Array(e.data as ArrayBuffer)]]);
              socket.onerror = () => log.push(["error"]);
              socket.onclose = (e) => log.push(["close", e.code, e.reason, e.wasClean, socket!.readyState]);
              return socket.readyState;
            }
            if (a.kind === "send") socket!.send(a.text!);
            if (a.kind === "send-bytes") socket!.send(new Uint8Array([1, 2, 255]));
            if (a.kind === "send-early") {
              try {
                socket!.send("too soon");
              } catch (err) {
                return (err as DOMException).name;
              }
            }
            if (a.kind === "close") socket!.close(a.code, "bye");
            if (a.kind === "log") return app.log.splice(0);
            return "ok";
          },
          observe: (_app, ctx) => ({ inFlight: ctx.inFlight }),
        }),
        "client",
      ),
    );
  }

  test("connecting sends ws-open; ws-accept opens it; frames go both ways, text and binary", async () => {
    const h = client();
    ok(await h.open());
    const c = ok(await h.act({ kind: "connect" }));
    expect(c.result).toBe(0);
    expect(json(c.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "ws-open", url: "ws://server.tear.test/room", protocols: ["chat.v1"] }]);
    expect(ok(await h.settle()).result).toEqual({ inFlight: 1 });
    ok(await h.deliver(ws.accept("client/0", "server", "client", "chat.v1")));
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    ok(await h.deliver(ws.text("client/0", "server", "client", "hello")));
    ok(await h.deliver(ws.bytes("client/0", "server", "client", [7, 8])));
    const sent = ok(await h.act({ kind: "send", text: "hi" }));
    expect(json(sent.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { text: "hi" } }]);
    const bin = ok(await h.act({ kind: "send-bytes" }));
    expect(json(bin.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { bytes: Buffer.from([1, 2, 255]).toString("base64") } }]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["open", "chat.v1", 1],
      ["message", "hello"],
      ["message", [7, 8]],
    ]);
  });

  test("send before open throws InvalidStateError, as the WebSocket API does", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    expect(ok(await h.act({ kind: "send-early" })).result).toBe("InvalidStateError");
  });

  test("a close the client starts sends ws-close and completes on the server's echo", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.accept("client/0", "server", "client", "chat.v1")));
    const closing = ok(await h.act({ kind: "close", code: 4001 }));
    expect(json(closing.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "ws-close", code: 4001, reason: "bye" }]);
    const echoed = ok(await h.deliver(ws.close("client/0", "server", "client", 4001, "bye")));
    expect(echoed.out).toEqual([]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["open", "chat.v1", 1],
      ["close", 4001, "bye", true, 3],
    ]);
  });

  test("a close the server starts is echoed back, with its code and reason", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.accept("client/0", "server", "client", "chat.v1")));
    const r = ok(await h.deliver(ws.close("client/0", "server", "client", 1001, "going away")));
    expect(json(r.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "ws-close", code: 1001, reason: "going away" }]);
    expect((ok(await h.act({ kind: "log" })).result as unknown[]).at(-1)).toEqual(["close", 1001, "going away", true, 3]);
  });

  test("a reset (a cut) closes it abnormally: close with code 1006, and no error on Bun; later frames are dropped", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.accept("client/0", "server", "client", "chat.v1")));
    ok(await h.deliver(ws.reset("client/0", "server", "client", "cut")));
    ok(await h.deliver(ws.text("client/0", "server", "client", "late")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["open", "chat.v1", 1], ["close", 1006, "", false, 3]]);
  });

  test("Bun's global fires no error for an open connection that's lost, and says why for one the app closes while connecting", async () => {
    const watch = (what: "lost" | "close" | "terminate", socket: WebSocket, log: unknown[], done = () => {}) => {
      socket.onopen = () => log.push([what, "open"]);
      socket.onerror = (e) => {
        const { message, error } = e as ErrorEvent;
        log.push([what, String(e), message.replace(socket.url, "URL"), (error as Error).message === message, "code" in (error as Error), socket.readyState]);
      };
      socket.onclose = (e) => {
        log.push([what, e.code, e.reason, e.wasClean, socket.readyState]);
        done();
      };
      if (what !== "lost") (socket as WebSocket & { terminate(): void })[what]();
      log.push([what, "returned", socket.readyState]);
    };
    const real: unknown[] = [];
    const server = createServer((sock) => {
      sock.on("error", () => {});
      sock.once("data", (head) => {
        const key = /sec-websocket-key: (\S+)/i.exec(head.toString())![1];
        const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
        sock.end(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    for (const what of ["lost", "close", "terminate"] as const) await new Promise<void>((done) => watch(what, new WebSocket(url), real, done));
    server.close();

    const log: unknown[] = [];
    const act = (_app: null, what: "lost" | "close" | "terminate") => watch(what, new WebSocket("ws://server.tear.test/"), log);
    const h = track(drive(js<null, "lost" | "close" | "terminate">({ engine: "bun", runtime: builtins(), start: () => null, act }), "client"));
    ok(await h.open());
    ok(await h.act("lost"));
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    ok(await h.deliver(ws.reset("client/0", "server", "client")));
    ok(await h.act("close"));
    ok(await h.act("terminate"));
    expect(log).toEqual(real);
    const why = "WebSocket connection to 'URL' failed: WebSocket is closed before the connection is established";
    expect(log).toEqual([
      ["lost", "returned", 0],
      ["lost", "open"],
      ["lost", 1006, "", false, 3],
      ...["close", "terminate"].flatMap((what) => [[what, "returned", 2], [what, "[object ErrorEvent]", why, true, false, 3], [what, 1006, "", false, 3]]),
    ]);
  });

  // What Node 22, 24 and 26 and Bun 1.4.4 to 1.5.0 give for each.
  for (const engine of ["bun", "node"] as const) {
    test(`a message on ${engine}'s global has the server's origin`, async () => {
      for (const [url, base, origin] of [
        ["ws://server.tear.test/room?q=1", "http://server.tear.test", "ws://server.tear.test"],
        ["ws://server.tear.test:80/", "http://server.tear.test", "ws://server.tear.test"],
        ["ws://SERVER.tear.test:8080/", "http://server.tear.test:8080", "ws://server.tear.test:8080"],
        ["ws://user:pass@server.tear.test:8080/", "http://server.tear.test:8080", "ws://server.tear.test:8080"],
        ["ws://[::1]:8080/", "http://[::1]:8080", "ws://[::1]:8080"],
        ["wss://server.tear.test:443/", "https://server.tear.test", "wss://server.tear.test"],
        ["wss://server.tear.test:8443/", "https://server.tear.test:8443", "wss://server.tear.test:8443"],
      ] as const) {
        const log: unknown[] = [];
        const act = () => {
          const socket = new WebSocket(url);
          for (const type of ["message", ...(engine === "bun" ? ["ping", "pong"] : [])]) {
            socket.addEventListener(type, (ev) => log.push([type, (ev as MessageEvent).origin]));
          }
        };
        const h = track(drive(js<null, null>({ engine, runtime: builtins(), start: () => null, act }), "client"));
        ok(await h.open({ urls: { ...URLS, server: base } }));
        ok(await h.act(null));
        ok(await h.deliver(ws.accept("client/0", "server", "client")));
        ok(await h.deliver(ws.text("client/0", "server", "client", "hi")));
        ok(await h.deliver(ws.ping("client/0", "server", "client")));
        ok(await h.deliver(ws.pong("client/0", "server", "client")));
        expect(log).toEqual(["message", ...(engine === "bun" ? ["ping", "pong"] : [])].map((type) => [type, origin]));
      }
    });

    test(`returning false from an on... handler cancels a cancelable event on Bun and not on Node (${engine})`, async () => {
      const probe = (socket: WebSocket) =>
        (["open", "message", "error", "close"] as const).map((type) => {
          socket[`on${type}`] = () => false;
          const ev = new Event(type, { cancelable: true });
          const kept = socket.dispatchEvent(ev);
          return [type, kept, ev.defaultPrevented];
        });
      const real = engine === "bun" ? probe(new WebSocket("ws://127.0.0.1:1/")) : null;
      const act = () => probe(new WebSocket("ws://server.tear.test/"));
      const h = track(drive(js<null, null>({ engine, runtime: builtins(), start: () => null, act }), "client"));
      ok(await h.open());
      const got = ok(await h.act(null)).result;
      if (real !== null) expect(got).toEqual(real);
      expect(got).toEqual(["open", "message", "error", "close"].map((type) => [type, engine !== "bun", engine === "bun"]));
    });
  }

  test("a reset before the accept fails the connection with 1006 and frees inFlight", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.reset("client/0", "server", "client", "server refused the upgrade")));
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["error"], ["close", 1006, "", false, 3]]);
  });

  // What Bun 1.4.4's own WebSocket puts on its error event. Node 26's has an empty message.
  for (const [what, answer, reason, code] of [
    ["a response", { kind: "response", status: 401, headers: {}, body: { text: "no" } }, "Expected 101 status code: 401", undefined],
    ["a reset", { kind: "reset", reason: "cut" }, "Connection ended", "ECONNRESET"],
    ["nothing serving", { kind: "reset", reason: "server isn't serving", refused: true }, "Failed to connect", "ECONNREFUSED"],
  ] as const) {
    test(`Bun's global says why ${what} refused the connection`, async () => {
      const log: unknown[] = [];
      const act = () => {
        const socket = new WebSocket("ws://server.tear.test");
        socket.onerror = (e) => {
          const { message, error } = e as ErrorEvent;
          log.push([message, (error as Error).message, (error as { code?: string }).code, socket.readyState]);
        };
        socket.onclose = (e) => log.push([e.code, e.reason, e.wasClean]);
      };
      const h = track(drive(js<null, null>({ engine: "bun", runtime: builtins(), start: () => null, act }), "client"));
      ok(await h.open());
      ok(await h.act(null));
      ok(await h.deliver({ conn: "client/0", from: "server", to: "client", ...answer } as Message));
      const message = `WebSocket connection to 'ws://server.tear.test/' failed: ${reason}`;
      expect(log).toEqual([[message, message, code, CLOSED], [1006, "", false]]);
    });
  }

  // What Node 24 and 26's own WebSocket gives for each: an error that says nothing.
  for (const [what, messages] of [
    ["a response", [{ kind: "response", status: 403, headers: {}, body: { text: "no" } }]],
    ["a streamed response", [{ kind: "response", status: 200, headers: {}, stream: true }]],
    ["a reset", [{ kind: "reset", reason: "cut" }]],
    ["nothing serving", [{ kind: "reset", reason: "server isn't serving", refused: true }]],
    ["a cut once it's open", [{ kind: "ws-accept", protocol: null }, { kind: "reset", reason: "cut" }]],
    ["its own close() while connecting", []],
  ] as const) {
    test(`Node's global gives an ErrorEvent with an empty TypeError for ${what}`, async () => {
      const log: unknown[] = [];
      const act = () => {
        const socket = new WebSocket("ws://server.tear.test");
        socket.onerror = (e) => {
          const { message, error } = e as ErrorEvent;
          log.push([e instanceof ErrorEvent, message, error instanceof TypeError, (error as Error).message, "cause" in (error as Error), socket.readyState]);
        };
        socket.onclose = (e) => log.push([e.code, e.reason, e.wasClean]);
        if (messages.length > 0) return;
        socket.close();
        log.push(["closed", socket.readyState]);
      };
      const h = track(drive(js<null, null>({ engine: "node", runtime: builtins(), start: () => null, act }), "client"));
      ok(await h.open());
      ok(await h.act(null));
      for (const m of messages) ok(await h.deliver({ conn: "client/0", from: "server", to: "client", ...m } as Message));
      expect(log).toEqual([[true, "", true, "", false, CLOSED], [1006, "", false], ...(messages.length === 0 ? [["closed", CLOSING]] : [])]);
    });
  }

  // As on Bun 1.4.5's own WebSocket. Node's is in node-engine.test.ts.
  test("an on... handler is a listener in the place it was set, and a throw doesn't stop the ones after it", async () => {
    const log: unknown[] = [];
    const types = ["open", "message", "error", "close"] as const;
    const act = () => {
      const socket = new WebSocket("ws://server.tear.test");
      for (const type of types) {
        socket.addEventListener(type, () => log.push(`${type}: before`));
        socket[`on${type}`] = function (this: WebSocket, ev: Event) {
          log.push([type, this === socket, ev.target === socket, ev.currentTarget === socket, ev.eventPhase]);
          if (type === "message") throw new Error("handler threw");
        };
        socket.addEventListener(type, () => log.push(`${type}: after`));
      }
    };
    const h = track(drive(js<null, null>({ runtime: builtins(), start: () => null, act }), "client"));
    ok(await h.open());
    ok(await h.act(null));
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    expect(failed(await h.deliver(ws.text("client/0", "server", "client", "hi"))).error.message).toContain("handler threw");
    ok(await h.act(null));
    ok(await h.deliver(ws.reset("client/1", "server", "client")));
    expect(log).toEqual(types.flatMap((type) => [`${type}: before`, [type, true, true, true, Event.AT_TARGET], `${type}: after`]));
  });

  test("Bun's reason leaves the URL's login out, but the socket's url keeps it", async () => {
    const log: unknown[] = [];
    const act = (_app: null, url: string) => {
      const socket = new WebSocket(url);
      socket.onerror = (e) => log.push([(e as ErrorEvent).message, ((e as ErrorEvent).error as Error).message, socket.url]);
    };
    const h = track(drive(js<null, string>({ engine: "bun", runtime: builtins(), start: () => null, act }), "client"));
    ok(await h.open());
    for (const [i, login] of ["user:pass@", "user@", ":pass@", "bob:s%40c@"].entries()) {
      ok(await h.act(`ws://${login}server.tear.test/room?u=a:b@c`));
      ok(await h.deliver({ conn: `client/${i}`, from: "server", to: "client", kind: "response", status: 401, headers: {}, body: { text: "no" } }));
      const message = "WebSocket connection to 'ws://server.tear.test/room?u=a:b@c' failed: Expected 101 status code: 401";
      expect(log.pop()).toEqual([message, message, `ws://${login}server.tear.test/room?u=a:b@c`]);
    }
  });

  test("closing while connecting resets the connection", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    const r = ok(await h.act({ kind: "close" }));
    expect(json(r.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "reset", reason: "aborted" }]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["error"], ["close", 1006, "", false, 3]]);
  });

  // Node 24 takes 1000 and 3000-4999, Bun 1.4.4 every code a close frame may carry.
  for (const [engine, Client, extra] of [
    ["Node", TearClientWebSocket, []],
    ["Bun", TearBunClientWebSocket, [1001, 1003, 1007, 1008, 1011, 1014]],
  ] as const) {
    test(`close() takes the codes ${engine}'s global WebSocket takes`, () => {
      const attempt = (code?: unknown, reason?: unknown): unknown => {
        const out: Message[] = [];
        const port = { node: () => "client", send: (m: Message) => void out.push(m), fail: () => {} };
        const socket = new Client(port, "client/0", "server", new SocketArguments("ws://server.tear.test/", new Headers(), []), "blob");
        socket.deliver({ ...ws.accept("client/0", "server", "client"), seq: 0n } as WireMessage);
        try {
          socket.close(code as number, reason as string);
        } catch (err) {
          return [(err as Error).constructor.name, (err as Error).name, socket.readyState, out.length];
        }
        return out.slice(1).map((m) => (m.kind === "ws-close" ? [m.code, m.reason] : m.kind));
      };
      expect(attempt()).toEqual([[1005, ""]]);
      for (const code of [1000, 3000, 4999, ...extra]) expect(attempt(code, "x")).toEqual([[code, "x"]]);
      const refused = [999, 1004, 1005, 1006, 1015, 2999, 5000, ...(engine === "Node" ? [1001, 1008, 1011] : [])];
      for (const code of [...refused, NaN, null, "x", -1, 4999.5]) expect(attempt(code)).toEqual(["DOMException", "InvalidAccessError", OPEN, 1]);
      // Codes are clamped to 16 bits, a half to the even side, and reasons are made strings.
      for (const [code, sent] of [["1000", 1000], [1000.5, 1000], [2999.5, 3000], [4998.5, 4998]]) expect(attempt(code)).toEqual([[sent, ""]]);
      if (engine === "Bun") for (const [code, sent] of [[1001.5, 1002], [3000.75, 3001]]) expect(attempt(code)).toEqual([[sent, ""]]);
      expect(attempt(1000, 123)).toEqual([[1000, "123"]]);
      expect(attempt(1000, null)).toEqual([[1000, "null"]]);
      expect(attempt(undefined, "why")).toEqual([[1000, "why"]]);
      expect(attempt(1000, "é".repeat(61))).toEqual([[1000, "é".repeat(61)]]);
      expect(attempt(1000, "é".repeat(62))).toEqual([engine === "Node" ? "DOMException" : "SyntaxError", "SyntaxError", OPEN, 1]);
    });
  }

  for (const engine of ["node", "bun"] as const) {
    test(`half a character goes out as U+FFFD in a frame and a close reason, and bytes as they are (${engine})`, async () => {
      let socket: WebSocket | null = null;
      const h = track(
        drive(
          js<null, null>({
            engine,
            runtime: builtins(),
            start: () => null,
            act: () => {
              if (socket === null) return void (socket = new WebSocket("ws://server.tear.test/"));
              for (const data of [...HALVES, { toString: () => "\ud83d" }]) socket.send(data as string);
              socket.close(4000, "\ud83d".repeat(41)); // 123 bytes, the most it takes
            },
          }),
          "client",
        ),
      );
      ok(await h.open());
      ok(await h.act(null));
      ok(await h.deliver(ws.accept("client/0", "server", "client")));
      expect(ok(await h.act(null)).out.map(carried)).toEqual(["hi \ufffd", "\ufffd hi", "👋 é", [0xed, 0xa0, 0xbd], "\ufffd", [4000, "\ufffd".repeat(41)]]);
    });
  }

  test("default binaryType matches Bun global WebSocket (nodebuffer)", async () => {
    const realSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        open: (sock) => {
          sock.sendBinary(new Uint8Array([9, 10]));
        },
        message: () => {},
      },
    });
    let realInfo: { binaryType: string; isBuffer: boolean; isBlob: boolean; bytes: number[]; earlyError: string } | null = null;
    try {
      realInfo = await new Promise((resolve, reject) => {
        const real = new WebSocket(`ws://127.0.0.1:${realSrv.port}/`);
        let earlyError = "";
        try {
          real.send("early");
        } catch (err) {
          earlyError = `${err instanceof DOMException}:${(err as DOMException).name}`;
        }
        const binaryType = real.binaryType;
        real.onmessage = (ev) => {
          const data = ev.data as unknown;
          resolve({
            binaryType,
            isBuffer: Buffer.isBuffer(data),
            isBlob: data instanceof Blob,
            bytes: Buffer.isBuffer(data) ? [...data] : [],
            earlyError,
          });
          real.close();
        };
        real.onerror = (ev) => reject(ev);
      });
    } finally {
      realSrv.stop(true);
    }

    let got: unknown = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "connect") {
              const socket = new WebSocket("ws://server.tear.test/bin");
              const binaryType = socket.binaryType;
              let earlyError = "";
              try {
                socket.send("early");
              } catch (err) {
                earlyError = `${err instanceof DOMException}:${(err as DOMException).name}`;
              }
              socket.onmessage = (ev) => {
                const data = ev.data as unknown;
                got = {
                  binaryType,
                  isBuffer: Buffer.isBuffer(data),
                  isBlob: data instanceof Blob,
                  bytes: Buffer.isBuffer(data) ? [...data] : [],
                  earlyError,
                };
              };
            }
            return got;
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    ok(await h.deliver(ws.bytes("client/0", "server", "client", [9, 10])));
    expect(ok(await h.act({ kind: "result" })).result).toEqual(realInfo);
    expect(realInfo).toEqual({
      binaryType: "nodebuffer",
      isBuffer: true,
      isBlob: false,
      bytes: [9, 10],
      earlyError: "true:InvalidStateError",
    });
  });

  test("send supports string, ArrayBuffer (another realm's too), sliced TypedArray and Blob", async () => {
    let socket: WebSocket | null = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "connect") {
              socket = new WebSocket("ws://server.tear.test/frames");
              return null;
            }
            if (a.kind === "send-all") {
              socket!.send("text");
              const ab = new Uint8Array([1, 2, 3]).buffer;
              socket!.send(ab);
              const backing = new Uint8Array([9, 4, 5, 6, 9]);
              socket!.send(backing.subarray(1, 4));
              socket!.send(new Blob([new Uint8Array([7])]));
              socket!.send(foreignBuffer);
            }
            if (a.kind === "close") socket!.close();
            // Bun can't read a file at once, and says so whatever the socket's state.
            if (a.kind === "send-file" || a.kind === "close") {
              try {
                socket!.send(Bun.file(import.meta.path));
              } catch (err) {
                return String(err);
              }
            }
            return null;
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    const r = ok(await h.act({ kind: "send-all" }));
    expect(json(r.out)).toEqual([
      { conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { text: "text" } },
      { conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { bytes: Buffer.from([1, 2, 3]).toString("base64") } },
      { conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { bytes: Buffer.from([4, 5, 6]).toString("base64") } },
      { conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { bytes: Buffer.from([7]).toString("base64") } },
      { conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { bytes: Buffer.from("ab").toString("base64") } },
    ]);
    for (const [kind, sent] of [["send-file", []], ["close", ["ws-close"]]] as const) {
      const refused = ok(await h.act({ kind }));
      expect(refused.result).toBe("Error: send cannot send a file- or S3-backed Blob synchronously; await blob.bytes() first");
      expect(refused.out.map((m) => m.kind)).toEqual([...sent]);
    }
  });

  test("an undeclared URL fails at once as unhooked-traffic", async () => {
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: (_app, url) => {
            try {
              if (url.includes("unix")) new WsSocket(url);
              else new WebSocket(url);
            } catch {
              return "caught";
            }
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    for (const [url, shown] of [
      ["wss://push.example.com/socket", "wss://push.example.com/socket"],
      ["HTTPS://push.example.com/socket", "wss://push.example.com/socket"],
      ["ws+unix:///run/push.sock:/socket", "ws+unix:///run/push.sock:/socket"],
    ] as const) {
      const r = failed(await h.act(url));
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toContain(`WebSocket to ${shown}`);
    }
  });

  test("a URL the engine's client or ws refuses throws its own error, before the protocols', and is no escape", async () => {
    const wsScheme = 'The URL\'s protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"';
    const fragment = "The URL contains a fragment identifier";
    // What Node 24 and 26, Bun 1.4.5 and 1.5.0 and ws 8.23.4 say. Null: that one takes it.
    const refused: [address: unknown, node: string, bun: string, ws: string | null][] = [
      ["nope", "TypeError: Invalid URL", "Invalid url for WebSocket nope", "Invalid URL: nope"],
      ["#hash", "TypeError: Invalid URL", "Invalid url for WebSocket #hash", "Invalid URL: #hash"],
      ["", "TypeError: Invalid URL", "Invalid url for WebSocket ", "Invalid URL: "],
      [undefined, "TypeError: Invalid URL", "Invalid url for WebSocket undefined", "Invalid URL: undefined"],
      ["FTP://bob:pw@server.tear.test/x#h", "expected a ws: or wss: url", "Wrong url scheme for WebSocket ftp://server.tear.test/x#h", wsScheme],
      ["http://bob:pw@server.tear.test/x#h", "hash", "URL has fragment component ws://server.tear.test/x#h", fragment],
      [new URL("ws://server.tear.test/x#h"), "hash", "URL has fragment component ws://server.tear.test/x#h", fragment],
      ["ws://server.tear.test/x#", "hash", "URL has fragment component ws://server.tear.test/x#", null],
      ["ws+unix:", "expected a ws: or wss: url", "Invalid url for WebSocket ws+unix: (missing unix socket path)", "The URL's pathname is empty"],
    ];
    for (const engine of ["node", "bun"] as const) {
      const act = (_app: null, [i, kind]: [number, string]) => {
        const address = refused[i]![0] as string;
        try {
          return void (kind === "ws" ? new WsSocket(address, "a b", undefined, engine) : new WebSocket(address, "a b"));
        } catch (err) {
          return [err instanceof DOMException, String(err)];
        }
      };
      const h = track(drive(js<null, [number, string]>({ runtime: builtins(), engine, start: () => null, act }), "client"));
      ok(await h.open());
      for (const [i, [, node, bun, ws]] of refused.entries()) {
        const { out, result } = ok(await h.act([i, "global"]));
        expect({ out, result }).toEqual({ out: [], result: engine === "node" ? [true, `SyntaxError: ${node}`] : [false, `SyntaxError: ${bun}`] });
        expect(ok(await h.act([i, "ws"])).result).toEqual([false, `SyntaxError: ${ws ?? "An invalid or duplicated subprotocol was specified"}`]);
      }
      await h.close();
    }
  });

  test("binaryType follows the configured engine, and the runtime when js() gets none", async () => {
    for (const engine of ["node", undefined] as const) {
      const h = track(
        drive(
          js<{ s: WebSocket | null }, { kind: string }>({
            runtime: builtins(),
            engine,
            start: () => ({ s: null }),
            act: (app, a) => {
              if (a.kind === "connect") {
                app.s = new WebSocket("ws://server.tear.test/x");
                return app.s.binaryType;
              }
              return "ok";
            },
          }),
          "client",
        ),
      );
      ok(await h.open());
      expect(ok(await h.act({ kind: "connect" })).result).toBe(engine === "node" ? "blob" : "nodebuffer");
      await h.close();
    }
  });

  test("an in-band client socket is instanceof the global WebSocket on both engines", async () => {
    for (const engine of ["node", "bun"] as const) {
      const h = track(
        drive(
          js<null, { kind: string }>({
            runtime: builtins(),
            engine,
            start: () => null,
            act: () => {
              const socket = new WebSocket("ws://server.tear.test/x");
              class Sub extends WebSocket {}
              const throwing = new Proxy(
                {},
                {
                  has: () => {
                    throw new Error("has");
                  },
                },
              );
              const values: unknown[] = [
                new Proxy({}, { has: () => true }),
                throwing,
                new Proxy(socket, { getPrototypeOf: () => null }),
                Object.getPrototypeOf(socket),
                { [Symbol.for("tear.ws.client")]: true },
              ];
              return [
                (socket as unknown) instanceof WebSocket,
                (socket as unknown) instanceof Sub,
                ({} as unknown) instanceof WebSocket,
                (null as unknown) instanceof WebSocket,
                ...values.map((v) => v instanceof WebSocket),
              ];
            },
          }),
          "client",
        ),
      );
      ok(await h.open());
      expect(ok(await h.act({ kind: "connect" })).result).toEqual([true, false, false, false, false, false, false, false, false]);
      await h.close();
    }
  });

  test("an app's subclass of the global WebSocket is its own class, and a socket, as on real Bun", async () => {
    const log: unknown[] = [];
    let socket: WebSocket | null = null;
    const act = () => void (socket = logSubclass("ws://server.tear.test/", log));
    const h = track(drive(js<null, null>({ runtime: builtins(), start: () => null, act }), "client"));
    ok(await h.open());
    ok(await h.act(null));
    const opened = ok(await h.deliver(ws.accept("client/0", "server", "client")));
    expect(json(opened.out)).toEqual([ws.text("client/0", "client", "server", "sub hi")]);
    const closing = ok(await h.deliver(ws.text("client/0", "server", "client", "sub hi")));
    expect(json(closing.out)).toEqual([ws.close("client/0", "client", "server", 1000, "bye")]);
    ok(await h.deliver(ws.close("client/0", "server", "client", 1000, "bye")));
    expect(log).toEqual(SUBCLASS_LOG);
    await h.close();
    expect(socket!.readyState).toBe(CLOSED); // it outlives the trial, as a plain socket does
  });

  test("the handshake carries the client's own headers, from the global and from ws", async () => {
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            const headers = { Authorization: "Bearer t" };
            if (a.kind === "global") new (WebSocket as unknown as new (url: string, init: object) => WebSocket)("ws://server.tear.test/x", { headers, protocols: ["v1"] });
            else if (a.kind === "ws") new WsSocket("ws://server.tear.test/x", "v1", { headers });
            else new WebSocket("ws://server.tear.test/x", "v1");
            return "ok";
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    for (const kind of ["global", "ws"]) {
      expect(ok(await h.act({ kind })).out).toMatchObject([{ kind: "ws-open", protocols: ["v1"], headers: { authorization: "Bearer t" } }]);
    }
    expect(ok(await h.act({ kind: "plain" })).out[0]).not.toHaveProperty("headers");
  });

  test("a sec-websocket-protocol header asks for subprotocols, as each engine's client and ws send them", async () => {
    for (const engine of ["node", "bun"] as const) {
      const h = track(
        drive(
          js<null, { ws: boolean; second?: boolean; protocols?: string[]; headers: Record<string, string | number | string[]> }>({
            runtime: builtins(),
            engine,
            start: () => null,
            act: (_app, a) => {
              if (a.second) new WsSocket("ws://server.tear.test/x", { headers: a.headers });
              else if (a.ws) new WsSocket("ws://server.tear.test/x", a.protocols, { headers: a.headers });
              else new (WebSocket as unknown as new (url: string, init: object) => WebSocket)("ws://server.tear.test/x", { headers: a.headers, protocols: a.protocols });
              return "ok";
            },
          }),
          "client",
        ),
      );
      ok(await h.open());
      const opened = async (ws: boolean, headers: Record<string, string | string[]>, protocols?: string[]) => {
        const { protocols: asked, headers: own } = ok(await h.act({ ws, headers, protocols })).out[0] as Extract<Message, { kind: "ws-open" }>;
        return { asked, own };
      };
      const list = { "Sec-WebSocket-Protocol": "chat, superchat" };
      for (const ws of [false, true]) expect(await opened(ws, list)).toEqual({ asked: ["chat", "superchat"], own: undefined });
      // Given both ways: Bun sends the header's, Node the header's and then the argument's, ws the argument's.
      expect((await opened(false, list, ["v1"])).asked).toEqual(engine === "bun" ? ["chat", "superchat"] : ["chat", "superchat", "v1"]);
      expect((await opened(true, list, ["v1"])).asked).toEqual(["v1"]);
      // ws takes several values for one header.
      expect((await opened(true, { "x-multi": ["a", "b"] })).own).toEqual({ "x-multi": "a, b" });
      const second = ok(await h.act({ ws: true, second: true, headers: { "x-multi": ["a", "b"], "x-n": 5 } })).out;
      expect(second).toMatchObject([{ protocols: [], headers: { "x-multi": "a, b", "x-n": "5" } }]);
      await h.close();
    }
  });

  test("the global WebSocket reads its protocols and checks the server's answer as real Bun does", async () => {
    const real = await realHandshakes();
    const logs = HANDSHAKES.map((): unknown[] => []);
    const act = (_app: null, i: number) => void shake("ws://server.tear.test/x", i, logs[i]!);
    const h = track(drive(js<null, number>({ runtime: builtins(), start: () => null, act }), "client"));
    ok(await h.open());
    for (const [i, [protocols, answer]] of HANDSHAKES.entries()) {
      const [open] = ok(await h.act(i)).out as Extract<Message, { kind: "ws-open" }>[];
      if (open !== undefined) ok(await h.deliver(ws.accept(open.conn, "server", "client", answer)));
      const label = `${i} ${protocols}`;
      expect({ label, asked: open?.protocols.join(", "), log: logs[i] }).toEqual({ label, ...real[i] } as never);
    }
  });

  test("the configured engine decides how a global WebSocket reads its arguments, whatever runs the host", async () => {
    const cases: [arg: () => unknown, node: string[] | string, bun: string[] | string][] = [
      [() => ({ protocols: null }), ["null"], []],
      [() => ({ protocols: null, protocol: "p" }), ["null"], ["p"]],
      [() => ({ protocol: "p" }), [], ["p"]],
      [() => ({ protocol: "a b" }), [], "SyntaxError"],
      [() => ({ protocols: ["p"], headers: { "Sec-WebSocket-Protocol": "h" } }), ["h", "p"], ["h"]],
      [() => ({ protocols: ["p"], headers: { "Sec-WebSocket-Protocol": "" } }), ["p"], []],
      [() => ({ [Symbol.iterator]: null, protocols: ["p"] }), "TypeError", ["p"]],
      [() => ({ protocols: new Date(0) }), "SyntaxError", "TypeError"],
    ];
    for (const engine of ["node", "bun"] as const) {
      const act = (_app: null, i: number) => {
        try {
          return void new WebSocket("ws://server.tear.test/x", cases[i]![0]() as string[]);
        } catch (err) {
          return (err as Error).name;
        }
      };
      const h = track(drive(js<null, number>({ runtime: builtins(), engine, start: () => null, act }), "client"));
      ok(await h.open());
      for (const [i, [arg, node, bun]] of cases.entries()) {
        const { out, result } = ok(await h.act(i));
        expect([String(arg), result ?? (out[0] as Extract<Message, { kind: "ws-open" }>).protocols]).toEqual([String(arg), engine === "node" ? node : bun]);
      }
      await h.close();
    }
  });

  test("bad arguments throw before the destination is looked at, so they're no escape, and take no connection", async () => {
    const bad: [args: unknown[], name: string][] = [
      [["bad token"], "SyntaxError"],
      [[["a", "A"]], "SyntaxError"],
      [[[Symbol("s")]], "TypeError"],
      [[{ headers: { "a b": "bad name" } }], "TypeError"],
      [[{ get headers() { throw new RangeError("the app's own"); } }], "RangeError"],
    ];
    for (const engine of ["node", "bun"] as const) {
      const attempt = ([url, i]: [string, number]) => {
        try {
          return void new WebSocket(url, ...(bad[i]?.[0] as [string] | undefined ?? []));
        } catch (err) {
          return (err as Error).name;
        }
      };
      const act = (_app: null, a: [string, number]) => attempt(a);
      const h = track(drive(js<null, [string, number]>({ runtime: builtins(), engine, start: () => null, act }), "client"));
      ok(await h.open());
      for (const url of ["ws://127.0.0.1:1/", "ws://server.tear.test/x"]) {
        for (const [i, [, name]] of bad.entries()) {
          const { out, result } = ok(await h.act([url, i]));
          expect({ url, i, out, result }).toEqual({ url, i, out: [], result: name });
          expect(attempt([url, i])).toBe(name); // between turns, too
        }
      }
      expect(ok(await h.act(["ws://server.tear.test/x", -1])).out).toMatchObject([{ kind: "ws-open", conn: "client/0" }]);
      expect(failed(await h.act(["ws://127.0.0.1:1/", -1])).error.kind).toBe("unhooked-traffic");
      // Good ones between turns are, with no runtime's clock in charge too.
      const resume = suspendTimeHandler();
      expect(attempt(["ws://server.tear.test/x", -1])).toBe("SystemFailure");
      resume();
      expect(failed(await h.act(["ws://server.tear.test/x", 0])).error.kind).toBe("unhooked-traffic");
      await h.close();
    }
  });

  for (const engine of ["node", "bun"] as const) {
    test(`a global WebSocket fails as the configured engine's does for a bad subprotocol, its own or the server's (${engine})`, async () => {
      const log: unknown[] = [];
      const act = (_app: null, protocols: string[]) => {
        try {
          const socket = new WebSocket("ws://server.tear.test/x", protocols);
          socket.onopen = () => log.push("open");
          socket.onerror = (ev) => log.push([(ev as ErrorEvent).message, socket.readyState, socket.protocol]);
          socket.onclose = (ev) => log.push([ev.code, ev.reason, ev.wasClean, socket.readyState]);
          return null;
        } catch (err) {
          return [err instanceof DOMException, String(err)];
        }
      };
      const h = track(drive(js<null, string[]>({ runtime: builtins(), engine, start: () => null, act }), "client"));
      ok(await h.open());
      const bun = engine === "bun";
      const invalid = [true, "SyntaxError: Invalid Sec-WebSocket-Protocol value"];
      for (const [protocols, error] of [
        [["a b"], "SyntaxError: Wrong protocol for WebSocket 'a b'"],
        [["a", "A"], "SyntaxError: WebSocket protocols contain duplicates: 'A'"],
      ] as const) {
        const { out, result } = ok(await h.act(protocols));
        expect({ out, result }).toEqual({ out: [], result: bun ? [false, error] : invalid });
      }
      // Node 24 breaks on an answer to nothing (an uncaught TypeError of undici's); Node 26 fails the handshake.
      for (const [protocols, answer, why] of [
        [[], "a", "Mismatch"],
        [["a"], "b", "Mismatch"],
        [["a"], null, "Missing"],
        [["a"], " ", "Mismatch"],
      ] as const) {
        const { conn } = ok(await h.act(protocols)).out[0]!;
        const { out } = ok(await h.deliver(ws.accept(conn, "server", "client", answer)));
        expect(json(out)).toEqual([ws.reset(conn, "client", "server", "subprotocol")]); // so the server's side closes too
        const message = bun ? `WebSocket connection to 'ws://server.tear.test/x' failed: ${why} client protocol` : "";
        expect(log.splice(0)).toEqual([[message, CLOSED, ""], [1006, "", false, CLOSED]]);
        ok(await h.deliver(ws.text(conn, "server", "client", "late"))); // on its way already: dropped
      }
      expect(log).toEqual([]);
    });
  }

  test("the handshake's headers are the ones each engine's client and ws write", async () => {
    type Init = { headers?: Record<string, unknown>; origin?: string; auth?: string; protocol?: string };
    const url = "ws://server.tear.test/x";
    const login = "ws://bob:s%40c@server.tear.test/x";
    const basic = { authorization: `Basic ${Buffer.from("bob:s@c").toString("base64")}` };
    for (const engine of ["node", "bun"] as const) {
      const h = track(
        drive(
          js<null, { ws: boolean; url: string; init?: Init | null; undefinedHeader?: boolean }>({
            runtime: builtins(),
            engine,
            start: () => null,
            act: (_app, a) => {
              const init = a.undefinedHeader ? { headers: { "x-a": undefined, "x-b": "1" } } : a.init;
              try {
                if (a.ws) new WsSocket(a.url, init as object, undefined, engine);
                else new (WebSocket as unknown as new (url: string, init?: object | null) => object)(a.url, init);
              } catch (err) {
                return String(err);
              }
              return "ok";
            },
          }),
          "client",
        ),
      );
      ok(await h.open());
      const sent = async (ws: boolean, url: string, init?: Init | null) => {
        const { url: to, protocols, headers = {} } = ok(await h.act({ ws, url, ...(init === undefined ? {} : { init }) })).out[0] as Extract<Message, { kind: "ws-open" }>;
        expect(to).toBe("ws://server.tear.test/x"); // a login is never in the URL a server sees
        return { protocols, headers };
      };
      // ws writes headers from its options too; the global WebSocket has no such options.
      expect((await sent(true, url, { origin: "https://app.test", auth: "bob:s@c" })).headers).toEqual({ origin: "https://app.test", ...basic });
      expect((await sent(false, url, { origin: "https://app.test", auth: "bob:s@c" })).headers).toEqual({});
      // A login in the URL: Node's global leaves it out, and Bun's ws leaves it percent-encoded. The app's own header wins.
      expect((await sent(true, login)).headers).toEqual(engine === "bun" ? { authorization: `Basic ${Buffer.from("bob:s%40c").toString("base64")}` } : basic);
      expect((await sent(false, login)).headers).toEqual(engine === "bun" ? basic : {});
      for (const ws of [false, true]) expect((await sent(ws, login, { headers: { Authorization: "Bearer t" } })).headers).toEqual({ authorization: "Bearer t" });
      // Node's global writes its own Host.
      expect((await sent(true, url, { headers: { Host: "custom.host" } })).headers).toEqual({ host: "custom.host" });
      expect((await sent(false, url, { headers: { Host: "custom.host" } })).headers).toEqual(engine === "bun" ? { host: "custom.host" } : {});
      // One name in two cases: ws sends the last, a Headers both.
      expect((await sent(true, url, { headers: { "X-A": "1", "x-a": "2" } })).headers).toEqual({ "x-a": "2" });
      expect((await sent(false, url, { headers: { "X-A": "1", "x-a": "2" } })).headers).toEqual({ "x-a": "1, 2" });
      // Only Bun reads a single `protocol`.
      expect((await sent(false, url, { protocol: "v1" })).protocols).toEqual(engine === "bun" ? ["v1"] : []);
      // An undefined value: ws leaves it out on Bun, and throws on Node.
      const missing = ok(await h.act({ ws: true, url, undefinedHeader: true }));
      if (engine === "bun") expect(missing.out).toMatchObject([{ headers: { "x-b": "1" } }]);
      else expect(missing).toMatchObject({ out: [], result: 'TypeError: Invalid value "undefined" for header "x-a"' });
      await h.close();
    }
  });

  describe("ws's handshake", () => {
    // As an app imports it, so the host's engine decides.
    const mod = { WebSocket: class extends WsSocket {} };
    wrapWs(mod);
    type Args = [protocols?: unknown, options?: unknown];
    const connect = (url: string, args: Args) => new mod.WebSocket(url, ...(args as []));

    /** What each of `cases` sends: its `ws-open`, or the error it throws instead. */
    async function opened(engine: "node" | "bun", cases: (() => unknown)[]) {
      const act = (_app: null, i: number) => {
        try {
          return void cases[i]!();
        } catch (err) {
          return String(err);
        }
      };
      const h = track(drive(js<null, number>({ runtime: builtins(), engine, start: () => null, act }), "client"));
      ok(await h.open());
      const all: (Extract<Message, { kind: "ws-open" }> | string)[] = [];
      for (const i of cases.keys()) {
        const { out, result } = ok(await h.act(i));
        expect(out).toHaveLength(typeof result === "string" ? 0 : 1);
        all.push(typeof result === "string" ? result : (out[0] as Extract<Message, { kind: "ws-open" }>));
      }
      await h.close();
      return all;
    }

    const header = { headers: { "Sec-WebSocket-Protocol": "h" } };
    const asked: [Args, string[]][] = [
      [[{ protocols: "chat" }], ["chat"]],
      [[{ protocols: ["a", "b"] }], ["a", "b"]],
      [[undefined, { protocols: ["a", "b"] }], ["a", "b"]],
      [[{ protocols: ["a", "A", "!#$%&'*+-.^_`|~09"] }], ["a", "A", "!#$%&'*+-.^_`|~09"]],
      [[{ protocols: [] }], []],
      [[{ protocols: undefined }], []],
      [[{ protocol: "p" }], []],
      // The argument wins, an empty one too, and options that come second are the only ones.
      [["x", { protocols: "a" }], ["x"]],
      [[["x", "y"], { protocols: "a" }], ["x", "y"]],
      [[[], { protocols: "a" }], []],
      [[{}, { protocols: "a" }], []],
      // Both win over the header, unless they ask for none.
      [[{ protocols: "a", ...header }], ["a"]],
      [[undefined, { protocols: ["a", "b"], ...header }], ["a", "b"]],
      [[{ protocols: [], ...header }], ["h"]],
    ];
    const refused = ["", null, 5, "a,b", "a b", " a", "a/b", "caf\u00e9", "a\r\nx: 1", ["a", "a"], ["a", ""], ["a,b"], [5], [["a"]]];

    for (const engine of ["node", "bun"] as const) {
      test(`asks for the subprotocols in its argument, or else in its options (${engine})`, async () => {
        const all = await opened(engine, asked.map(([args]) => () => connect("ws://server.tear.test/x", args)));
        expect(all.map((m) => (typeof m === "string" ? m : m.protocols))).toEqual(asked.map(([, want]) => want));
      });

      test(`throws for a subprotocol that isn't a token or is there twice, and connects nothing (${engine})`, async () => {
        // A Set is taken for options as the argument, and for one subprotocol in the options.
        const forms = [...refused.flatMap((p): Args[] => [[p], [{ protocols: p }], [undefined, { protocols: p }], [p, { protocols: "a" }]]), [{ protocols: new Set(["a"]) }] as Args];
        const all = await opened(engine, forms.map((args) => () => connect("ws://server.tear.test/x", args)));
        expect(all).toEqual(forms.map(() => "SyntaxError: An invalid or duplicated subprotocol was specified"));
      });
    }

    // What ws 8.23.4 does on Node 24 and 26, and Bun's own ws on 1.4.4, 1.4.5 and 1.5.0.
    for (const engine of ["node", "bun"] as const) {
      test(`fails unless the server answers with a subprotocol it asked for (${engine})`, async () => {
        const [none, wrong, unasked] = ["Server sent no subprotocol", "Server sent an invalid subprotocol", "Server sent a subprotocol but none was requested"];
        const cases: [args: Args, answer: string | null, error?: string][] = [
          [[], null],
          [[], "a", unasked],
          [[], "", unasked],
          [["a"], "a"],
          [[["a", "b"]], "b"],
          [[["a", "b"]], null, none],
          [[["a", "b"]], "c", wrong],
          [[["a", "b"]], "A", wrong],
          [[["a", "b"]], "a, b", wrong],
          [[["a", "b"]], "", wrong],
          [[["a", "b"]], " \ta\t "],
          [[["a", "b"]], " ", wrong],
          [[["a", "b"]], "a\u00a0", wrong],
          [[{ protocols: "a", ...header }], "a"],
          [[{ protocols: "a", ...header }], "h", wrong],
          // What only a header asks for doesn't count.
          [[header], null],
          [[header], "h", unasked],
        ];
        const log: unknown[] = [];
        const act = (_app: null, i: number) => {
          const socket = connect("ws://server.tear.test/x", cases[i]![0]);
          const state = () => [socket.readyState, socket.protocol];
          socket.on("open", () => log.push(["open", ...state()]));
          socket.on("error", (err: Error) => log.push([String(err), Object.keys(err), ...state()]));
          socket.on("close", (code: number, reason: Buffer) => log.push(["close", code, reason.toString(), ...state()]));
        };
        const h = track(drive(js<null, number>({ runtime: builtins(), engine, start: () => null, act }), "client"));
        ok(await h.open());
        for (const [i, [args, answer, error]] of cases.entries()) {
          const { conn } = ok(await h.act(i)).out[0]!;
          const { out } = ok(await h.deliver(ws.accept(conn, "server", "client", answer)));
          const failure = [[`Error: ${error}`, [], CLOSING, ""], ["close", 1006, "", CLOSED, ""]];
          expect({ args, answer, log: log.splice(0), out: json(out) }).toEqual({
            args,
            answer,
            log: error === undefined ? [["open", OPEN, answer?.trim() ?? ""]] : failure,
            out: error === undefined ? [] : [ws.reset(conn, "client", "server", "subprotocol")],
          });
        }
      });
    }

    test("keeps the subprotocols it was given, whatever the app does to the array next", async () => {
      const forms: ((list: string[]) => Args)[] = [
        (list) => [list],
        (list) => [{ protocols: list }],
        (list) => [undefined, { protocols: list }],
        // It reads the array only once the headers' getters have run.
        (list) => ((list[0] = "z"), [list, { headers: { get x() { return (list[0] = "a"), "1"; } } }]),
      ];
      for (const engine of ["node", "bun"] as const) {
        const log: string[] = [];
        const act = (_app: null, i: number) => {
          const list = ["a"];
          const socket = connect("ws://server.tear.test/x", forms[i]!(list));
          list[0] = "b";
          list.push("c");
          socket.on("open", () => log.push(`open ${socket.protocol}`));
          socket.on("error", (err: Error) => log.push(err.message));
        };
        const h = track(drive(js<null, number>({ runtime: builtins(), engine, start: () => null, act }), "client"));
        ok(await h.open());
        for (const i of forms.keys()) {
          for (const [answer, end] of [["a", "open a"], ["b", "Server sent an invalid subprotocol"]] as const) {
            const { conn, protocols } = ok(await h.act(i)).out[0] as Extract<Message, { kind: "ws-open" }>;
            ok(await h.deliver(ws.accept(conn, "server", "client", answer)));
            expect({ engine, i, protocols, log: log.splice(0) }).toEqual({ engine, i, protocols: ["a"], log: [end] });
          }
        }
        await h.close();
      }
    });

    test("reads its address once, snapshots options before stringifying it, and skips overridden headers", async () => {
      const log: string[] = [];
      const read = <T>(name: string, value: T): T => (log.push(name), value);
      let currentAuth = "u:1";
      const address = {
        toString: () => {
          currentAuth = "u:2";
          return log.includes("address") ? read("address again", "nope") : read("address", "ws://server.tear.test/x");
        },
      };
      const options = (protocols: string) => ({
        get protocols() { return read("protocols", protocols); },
        get headers() { return read("headers", { get x() { return read("x", "1"); } }); },
        get auth() { return read("auth", currentAuth); },
        get origin() { return read("origin", "https://o"); },
      });
      for (const engine of ["node", "bun"] as const) {
        currentAuth = "u:1";
        const [sent, refused, overridden, lowerProto, lowerOrigin] = await opened(engine, [
          () => connect(address as unknown as string, [options("a")]),
          () => connect("ws://server.tear.test/x", [options("a b")]),
          () => connect("ws://server.tear.test/x", [
            "a",
            {
              origin: "https://o",
              headers: {
                "Sec-WebSocket-Protocol": Symbol() as unknown as string,
                Origin: Symbol() as unknown as string,
              },
            },
          ]),
          () => connect("ws://server.tear.test/x", [
            "a",
            { headers: { "sec-websocket-protocol": undefined as unknown as string } },
          ]),
          () => connect("ws://server.tear.test/x", [
            { origin: "https://o", headers: { origin: Symbol() as unknown as string } },
          ]),
        ]);
        expect(sent).toMatchObject({
          url: "ws://server.tear.test/x",
          protocols: ["a"],
          headers: { x: "1", origin: "https://o", authorization: `Basic ${Buffer.from("u:1").toString("base64")}` },
        });
        expect(refused).toBe("SyntaxError: An invalid or duplicated subprotocol was specified"); // once it has read them all
        expect(overridden).toMatchObject({
          url: "ws://server.tear.test/x",
          protocols: ["a"],
          headers: { origin: "https://o" },
        });
        if (engine === "node") {
          expect(lowerProto).toBe('TypeError: Invalid value "undefined" for header "sec-websocket-protocol"');
          expect(String(lowerOrigin)).toStartWith("TypeError:");
        } else {
          expect(lowerProto).toMatchObject({ url: "ws://server.tear.test/x", protocols: ["a"] });
          expect(lowerOrigin).toMatchObject({ url: "ws://server.tear.test/x", headers: { origin: "https://o" } });
        }
        expect(log.splice(0)).toEqual(["protocols", "headers", "auth", "origin", "address", "x", "protocols", "headers", "auth", "origin", "x"]);
      }
    });

    // Over a subprotocol, ws on Node waits for the TCP socket to close. For the rest it doesn't, nor does Bun's ws.
    test("closes after what an error listener starts on Node if the subprotocol is why, and before it otherwise", async () => {
      const failures: [answer: (conn: string) => Message, late: boolean][] = [
        [(conn) => ws.accept(conn, "server", "client", "b"), true],
        [(conn) => ws.accept(conn, "server", "client"), true],
        [(conn) => ({ conn, from: "server", to: "client", kind: "response", status: 403, headers: {}, body: { text: "" } }), false],
        [(conn) => ws.reset(conn, "server", "client"), false],
      ];
      for (const engine of ["node", "bun"] as const) {
        const log: string[] = [];
        const act = () => {
          const socket = connect("ws://server.tear.test/x", ["a"]);
          const note = (what: string) => log.push(`${what} ${socket.readyState}`);
          socket.on("close", () => note("close"));
          socket.on("error", () => {
            note("error");
            socket.send("xyz", (err?: Error) => {
              note(`sent: ${err?.message}`);
              socket.ping("p", undefined, () => note("pinged"));
            });
            setImmediate(() => note("immediate"));
          });
        };
        const h = track(drive(js<null, null>({ runtime: builtins(), engine, start: () => null, act }), "client"));
        ok(await h.open());
        for (const [answer, late] of failures) {
          const { conn } = ok(await h.act(null)).out[0]!;
          ok(await h.deliver(answer(conn)));
          const own = (state: number) => [`sent: WebSocket is not open: readyState 2 (CLOSING) ${state}`, `pinged ${state}`, `immediate ${state}`];
          const [error, close] = [`error ${CLOSING}`, `close ${CLOSED}`];
          expect({ engine, late, log: log.splice(0) }).toEqual({ engine, late, log: engine === "node" && late ? [error, ...own(CLOSING), close] : [error, close, ...own(CLOSED)] });
        }
        await h.close();
      }
    });

    test("sends the login in place of an empty Authorization header on Node, and the empty header on Bun", async () => {
      const login = "ws://bob:s%40c@server.tear.test/x";
      const plain = "ws://server.tear.test/x";
      const basic = (s: string) => `Basic ${Buffer.from(s).toString("base64")}`;
      const cases: [url: string, options: object, node: string | undefined, bun: string | undefined][] = [
        [login, { headers: { Authorization: "" } }, basic("bob:s@c"), ""],
        // An array is a header, an empty one too. Bun joins it.
        [login, { headers: { Authorization: [] } }, undefined, undefined],
        [login, { headers: { Authorization: [""] } }, "", ""],
        [login, { headers: { Authorization: [null] } }, "null", ""],
        [login, { headers: { Authorization: [undefined] } }, "undefined", ""],
        [login, { headers: { Authorization: ["a", null, "b"] } }, "a, null, b", "a, , b"],
        [plain, { headers: { Authorization: [] }, auth: "al:p" }, undefined, undefined],
        [login, { headers: { authorization: "" } }, basic("bob:s@c"), ""],
        [login, { headers: { Authorization: null } }, basic("bob:s@c"), "null"],
        [login, { headers: { Authorization: "Bearer t", authorization: "" } }, basic("bob:s@c"), ""],
        [login, { headers: { Authorization: "", authorization: "Bearer t" } }, "Bearer t", "Bearer t"],
        [login, { headers: { Authorization: "Bearer t" } }, "Bearer t", "Bearer t"],
        [plain, { headers: { Authorization: "" }, auth: "al:p" }, basic("al:p"), ""],
        [plain, { headers: { Authorization: "" } }, "", ""],
      ];
      for (const engine of ["node", "bun"] as const) {
        const all = await opened(engine, cases.map(([url, options]) => () => connect(url, [options])));
        expect(all.map((m) => (typeof m === "string" ? m : m.headers?.["authorization"]))).toEqual(cases.map(([, , node, bun]) => (engine === "bun" ? bun : node)));
      }
    });

    test("a login that isn't UTF-8 goes out as its bytes from Bun's global, and as U+FFFD from Node's ws", async () => {
      const cases = [
        // in the URL, from Bun's global, from Node's ws
        ["u:%ff", "u:\xff", "u:\ufffd"],
        ["%ff:p", "\xff:p", "\ufffd:p"],
        ["u:%c3%a9%80", "u:\xc3\xa9\x80", "u:\u00e9\ufffd"],
        ["u:%ed%a0%80", "u:\xed\xa0\x80", "u:\ufffd\ufffd\ufffd"],
        ["u:%25%zz%4", "u:%%zz%4", "u:%%zz%4"],
      ] as const;
      const at = (login: string) => `ws://${login}@server.tear.test/x`;
      const hex = (all: Awaited<ReturnType<typeof opened>>) =>
        all.map((m) => Buffer.from(String((m as Extract<Message, { kind: "ws-open" }>).headers?.["authorization"]).replace("Basic ", ""), "base64").toString("hex"));
      expect(hex(await opened("bun", cases.map(([login]) => () => void new WebSocket(at(login)))))).toEqual(cases.map(([, bytes]) => Buffer.from(bytes, "latin1").toString("hex")));
      expect(hex(await opened("bun", cases.map(([login]) => () => connect(at(login), []))))).toEqual(cases.map(([login]) => Buffer.from(login).toString("hex")));
      expect(hex(await opened("node", cases.map(([login]) => () => connect(at(login), []))))).toEqual(cases.map(([, , text]) => Buffer.from(text).toString("hex")));
    });

    test("sends the URL's login percent-decoded on Node, and as the URL has it on Bun", async () => {
      const logins = [
        // in the URL, decoded, as the URL has it
        ["bob:secret", "bob:secret", "bob:secret"],
        ["bob:s%40c", "bob:s@c", "bob:s%40c"],
        ["b%3Aob:s%25c%20d", "b:ob:s%c d", "b%3Aob:s%25c%20d"],
        ["bob:caf\u00e9", "bob:caf\u00e9", "bob:caf%C3%A9"],
        ["bob%20x", "bob x:", "bob%20x:"],
        [":s%40c", ":s@c", ":s%40c"],
      ] as const;
      const at = (login: string) => `ws://${login}@server.tear.test/x`;
      const authorization = (all: Awaited<ReturnType<typeof opened>>) =>
        all.map((m) => {
          const value = typeof m === "string" ? m : m.headers?.["authorization"];
          return typeof value === "string" && value.startsWith("Basic ") ? Buffer.from(value.slice(6), "base64").toString() : value;
        });
      for (const engine of ["node", "bun"] as const) {
        const want = logins.map(([, decoded, raw]) => (engine === "bun" ? raw : decoded));
        expect(authorization(await opened(engine, logins.map(([login]) => () => connect(at(login), []))))).toEqual(want);
        // It wins over `auth`, which goes out as it is, and loses to the app's header.
        expect(authorization(await opened(engine, logins.map(([login]) => () => connect(at(login), [{ auth: "al:p%40" }]))))).toEqual(want);
        expect(
          authorization(
            await opened(engine, [
              () => connect("ws://server.tear.test/x", [{ auth: "al:p%40" }]),
              () => connect(at("bob:s%40c"), [{ headers: { Authorization: "Bearer t" } }]),
            ]),
          ),
        ).toEqual(["al:p%40", "Bearer t"]);
        // Bun's global decodes it, unlike Bun's ws. Node's leaves it out.
        expect(authorization(await opened(engine, logins.map(([login]) => () => void new WebSocket(at(login)))))).toEqual(
          logins.map(([, decoded]) => (engine === "bun" ? decoded : undefined)),
        );
      }
    });
  });

  test("ws's protocol is the one the server chose, on both sides, and empty until then", async () => {
    let socket: WsSocket | null = null;
    const c = track(
      drive(
        js<null, { protocols: string[] }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => (socket = new WsSocket("ws://server.tear.test/x", a)).protocol,
          observe: () => socket?.protocol,
        }),
        "client",
      ),
    );
    ok(await c.open());
    const seen: string[] = [];
    const s = track(
      drive(
        js<null, null>({
          runtime: builtins(),
          start: () => {
            new WsServer({ port: 80, handleProtocols: (offered) => [...offered].at(-1)! }).on("connection", (peer: WsSocket) => seen.push(peer.protocol));
            return null;
          },
          act: () => null,
        }),
        "server",
      ),
    );
    ok(await s.open());
    for (const [protocols, chosen] of [[["a", "b"], "b"], [[], ""]] as const) {
      const { out, result } = ok(await c.act({ protocols }));
      expect(result).toBe("");
      const accept = ok(await s.deliver(out[0] as Message)).out[0] as Message;
      expect(accept).toMatchObject({ kind: "ws-accept", protocol: chosen || null });
      ok(await c.deliver(accept));
      expect(ok(await c.settle()).result).toBe(chosen);
      expect(seen.pop()).toBe(chosen);
    }
  });

  // As ws 8.23.4 and Bun's own ws do.
  test("a WebSocketServer answers with what handleProtocols returns, and with the first subprotocol only without one", async () => {
    let calls = 0;
    const returns = (value: unknown) => () => (calls++, value as string);
    const cases: [handler: (() => string) | undefined, answer: string | null][] = [
      [undefined, "a"],
      [returns("b"), "b"],
      [returns("c"), "c"], // not offered: the client refuses it
      [returns(" a\t"), " a\t"], // as it is: the client's parser drops the spaces
      [returns(undefined), null],
      [returns(null), null],
      [returns(false), null],
      [returns(""), null],
    ];
    const chosen: string[] = [];
    const start = () => {
      for (const [i, [handleProtocols]] of cases.entries()) {
        new WsServer({ path: `/${i}`, ...(handleProtocols && { handleProtocols }) }).on("connection", (peer: WsSocket) => chosen.push(peer.protocol));
      }
      return null;
    };
    const h = track(drive(js<null, null>({ runtime: builtins(), start, act: () => null }), "server"));
    ok(await h.open());
    for (const [i, [handler, answer]] of cases.entries()) {
      for (const [offered, want] of [[["a", "b"], answer], [[], null]] as const) {
        const before = calls;
        const { out } = ok(await h.deliver(ws.open(`c/${i}-${offered.length}`, "c", "server", `ws://server.tear.test/${i}`, [...offered])));
        expect(out).toMatchObject([{ kind: "ws-accept", protocol: want }]);
        expect(chosen.splice(0)).toEqual([want ?? ""]);
        expect(calls - before).toBe(handler !== undefined && offered.length > 0 ? 1 : 0);
      }
    }
  });

  test("terminate() is on Bun's global WebSocket only, and closes it with 1006 after the call returns", async () => {
    for (const engine of ["node", "bun"] as const) {
      for (const state of ["connecting", "open"] as const) {
        const log: unknown[] = [];
        let socket: (WebSocket & { terminate?(): void }) | null = null;
        const h = track(
          drive(
            js<null, { kind: string }>({
              runtime: builtins(),
              engine,
              start: () => null,
              act: (_app, a) => {
                if (a.kind === "connect") {
                  const s = (socket = new WebSocket("ws://server.tear.test/x"));
                  s.onerror = () => log.push(["error", s.readyState]);
                  s.onclose = (e) => log.push(["close", e.code, e.wasClean, s.readyState]);
                  return "terminate" in s;
                }
                if (a.kind === "terminate") {
                  socket!.terminate!();
                  return [socket!.readyState, log.length];
                }
                return log;
              },
            }),
            "client",
          ),
        );
        ok(await h.open());
        expect(ok(await h.act({ kind: "connect" })).result).toBe(engine === "bun");
        if (engine === "node") continue;
        if (state === "open") ok(await h.deliver(ws.accept("client/0", "server", "client")));
        const terminated = ok(await h.act({ kind: "terminate" }));
        expect(terminated.result).toEqual([2, 0]);
        expect(json(terminated.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "reset", reason: "terminated" }]);
        expect(ok(await h.act({ kind: "log" })).result).toEqual([...(state === "connecting" ? [["error", 3]] : []), ["close", 1006, false, 3]]);
      }
    }
  });
});

describe("pause() and resume()", () => {
  type Pausable = { readyState: number; isPaused: boolean; pause(): unknown; resume(): unknown; terminate(): void; close(code?: number, reason?: string): void };
  /** What the other side does: a frame it sends, its close, or a cut. */
  type Peer = "a" | "b" | "ping" | "close" | "cut";
  type Step = Peer[] | ((s: Pausable) => unknown);
  const pause = (s: Pausable) => [s.pause(), s.isPaused];
  const resume = (s: Pausable) => [s.resume(), s.isPaused];
  const close = (s: Pausable) => [s.close(4001, "mine"), s.readyState, s.isPaused];
  const terminate = (s: Pausable) => s.terminate();

  /** What each step of an open socket's life shows: what the app's calls return, and the events by the time all is quiet. */
  const SCENARIOS: Record<string, { steps: Step[]; global: unknown[]; ws: unknown[] }> = {
    "frames wait, in order": {
      steps: [pause, ["a", "ping", "b"], resume, ["a"]],
      global: [[true, true], [true, false], "a", "ping", "b", "a"],
      ws: [[undefined, true], [undefined, false], "a", "ping", "b", "a"],
    },
    "a close waits behind them": {
      steps: [pause, ["a", "close"], (s) => s.readyState, resume, pause, resume],
      global: [[true, true], OPEN, [true, false], "a", "close 4000", [false, false], [false, false]],
      ws: [[undefined, true], OPEN, [undefined, false], "a", "close 4000", [undefined, false], [undefined, false]],
    },
    "resume() and pause() again": {
      steps: [pause, ["a", "b"], (s) => [s.resume(), s.pause(), s.isPaused], resume],
      global: [[true, true], [true, true, true], [true, false], "a", "b"],
      ws: [[undefined, true], [undefined, undefined, true], [undefined, false], "a", "b"],
    },
    "close() while paused": {
      steps: [pause, ["a", "ping"], close, resume],
      global: [[true, true], [undefined, CLOSING, false], "close 4001", [false, false]],
      ws: [[undefined, true], [undefined, CLOSING, true], [undefined, false], "a", "ping", "close 4001"],
    },
    "close() while paused, after the other side's": {
      steps: [pause, ["a", "close"], close, resume],
      global: [[true, true], [undefined, CLOSING, false], "close 4000", [false, false]],
      ws: [[undefined, true], [undefined, CLOSING, true], [undefined, false], "a", "close 4000"],
    },
    "terminate() while paused": {
      steps: [pause, ["a"], terminate],
      global: [[true, true], undefined, "close 1006"],
      ws: [[undefined, true], undefined, "close 1006"],
    },
  };

  const listen = (s: any, log: unknown[]): Pausable => {
    const on = (type: string, call: (...args: any[]) => unknown) => (s instanceof EventTarget ? s.addEventListener(type, call) : s.on(type, call));
    on("message", (m: MessageEvent | Buffer) => log.push(String(s instanceof EventTarget ? (m as MessageEvent).data : m)));
    on("ping", () => log.push("ping"));
    on("close", (e: CloseEvent | number) => log.push(`close ${typeof e === "number" ? e : e.code}`));
    return s;
  };

  for (const kind of ["global", "ws"] as const) {
    for (const [name, { steps, [kind]: expected }] of Object.entries(SCENARIOS)) {
      test(`${name}, as on real Bun (${kind})`, async () => {
        const { WebSocket: Ws } = await import("ws");
        const make = (url: string, log: unknown[]) => listen(kind === "global" ? new WebSocket(url) : new Ws(url), log);

        const inBand: unknown[] = [];
        let socket: Pausable;
        let run: () => unknown = () => void (socket = make("ws://server.tear.test/", inBand));
        const h = track(drive(js<null, null>({ engine: "bun", runtime: builtins(), start: () => null, act: () => run() }), "client"));
        ok(await h.open());
        ok(await h.act(null));
        ok(await h.deliver(ws.accept("client/0", "server", "client")));
        const at = ["client/0", "server", "client"] as const;
        for (const step of steps) {
          if (typeof step === "function") {
            run = () => void inBand.push(step(socket));
            const { out } = ok(await h.act(null));
            // The server answers a close with its own.
            for (const m of out) if (m.kind === "ws-close" && m.code === 4001) ok(await h.deliver(ws.close(...at, 4001, "mine")));
          } else for (const what of step) ok(await h.deliver(what === "ping" ? ws.ping(...at) : what === "close" ? ws.close(...at, 4000) : ws.text(...at, what)));
        }
        expect(inBand).toEqual(expected);
        await h.close();
        open = [];

        const real: unknown[] = [];
        let peer: Bun.ServerWebSocket<unknown>;
        using server = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
          websocket: { open: (s) => void (peer = s), message() {} },
        });
        const s = make(`ws://127.0.0.1:${server.port}/`, real);
        while (s.readyState !== OPEN) await Bun.sleep(1);
        for (const step of steps) {
          if (typeof step === "function") real.push(step(s));
          else for (const what of step) what === "ping" ? peer!.ping() : what === "close" ? peer!.close(4000) : peer!.send(what);
          await Bun.sleep(30);
        }
        expect(real).toEqual(expected);
      });
    }
  }

  test("a socket paused while it connects: the global one opens and then waits, and ws's isn't paused", async () => {
    const { WebSocket: Ws } = await import("ws");
    for (const kind of ["global", "ws"]) {
      const log: unknown[] = [];
      let s: any;
      const acts = [
        () => {
          s = listen(kind === "global" ? new WebSocket("ws://server.tear.test/") : new Ws("ws://server.tear.test/"), log);
          s.onopen = () => log.push("open");
          log.push(s.pause(), s.isPaused);
        },
        () => void s.resume(),
      ];
      const h = track(drive(js<null, null>({ engine: "bun", runtime: builtins(), start: () => null, act: () => acts.shift()!() }), "client"));
      ok(await h.open());
      ok(await h.act(null));
      ok(await h.deliver(ws.accept("client/0", "server", "client")));
      ok(await h.deliver(ws.text("client/0", "server", "client", "a")));
      expect(log).toEqual(kind === "ws" ? [undefined, false, "open", "a"] : [true, true, "open"]);
      ok(await h.act(null));
      expect(log.at(-1)).toBe("a");
    }
  });

  test("a cut is seen once the socket reads on, and what waits doesn't outlive the trial", async () => {
    const log: unknown[] = [];
    let s: any;
    let acts: (() => void)[] = [];
    const h = track(drive(js<null, null>({ engine: "bun", runtime: builtins(), start: () => null, act: () => acts.shift()!() }), "client"));
    for (const last of ["resume", "close"]) {
      log.length = 0;
      acts = [() => (s = listen(new WebSocket("ws://server.tear.test/"), log)), () => s.pause(), () => s.resume()].map((act) => () => void act());
      ok(await h.open());
      ok(await h.act(null));
      ok(await h.deliver(ws.accept("client/0", "server", "client")));
      ok(await h.act(null));
      ok(await h.deliver(ws.text("client/0", "server", "client", "a")));
      ok(await h.deliver(ws.reset("client/0", "server", "client")));
      expect([log, s.readyState]).toEqual([[], OPEN]);
      if (last === "resume") {
        ok(await h.act(null));
        expect(log).toEqual(["a", "close 1006"]);
      } else {
        await h.close();
        s.resume();
        await new Promise((done) => setImmediate(done));
        expect(log).toEqual([]);
      }
    }
    open = [];
  });

  test("a ws server's socket pauses, and a handler that throws after resume() fails the request", async () => {
    const log: unknown[] = [];
    let s: any;
    const acts = [() => s.pause(), () => s.resume(), () => s.pause(), () => (s.on("message", () => { throw new Error("the app's handler failed"); }), s.resume())];
    const start = () => {
      new WsServer({ port: 8080 }).on("connection", (socket: WsSocket) => (s = listen(socket, log)));
      return null;
    };
    const h = track(drive(js<null, null>({ runtime: builtins(), start, act: () => void acts.shift()!() }), "server"));
    ok(await h.open());
    ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/")));
    for (const expected of [[], ["a", "b"]]) {
      ok(await h.act(null));
      if (expected.length === 0) for (const text of ["a", "b"]) expect(ok(await h.deliver(ws.text("c/0", "c", "server", text))).out).toEqual([]);
      expect(log).toEqual(expected);
    }
    // A ping isn't answered while it waits.
    ok(await h.act(null));
    expect(ok(await h.deliver(ws.ping("c/0", "c", "server"))).out).toEqual([]);
    ok(await h.deliver(ws.text("c/0", "c", "server", "c")));
    expect(failed(await h.act(null)).error.message).toContain("the app's handler failed");
    expect(log).toEqual(["a", "b", "ping", "c"]);
  });

  test("only Bun's global WebSocket has them", async () => {
    for (const engine of ["node", "bun"] as const) {
      const act = () => {
        const s = new WebSocket("ws://server.tear.test/x") as any;
        return ["pause" in s, "resume" in s, "isPaused" in s, s.URL ?? null];
      };
      const h = track(drive(js<null, null>({ engine, runtime: builtins(), start: () => null, act }), "client"));
      ok(await h.open());
      expect(ok(await h.act(null)).result).toEqual(engine === "bun" ? [true, true, true, "ws://server.tear.test/x"] : [false, false, false, null]);
    }
  });
});

/** Bun's global `WebSocket`, whose `ping()` and `pong()` take any value. */
type BunSocket = WebSocket & Record<"ping" | "pong", (...data: unknown[]) => unknown>;

describe("ping() and pong() on Bun's global WebSocket", () => {
  /** A real Bun server that logs the binary and control frames it gets, and pings the client with each text. */
  function realServer(frames: string[][]) {
    const log = (kind: string) => (_ws: unknown, data: Buffer) => void frames.push([kind, data.toString("base64")]);
    return Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: { message: (ws, data) => void (typeof data === "string" ? ws.ping(data) : log("ws-message")(ws, data)), ping: log("ws-ping"), pong: log("ws-pong") },
    });
  }

  /** Waits for `socket`'s next event of this type. */
  const next = (socket: WebSocket, type: string) => new Promise((done) => socket.addEventListener(type, done, { once: true }));

  /** A `js()` node on Bun whose acts run what they're given. */
  function runner() {
    let run: () => unknown = () => null;
    const h = track(drive(js<null, null>({ engine: "bun", runtime: builtins(), start: () => null, act: () => run() }), "client"));
    return { h, act: async (call: () => unknown) => ((run = call), ok(await h.act(null))) };
  }

  for (const kind of ["a plain socket", "a subclass's"] as const) {
    test(`send what they do on real Bun, in every state (${kind})`, async () => {
      const make = (url: string) => new (kind === "a plain socket" ? WebSocket : class Sub extends WebSocket {})(url) as BunSocket;
      /** What send() refuses too. */
      const refused = (): unknown[][] => {
        const rab = new ArrayBuffer(2, { maxByteLength: 4 });
        new Uint8Array(rab).set([0x61, 0x62]);
        const shrunkRab = new ArrayBuffer(4, { maxByteLength: 4 });
        const shrunkDv = new DataView(shrunkRab, 2, 2);
        shrunkRab.resize(1);
        return [
          [new SharedArrayBuffer(2)], [new Uint8Array(new SharedArrayBuffer(2))],
          [rab], [new Uint8Array(rab)], [new Uint8Array(rab, 0, 1)], [new DataView(rab)], [shrunkDv], [Bun.file(import.meta.path)],
        ];
      };
      const payloads = (): unknown[][] => {
        return [
          [], [undefined], [null], [""], ["h\u00e9"], ["\ud800"], [0], [false], [5n], [{}], [[1, 2]], [new String("s")], [Symbol("s")], ["data", "more"],
          [{ toString: () => "own" }],
          [{ toString: () => { throw new RangeError("the app's own"); } }],
          [new Uint8Array([9, 1, 255, 9]).subarray(1, 3)], [new DataView(new ArrayBuffer(2))], [new Uint8Array([1, 2]).buffer], [foreignBuffer], [new Uint8Array(0)],
          ...refused(), ...[...detached, ...overridden].map((data) => [data]),
          [new Blob(["a", new Uint8Array([0, 255])])], [new Blob([])], [new File(["f"], "f")],
          ["x".repeat(125)], ["x".repeat(126)], ["\u00e9".repeat(63)], [new Uint8Array(126)], [new Blob(["x".repeat(126)])],
        ];
      };
      /** What each call returns or throws. */
      const calls = (socket: BunSocket) =>
        (["ping", "pong", "send"] as const).flatMap((name) =>
          (name === "send" ? [...refused(), ...[...detached, ...overridden].map((data) => [data])] : payloads()).map((data) => {
            try {
              return String((socket[name] as BunSocket["ping"])(...data));
            } catch (err) {
              const { name: type, code, message } = err as Error & { code?: unknown };
              // tear words this one its own way.
              return [type, code, ...(message.startsWith("Cannot convert") ? [] : [message])].join(" ");
            }
          }),
        );

      const realFrames: string[][] = [];
      const server = realServer(realFrames);
      const real: string[][] = [];
      try {
        const socket = make(`ws://127.0.0.1:${server.port}/`);
        real.push(calls(socket));
        await next(socket, "open");
        real.push(calls(socket));
        const answered = next(socket, "ping");
        socket.send("done");
        await answered;
        socket.close();
        real.push(calls(socket));
        await next(socket, "close");
        real.push(calls(socket));
      } finally {
        server.stop(true);
      }

      const { h, act } = runner();
      ok(await h.open());
      let socket: BunSocket;
      const results: unknown[] = [(await act(() => calls((socket = make("ws://server.tear.test/"))))).result];
      ok(await h.deliver(ws.accept("client/0", "server", "client")));
      const { result, out } = await act(() => calls(socket));
      const closing = await act(() => (socket.close(), calls(socket)));
      results.push(result, closing.result);
      ok(await h.deliver(ws.close("client/0", "server", "client", 1005)));
      const closed = await act(() => calls(socket));
      results.push(closed.result);

      expect(results).toEqual(real);
      expect(closing.out.map((m) => m.kind)).toEqual(["ws-close"]);
      expect(closed.out).toEqual([]);
      const frames = out.map((m) => [m.kind, ((m as { body?: { bytes: string } }).body ?? { bytes: "" }).bytes]);
      expect(frames).toEqual(realFrames.filter(([, data]) => data !== Buffer.from("done").toString("base64")));
      expect(frames).toHaveLength(2 * 33 + 10); // the other 14 of the 47 pings and pongs throw, and 8 of the 18 sends
      expect(new Set(real[1])).toEqual(
        new Set([
          "undefined",
          "TypeError ",
          "RangeError  the app's own",
          "RangeError  The data size must not be greater than 125 bytes. Received 126 bytes.",
          ...["ping", "pong", "send"].flatMap((name) => [
            `TypeError ERR_INVALID_ARG_TYPE Argument 1 ('data') to WebSocket.${name} must be an instance of ArrayBuffer`,
            `TypeError ERR_INVALID_ARG_TYPE Argument 1 ('data') to WebSocket.${name} must be an instance of ArrayBufferView`,
            `Error  ${name} cannot send a file- or S3-backed Blob synchronously; await blob.bytes() first`,
          ]),
        ]),
      );
    });
  }

  test("go out in the order of the calls, and a ping's or pong's data is of the socket's binaryType", async () => {
    const types = ["nodebuffer", "arraybuffer", "blob"] as const;
    const log: unknown[] = [];
    const watch = (socket: BunSocket) => {
      for (const type of ["ping", "pong"] as const) {
        socket.addEventListener(type, async (ev) => {
          const { data } = ev as unknown as MessageEvent;
          log.push([type, socket.binaryType, (data as object).constructor.name, await new Response(data).text()]);
        });
      }
      return socket;
    };
    const server = realServer([]);
    try {
      const socket = watch(new WebSocket(`ws://127.0.0.1:${server.port}/`) as BunSocket);
      await next(socket, "open");
      for (const type of types) {
        socket.binaryType = type as WebSocket["binaryType"];
        const answers = [next(socket, "pong"), next(socket, "ping")];
        socket.ping("mine");
        await answers[0];
        socket.send("theirs");
        await answers[1];
      }
      // A Blob is read on its own time.
      while (log.length < 6) await new Promise((done) => setTimeout(done, 1));
      socket.close();
    } finally {
      server.stop(true);
    }
    const real = log.splice(0);

    const { h, act } = runner();
    ok(await h.open());
    let socket: BunSocket;
    await act(() => void (socket = watch(new WebSocket("ws://server.tear.test/") as BunSocket)));
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    for (const type of types) {
      const { out } = await act(() => {
        socket.binaryType = type as WebSocket["binaryType"];
        socket.send("before");
        socket.ping("mine");
        socket.pong(new Uint8Array([1]));
        socket.send("after");
      });
      const mine = { bytes: Buffer.from("mine").toString("base64") };
      expect(json(out)).toEqual([
        ws.text("client/0", "client", "server", "before"),
        ws.ping("client/0", "client", "server", mine),
        ws.pong("client/0", "client", "server", { bytes: "AQ==" }),
        ws.text("client/0", "client", "server", "after"),
      ]);
      ok(await h.deliver(ws.pong("client/0", "server", "client", mine)));
      ok(await h.deliver(ws.ping("client/0", "server", "client", { bytes: Buffer.from("theirs").toString("base64") })));
    }
    expect(log).toEqual(real);
    expect(log).toEqual(
      types.flatMap((type) => {
        const name = { nodebuffer: "Buffer", arraybuffer: "ArrayBuffer", blob: "Blob" }[type];
        return [["pong", type, name, "mine"], ["ping", type, name, "theirs"]];
      }),
    );
  });

  test("Node's global keeps Buffer on control events and ServerWebSocket still accepts resizable buffers", async () => {
    const nodeLog: string[] = [];
    const nodeClient = track(
      drive(
        js<null, null>({
          engine: "node",
          runtime: builtins(),
          start: () => null,
          act: () => {
            const socket = new WebSocket("ws://server.tear.test/");
            for (const type of ["ping", "pong"] as const) {
              socket.addEventListener(type, (ev) => {
                const { data } = ev as unknown as MessageEvent;
                nodeLog.push(`${type}:${Buffer.isBuffer(data)}:${Buffer.isBuffer(data) ? data.toString("utf8") : String(data)}`);
              });
            }
            return socket.binaryType;
          },
        }),
        "client",
      ),
    );
    ok(await nodeClient.open());
    const opened = ok(await nodeClient.act(null));
    expect(opened.result).toBe("blob");
    ok(await nodeClient.deliver(ws.accept("client/0", "server", "client")));
    ok(await nodeClient.deliver(ws.ping("client/0", "server", "client", { bytes: Buffer.from("hi").toString("base64") })));
    ok(await nodeClient.deliver(ws.pong("client/0", "server", "client", { bytes: Buffer.from("ok").toString("base64") })));
    expect(nodeLog).toEqual(["ping:true:hi", "pong:true:ok"]);

    let serverWs: { ping(data?: unknown): number } | undefined;
    const srv = track(
      drive(
        js<null, null>({
          engine: "bun",
          runtime: builtins(),
          start: () => {
            Bun.serve({
              port: 3000,
              fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
              websocket: {
                open(s) {
                  serverWs = s as unknown as { ping(data?: unknown): number };
                },
                message() {},
              },
            });
            return null;
          },
          act: () => {
            const rab = new ArrayBuffer(2, { maxByteLength: 4 });
            new Uint8Array(rab).set([0x61, 0x62]);
            return [serverWs!.ping(rab), serverWs!.ping(new Uint8Array(rab))];
          },
        }),
        "server",
      ),
    );
    ok(await srv.open());
    ok(await srv.deliver(ws.open("c/0", "client", "server", "http://server.tear.test:3000/")));
    const res = ok(await srv.act(null));
    expect(res.result).toEqual([2, 2]);
    expect(res.out.map((m) => [m.kind, (m as { body?: { bytes: string } }).body?.bytes])).toEqual([
      ["ws-ping", "YWI="],
      ["ws-ping", "YWI="],
    ]);
  });
});

describe("Bun.serve's websocket handlers", () => {
  function server(opts: { refuse?: boolean } = {}) {
    const log: unknown[] = [];
    return track(
      drive(
        js<{ log: unknown[]; srv: { publish(t: string, d: string): number; subscriberCount(t: string): number } }, { kind: string }>({
          runtime: builtins(),
          start: () => {
            const srv = Bun.serve<{ user: string }, never>({
              port: 3000,
              fetch(req, server) {
                const url = new URL(req.url);
                if (opts.refuse) return new Response("no", { status: 403 });
                const token = req.headers.get("authorization");
                if (token !== null) log.push(["token", token, req.headers.get("upgrade"), req.headers.get("host")]);
                if (url.pathname === "/room" && server.upgrade(req, { data: { user: url.searchParams.get("user") ?? "anon" } })) return undefined;
                return new Response("not a socket", { status: 400 });
              },
              websocket: {
                open(ws) {
                  ws.subscribe("room");
                  log.push(["open", ws.data.user, ws.readyState]);
                  ws.send(`welcome ${ws.data.user}`);
                },
                message(ws, message) {
                  log.push(["message", ws.data.user, typeof message === "string" ? message : [...message]]);
                  if (message === "shout") ws.publish("room", `${ws.data.user} shouts`);
                  if (message === "close") ws.close(4000, "asked");
                },
                close(ws, code, reason) {
                  log.push(["close", ws.data.user, code, reason]);
                },
              },
            });
            return { log, srv: srv as unknown as { publish(t: string, d: string): number; subscriberCount(t: string): number } };
          },
          act: (app, a) => {
            if (a.kind === "broadcast") return app.srv.publish("room", "news");
            if (a.kind === "count") return app.srv.subscriberCount("room");
            return app.log.splice(0);
          },
        }),
        "server",
      ),
    );
  }

  test("an upgrade sends ws-accept, then the open handler runs (its frames follow the accept)", async () => {
    const h = server();
    ok(await h.open());
    const r = ok(await h.deliver(ws.open("client/0", "client", "server", "ws://server.tear.test/room?user=ann", ["chat.v1"])));
    expect(json(r.out)).toEqual([
      { conn: "client/0", from: "server", to: "client", kind: "ws-accept", protocol: "chat.v1" },
      { conn: "client/0", from: "server", to: "client", kind: "ws-message", body: { text: "welcome ann" } },
    ]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["open", "ann", 1]]);
  });

  test("the upgrade request has the handshake's own headers", async () => {
    const h = server();
    ok(await h.open());
    const open = ws.open("client/0", "client", "server", "ws://server.tear.test/room?user=ann");
    ok(await h.deliver({ ...open, headers: { authorization: "Bearer t" } } as Message));
    ok(await h.deliver({ ...open, conn: "client/1", headers: { authorization: "Bearer u", Host: "custom.host", Upgrade: "other" } } as Message));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["token", "Bearer t", "websocket", "server.tear.test"],
      ["open", "ann", 1],
      ["token", "Bearer u", "websocket", "custom.host"],
      ["open", "ann", 1],
    ]);
  });

  test("frames reach the message handler; publish skips the sender; server.publish reaches everyone", async () => {
    const h = server();
    ok(await h.open());
    ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test/room?user=ann")));
    ok(await h.deliver(ws.open("b/0", "b", "server", "ws://server.tear.test/room?user=bob")));
    expect(ok(await h.act({ kind: "count" })).result).toBe(2);
    const shout = ok(await h.deliver(ws.text("a/0", "a", "server", "shout")));
    expect(json(shout.out)).toEqual([{ conn: "b/0", from: "server", to: "b", kind: "ws-message", body: { text: "ann shouts" } }]);
    ok(await h.deliver(ws.bytes("b/0", "b", "server", [1, 2])));
    const all = ok(await h.act({ kind: "broadcast" }));
    expect(json(all.out).map((m: { to: string }) => m.to)).toEqual(["a", "b"]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["open", "ann", 1],
      ["open", "bob", 1],
      ["message", "ann", "shout"],
      ["message", "bob", [1, 2]],
    ]);
  });

  test("a client's close runs the close handler and is echoed; a server close waits for the client's echo", async () => {
    const h = server();
    ok(await h.open());
    ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test/room?user=ann")));
    const echo = ok(await h.deliver(ws.close("a/0", "a", "server", 1000, "done")));
    expect(json(echo.out)).toEqual([{ conn: "a/0", from: "server", to: "a", kind: "ws-close", code: 1000, reason: "done" }]);
    ok(await h.deliver(ws.open("b/0", "b", "server", "ws://server.tear.test/room?user=bob")));
    const asked = ok(await h.deliver(ws.text("b/0", "b", "server", "close")));
    expect(json(asked.out)).toEqual([{ conn: "b/0", from: "server", to: "b", kind: "ws-close", code: 4000, reason: "asked" }]);
    ok(await h.deliver(ws.close("b/0", "b", "server", 4000, "asked")));
    expect(ok(await h.act({ kind: "count" })).result).toBe(0);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["open", "ann", 1],
      ["close", "ann", 1000, "done"],
      ["open", "bob", 1],
      ["message", "bob", "close"],
      ["close", "bob", 4000, "asked"],
    ]);
  });

  test("half a character goes out as U+FFFD in a frame, a publish and a close reason, and bytes as they are, as on real Bun", async () => {
    const serve = (port: number) => {
      const all: { close(code: number, reason: string): void }[] = [];
      const srv = Bun.serve({
        port,
        fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
        websocket: {
          open(s) {
            s.subscribe("room");
            all.push(s);
          },
          message(s) {
            const sizes = HALVES.flatMap((data) => (srv.publish("room", data), [s.send(data), s.publish("room", data)]));
            s.send(sizes.join());
            for (const one of all) one.close(4000, "bye 👋".slice(0, 5));
          },
        },
      });
      return srv;
    };
    const real: Record<string, unknown[]> = { a: [], b: [] };
    const srv = serve(0);
    try {
      const sockets = Object.values(real).map((log) => {
        const socket = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
        socket.onmessage = ({ data }) => log.push(typeof data === "string" ? data : [...(data as Buffer)]);
        const closed = new Promise<void>((done) => (socket.onclose = (e) => done(void log.push([e.code, e.reason]))));
        return { socket, closed, opened: once(socket, "open") };
      });
      await Promise.all(sockets.map((s) => s.opened));
      sockets[0]!.socket.send("go");
      await Promise.all(sockets.map((s) => s.closed));
    } finally {
      srv.stop(true);
    }

    const h = track(drive(js<null, null>({ runtime: builtins(), start: () => (serve(3000), null), act: () => null }), "server"));
    ok(await h.open());
    for (const peer of ["a", "b"]) ok(await h.deliver(ws.open(`${peer}/0`, peer, "server", "ws://server.tear.test/")));
    const { out } = ok(await h.deliver(ws.text("a/0", "a", "server", "go")));
    for (const peer of ["a", "b"]) expect(out.filter((m) => m.to === peer).map(carried)).toEqual(real[peer]!);
    for (const log of Object.values(real)) {
      expect(log).toContain("hi \ufffd");
      expect(log).toContainEqual([0xed, 0xa0, 0xbd]);
      expect(log.at(-1)).toEqual([4000, "bye \ufffd"]);
    }
  });

  test("a reset (a cut) closes the socket with 1006", async () => {
    const h = server();
    ok(await h.open());
    ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test/room?user=ann")));
    ok(await h.deliver(ws.reset("a/0", "a", "server")));
    expect((ok(await h.act({ kind: "log" })).result as unknown[]).at(-1)).toEqual(["close", "ann", 1006, ""]);
  });

  test("a fetch handler that answers instead of upgrading refuses the connection with its response", async () => {
    const h = server({ refuse: true });
    ok(await h.open());
    const r = ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test/room")));
    expect(json(r.out)).toEqual([{ conn: "a/0", from: "server", to: "a", kind: "response", status: 403, headers: {}, body: { text: "no" } }]);
  });

  // Each status is what the real server answers.
  for (const [what, serve, status] of [
    ["a handler that throws", () => Bun.serve({ websocket: { message() {} }, fetch: () => { throw new Error("boom"); } }), 500],
    ["an error handler", () => Bun.serve({ websocket: { message() {} }, fetch: () => { throw new Error("boom"); }, error: () => new Response("x", { status: 418 }) }), 418],
    ["Bun.serve without websocket handlers", () => Bun.serve({ fetch: () => new Response("no", { status: 404 }) }), 404],
    ["upgrade() without websocket handlers", () => Bun.serve({ fetch: (req, s) => (s.upgrade(req, {} as never), new Response("x")) }), 500],
    ["a node:http server with no upgrade listener", () => http.createServer((_q, res) => void res.writeHead(401).end()).listen(8080), 401],
    ["a WebSocketServer on another path", () => new WsServer({ port: 8080, path: "/other" }), 400],
  ] as const) {
    test(`${what} refuses the connection with a ${status}`, async () => {
      const h = track(drive(js<null, null>({ runtime: builtins(), start: () => (serve(), null) }), "server"));
      ok(await h.open());
      const r = ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test/room")));
      expect(r.out).toMatchObject([{ conn: "a/0", to: "a", kind: "response", status }]);
    });
  }

  // What Bun 1.4.4 sends: the route's cookies once, and none on the 500 it answers by itself.
  const set = "a=1; Path=/; SameSite=Lax";
  const throws = () => { throw new Error("boom"); };
  for (const [what, answer, error, status, cookies] of [
    ["answers", () => new Response("no", { status: 401 }), undefined, 401, [set]],
    ["answers with a cookie of its own", () => new Response("no", { status: 401, headers: { "set-cookie": "own=1" } }), undefined, 401, ["own=1", set]],
    ["throws, with an error handler", throws, () => new Response("x", { status: 418 }), 418, [set]],
    ["throws, with an error handler that sets one", throws, () => new Response("x", { status: 418, headers: { "set-cookie": "own=1" } }), 418, ["own=1", set]],
    ["throws, with no error handler", throws, undefined, 500, []],
    ["throws, with an error handler that throws", throws, throws, 500, []],
  ] as const) {
    test(`a route that sets a cookie and ${what} refuses the connection with ${cookies.length} set-cookie`, async () => {
      const serve = () => {
        const route = (req: Bun.BunRequest) => (req.cookies.set("a", "1"), answer());
        Bun.serve({ websocket: { message() {} }, routes: { "/room": route }, error });
        return null;
      };
      const h = track(drive(js<null, null>({ runtime: builtins(), start: serve }), "server"));
      ok(await h.open());
      const r = ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test/room")));
      expect(r.out).toMatchObject([{ kind: "response", status }]);
      expect([(r.out[0] as { headers: Record<string, unknown> }).headers["set-cookie"] ?? []].flat()).toEqual([...cookies]);
    });
  }

  test("a node with nothing serving refuses the connection as a closed port does", async () => {
    const h = track(drive(js<null, null>({ runtime: builtins(), start: () => null }), "server"));
    ok(await h.open());
    const r = ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test/room")));
    expect(r.out).toMatchObject([{ conn: "a/0", to: "a", kind: "reset", refused: true }]);
  });

  test("Bun.serve ping/pong handlers get data, and ping()/pong() send frames", async () => {
    const log: unknown[] = [];
    let srvWs: Record<"ping" | "pong", (data?: unknown) => number> | null = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => {
            Bun.serve<{ user: string }, never>({
              port: 3002,
              fetch(req, server) {
                return server.upgrade(req, { data: { user: "ann" } }) ? undefined : new Response("no", { status: 400 });
              },
              websocket: {
                open(ws) {
                  srvWs = ws as unknown as typeof srvWs;
                },
                ping(_ws, data) {
                  log.push(["ping", data.length]);
                },
                pong(_ws, data) {
                  log.push(["pong", data.length]);
                },
              },
            });
            return null;
          },
          act: (_app, a) => {
            if (a.kind === "ping") return srvWs!.ping("nonce");
            else if (a.kind === "pong") return srvWs!.pong("reply");
            else if (a.kind === "log") return log.splice(0);
            else if (a.kind === "sizes") {
              const payloads = [undefined, null, "", "é", Buffer.alloc(4), new ArrayBuffer(5)];
              return payloads.flatMap((data) => [srvWs!.ping(data), srvWs!.pong(data)]);
            } else if (a.kind === "bad") {
              return (["ping", "pong"] as const).flatMap((name) =>
                [{}, 5, true, [1]].map((data) => {
                  try {
                    return srvWs![name](data);
                  } catch (err) {
                    return String(err);
                  }
                }),
              );
            }
            return null;
          },
        }),
        "server",
      ),
    );
    ok(await h.open());
    const up = ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/ws")));
    expect(json(up.out)).toMatchObject([{ kind: "ws-accept" }]);
    const ping = ok(await h.act({ kind: "ping" }));
    expect(json(ping.out)).toEqual([
      {
        conn: "c/0",
        from: "server",
        to: "c",
        kind: "ws-ping",
        body: { bytes: Buffer.from("nonce").toString("base64") },
      },
    ]);
    const ask = { bytes: Buffer.from("ask").toString("base64") };
    const answered = ok(await h.deliver(ws.ping("c/0", "c", "server", ask)));
    expect(json(answered.out)).toEqual([
      { conn: "c/0", from: "server", to: "c", kind: "ws-pong", body: ask },
    ]);
    ok(await h.deliver(ws.pong("c/0", "c", "server", ask)));
    const pong = ok(await h.act({ kind: "pong" }));
    expect(json(pong.out)).toEqual([
      {
        conn: "c/0",
        from: "server",
        to: "c",
        kind: "ws-pong",
        body: { bytes: Buffer.from("reply").toString("base64") },
      },
    ]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["ping", 3], ["pong", 3]]);
    expect([ping.result, pong.result]).toEqual([5, 5]);
    expect(ok(await h.act({ kind: "sizes" })).result).toEqual([0, 0, 0, 0, 0, 0, 2, 2, 4, 4, 5, 5]);
    const bad = ok(await h.act({ kind: "bad" }));
    expect(bad.out).toEqual([]);
    expect(bad.result).toEqual([
      ...Array(4).fill("Error: ping expects a string, Blob, or BufferSource"),
      ...Array(4).fill("Error: pong expects a string, Blob, or BufferSource"),
    ]);
  });

  // What Bun 1.4.4, 1.4.5 and 1.5.0 do over a real connection.
  test("Bun.serve's sockets send the bytes of a Blob, or another realm's, a detached or a shrunk buffer, in the order of the calls, or throw for what a call doesn't take, as Bun does", async () => {
    type Send = "ping" | "pong" | "send" | "sendText" | "sendBinary";
    type Socket = Record<Send, (data: unknown) => number> & Record<"publish" | "publishText" | "publishBinary", (topic: string, data: unknown) => number> & { close(): void };
    let sock: Socket | null = null;
    let server: { publish(topic: string, data: unknown): number } | null = null;
    let next: () => unknown = () => null;
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => {
            server = Bun.serve({
              port: 3003,
              fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
              websocket: {
                open(ws) {
                  ws.subscribe("room");
                  sock ??= ws as unknown as Socket;
                },
                message() {},
              },
            }) as unknown as typeof server;
            return null;
          },
          act: () => next(),
        }),
        "server",
      ),
    );
    ok(await h.open());
    for (const conn of ["a/0", "b/0"]) ok(await h.deliver(ws.open(conn, conn[0]!, "server", "ws://server.tear.test/ws")));
    /** What a call returns or throws, and the frames it sends. */
    const attempt = async (call: () => unknown): Promise<unknown[]> => {
      next = () => {
        try {
          return call();
        } catch (err) {
          return String(err);
        }
      };
      const r = ok(await h.act({}));
      const frames = json(r.out) as { conn: string; kind: string; body: { text: string } | { bytes: string } }[];
      return [r.result, ...frames.map((m) => [m.conn, m.kind, "text" in m.body ? m.body.text : Buffer.from(m.body.bytes, "base64").toString("latin1")])];
    };

    const parts = () => new Blob(["a", new Uint8Array([0, 255]), new Blob(["b"])]);
    const file = Bun.file(import.meta.path);
    for (const name of ["ping", "pong"] as const) {
      const kind = `ws-${name}`;
      expect(await attempt(() => sock![name](parts()))).toEqual([4, ["a/0", kind, "a\0\xffb"]]);
      expect(await attempt(() => sock![name](new File(["hello"], "f").slice(1, 3)))).toEqual([2, ["a/0", kind, "el"]]);
      expect(await attempt(() => sock![name](new Blob([])))).toEqual([0, ["a/0", kind, ""]]);
      expect(await attempt(() => sock![name](new Blob(["x".repeat(125)])))).toEqual([125, ["a/0", kind, "x".repeat(125)]]);
      for (const data of ["é".repeat(63), new Uint8Array(126), new ArrayBuffer(126), new Blob(["x".repeat(126)])]) {
        expect(await attempt(() => sock![name](data))).toEqual(["RangeError: The data size must not be greater than 125 bytes. Received 126 bytes."]);
      }
    }
    for (const name of ["send", "sendBinary"] as const) expect(await attempt(() => sock![name](parts()))).toEqual([4, ["a/0", "ws-message", "a\0\xffb"]]);
    for (const name of ["publish", "publishBinary"] as const) expect(await attempt(() => sock![name]("room", parts()))).toEqual([4, ["b/0", "ws-message", "a\0\xffb"]]);
    expect((await attempt(() => server!.publish("room", parts()))).slice(1)).toEqual(["a/0", "b/0"].map((conn) => [conn, "ws-message", "a\0\xffb"]));
    for (const data of [foreignBuffer, foreignShared]) {
      expect(await attempt(() => sock!.ping(data))).toEqual([2, ["a/0", "ws-ping", "ab"]]);
      expect(await attempt(() => sock!.send(data))).toEqual([2, ["a/0", "ws-message", "ab"]]);
    }
    for (const data of [...detached, ...shrunk, detachedBuffer, shrunkBuffer]) {
      for (const name of ["ping", "pong"] as const) expect(await attempt(() => sock![name](data))).toEqual([0, ["a/0", `ws-${name}`, ""]]);
      for (const name of ["send", "sendBinary"] as const) expect(await attempt(() => sock![name](data))).toEqual([0, ["a/0", "ws-message", ""]]);
      for (const name of ["publish", "publishBinary"] as const) expect(await attempt(() => sock![name]("room", data))).toEqual([0, ["b/0", "ws-message", ""]]);
      expect(await attempt(() => server!.publish("room", data))).toEqual([0, ...["a/0", "b/0"].map((conn) => [conn, "ws-message", ""])]);
    }
    for (const [i, data] of resized.entries()) {
      const payload = i % 18 < 12 ? "" : "abcd";
      const size = payload.length;
      for (const name of ["ping", "pong"] as const) expect(await attempt(() => sock![name](data))).toEqual([size, ["a/0", `ws-${name}`, payload]]);
      for (const name of ["send", "sendBinary"] as const) expect(await attempt(() => sock![name](data))).toEqual([size, ["a/0", "ws-message", payload]]);
      for (const name of ["publish", "publishBinary"] as const) expect(await attempt(() => sock![name]("room", data))).toEqual([size, ["b/0", "ws-message", payload]]);
      expect(await attempt(() => server!.publish("room", data))).toEqual([size, ...["a/0", "b/0"].map((conn) => [conn, "ws-message", payload])]);
    }
    // An in-bounds DataView on a shrunk buffer with overridden byteLength/byteOffset still sends its 4 real bytes.
    const shrunkDvOverridden = (() => {
      const rab = new ArrayBuffer(12, { maxByteLength: 12 });
      new Uint8Array(rab).set([97, 98, 99, 100]);
      const dv = new DataView(rab, 0, 4);
      rab.resize(4);
      return Object.defineProperties(dv, { byteLength: { value: 1 }, byteOffset: { value: 2 } });
    })();
    for (const name of ["ping", "pong"] as const) expect(await attempt(() => sock![name](shrunkDvOverridden))).toEqual([4, ["a/0", `ws-${name}`, "abcd"]]);
    for (const name of ["send", "sendBinary"] as const) expect(await attempt(() => sock![name](shrunkDvOverridden))).toEqual([4, ["a/0", "ws-message", "abcd"]]);
    for (const name of ["publish", "publishBinary"] as const) expect(await attempt(() => sock![name]("room", shrunkDvOverridden))).toEqual([4, ["b/0", "ws-message", "abcd"]]);
    expect(await attempt(() => server!.publish("room", shrunkDvOverridden))).toEqual([4, ...["a/0", "b/0"].map((conn) => [conn, "ws-message", "abcd"])]);
    for (const data of overridden) {
      for (const name of ["ping", "pong"] as const) expect(await attempt(() => sock![name](data))).toEqual([2, ["a/0", `ws-${name}`, "ab"]]);
      for (const name of ["send", "sendBinary"] as const) expect(await attempt(() => sock![name](data))).toEqual([2, ["a/0", "ws-message", "ab"]]);
      for (const name of ["publish", "publishBinary"] as const) expect(await attempt(() => sock![name]("room", data))).toEqual([2, ["b/0", "ws-message", "ab"]]);
      expect(await attempt(() => server!.publish("room", data))).toEqual([2, ...["a/0", "b/0"].map((conn) => [conn, "ws-message", "ab"])]);
    }
    for (const name of ["ping", "pong"] as const) {
      expect(await attempt(() => sock![name](new String("hi")))).toEqual([2, ["a/0", `ws-${name}`, "hi"]]);
      expect(await attempt(() => sock![name](new String("")))).toEqual([0, ["a/0", `ws-${name}`, ""]]);
    }
    expect(await attempt(() => [sock!.ping(new Blob(["1"])), sock!.sendBinary(Buffer.from("2")), sock!.pong(new Blob(["3"]))])).toEqual([
      [1, 1, 1],
      ["a/0", "ws-ping", "1"],
      ["a/0", "ws-message", "2"],
      ["a/0", "ws-pong", "3"],
    ]);

    // Bun can't read a file at once, whatever its size, or whether it exists.
    const refused = (name: string) => [`Error: ${name} cannot send a file- or S3-backed Blob synchronously; await blob.bytes() first`];
    for (const blob of [file, file.slice(0, 1), new Blob([file]), Bun.file("/no/such/file")]) expect(await attempt(() => sock!.ping(blob))).toEqual(refused("ping"));
    for (const name of ["pong", "send", "sendBinary"] as const) expect(await attempt(() => sock![name](file))).toEqual(refused(name));
    for (const name of ["publish", "publishBinary"] as const) expect(await attempt(() => sock![name]("nobody", file))).toEqual(refused(name));

    // The type of the data is checked even if nobody hears it.
    const symbol = "TypeError: Cannot convert a symbol to a string";
    const mistyped = [
      ["send", null, "Error: send requires a non-empty message"],
      ["send", Symbol("s"), symbol],
      ["sendText", 5, "Error: sendText expects a string"],
      ["sendText", new Uint8Array(1), "Error: sendText expects a string"],
      ["sendBinary", "hi", "Error: sendBinary expects a Blob or BufferSource"],
      ["sendBinary", null, "Error: sendBinary expects a Blob or BufferSource"],
    ] as const;
    for (const [name, data, error] of mistyped) expect(await attempt(() => sock![name](data))).toEqual([error]);
    const mispublished = [
      ["publish", undefined, "Error: publish requires a non-empty message"],
      ["publish", Symbol("s"), symbol],
      ["publishText", 5, "Error: publishText expects a string"],
      ["publishText", file, "Error: publishText expects a string"],
      ["publishBinary", "hi", "Error: publishBinary expects a Blob or BufferSource"],
    ] as const;
    const publishes = async () => {
      for (const topic of ["room", "nobody"]) for (const [name, data, error] of mispublished) expect(await attempt(() => sock![name](topic, data))).toEqual([error]);
    };
    await publishes();
    expect((await attempt(() => server!.publish("room", null))).slice(1)).toEqual(["a/0", "b/0"].map((conn) => [conn, "ws-message", "null"]));

    next = () => sock!.close();
    ok(await h.act({}));
    // A closed socket's sends don't look at the data, and its publishes do.
    for (const [name, data] of [...mistyped, ["sendBinary", Symbol("s")] as const]) expect(await attempt(() => sock![name](data))).toEqual([0]);
    await publishes();
    for (const data of [parts(), file, new Blob(["x".repeat(126)]), ...detached, ...shrunk]) {
      for (const name of ["ping", "pong", "send", "sendBinary"] as const) expect(await attempt(() => sock![name](data))).toEqual([0]);
    }
  });

  // Each call runs against this Bun over real connections too. Only the wording of some errors differs before Bun 1.5.0.
  test("Bun.serve's topics take what Bun's do, and return what they return, while a socket is open, closing and closed", async () => {
    type Call = (...args: unknown[]) => unknown;
    type Sock = Record<"publish" | "publishText" | "publishBinary" | "send" | "subscribe" | "unsubscribe" | "isSubscribed", Call> & { close(): void; readonly subscriptions: string[] };
    type Srv = { publish: Call; subscriberCount: Call; port: number; stop(force: boolean): void };
    const serve = (port: number): { srv: Srv; socks: Sock[] } => {
      const socks: Sock[] = [];
      const srv = Bun.serve({
        port,
        fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
        websocket: {
          open(s) {
            s.subscribe("room");
            socks.push(s as unknown as Sock);
          },
          message() {},
        },
      });
      return { srv: srv as unknown as Srv, socks };
    };
    const topics = ["room", "nobody", "", new String("room"), new String(""), undefined, null, 5, true, {}, () => {}, Symbol("t")];
    const messages = ["hi", "", "é", new String("so"), new Uint8Array(3), new Uint8Array(0), new Blob(["x"]), undefined, null, 5, {}, Object.create(null), Symbol("s")];
    const calls = ({ srv, socks }: ReturnType<typeof serve>): unknown[] => {
      const [a, b] = socks as [Sock, Sock];
      const log: unknown[] = [];
      const call = (on: object, name: string, ...args: unknown[]) => {
        try {
          log.push([name, (on as Record<string, Call>)[name]!(...args)]);
        } catch (err) {
          log.push([name, (err as Error).name, (err as { code?: string }).code ?? null, (err as Error).message]);
        }
      };
      const each = () => {
        for (const topic of topics) {
          for (const [on, name] of [[srv, "publish"], [a, "publish"], [a, "publishText"], [a, "publishBinary"]] as const) {
            call(on, name, topic);
            for (const message of messages) call(on, name, topic, message);
          }
          for (const name of ["isSubscribed", "unsubscribe", "unsubscribe", "isSubscribed", "subscribe", "subscribe", "isSubscribed"]) call(a, name, topic);
          call(srv, "subscriberCount", topic);
        }
        for (const name of ["publish", "subscriberCount"]) call(srv, name);
        for (const name of ["publish", "publishText", "publishBinary", "subscribe", "unsubscribe", "isSubscribed"]) call(a, name);
        for (const message of ["", new Uint8Array(0), "é"]) call(a, "send", message);
        log.push(a.subscriptions.toSorted()); // Bun gives them in no fixed order
      };
      each();
      a.close();
      each();
      b.close(); // the last one: only the sockets' own calls are left
      call(srv, "publish", "room", "hi");
      call(a, "publish", "room", "hi");
      call(srv, "subscriberCount", "room");
      return log;
    };

    const live = serve(0);
    let real: unknown[];
    try {
      const sockets = [0, 1].map(() => new WebSocket(`ws://127.0.0.1:${live.srv.port}/`));
      await Promise.all(sockets.map((s) => once(s, "open")));
      while (live.socks.length < 2) await Bun.sleep(1);
      real = calls(live);
    } finally {
      live.srv.stop(true);
    }

    let app: ReturnType<typeof serve> | null = null;
    let log: unknown[] = [];
    const h = track(drive(js<null, null>({ runtime: builtins(), start: () => ((app = serve(3000)), null), act: () => ((log = calls(app!)), null) }), "server"));
    ok(await h.open());
    for (const peer of ["a", "b"]) ok(await h.deliver(ws.open(`${peer}/0`, peer, "server", "ws://server.tear.test/")));
    ok(await h.act(null));
    const reworded = new Set(
      ["publish requires", "publishText requires", "publishBinary requires", "subscribe requires", "unsubscribe requires", "isSubscribed requires"].map((s) => `${s} at least 1 argument`).concat(["Missing argument", "Expected string", "Not enough arguments to 'subscriberCount'. Expected 1, got 0."]),
    );
    const old = Bun.semver.satisfies(Bun.version, "<1.5.0");
    expect(log.length).toBe(real.length);
    for (const [i, entry] of real.entries()) {
      const message = (entry as unknown[])[3];
      if (old && reworded.has(message as string)) expect((log[i] as unknown[]).length).toBe(4);
      else expect(log[i]).toEqual(entry);
    }
  });

  test("a server without websocket handlers publishes to nobody, an empty topic included, as on real Bun", async () => {
    const calls = (port: number) => {
      const srv = Bun.serve({ port, fetch: () => new Response("no") });
      const publish = srv.publish as (...args: unknown[]) => number;
      const results = [["room", "x"], ["", "x"], [5, null], ["room"], [null, "x"]].map((args) => {
        try {
          return publish.apply(srv, args);
        } catch (err) {
          return (err as Error).name;
        }
      });
      void srv.stop(true);
      return results;
    };
    const real = calls(0);
    const h = track(drive(js<null, null>({ runtime: builtins(), start: () => null, act: () => calls(3005) }), "server"));
    ok(await h.open());
    expect(ok(await h.act(null)).result).toEqual(real);
    expect(real).toEqual([0, 0, 0, "TypeError", "TypeError"]);
  });

  test("server.reload({ fetch, websocket: undefined }) keeps websocket handlers, upgrades, and server.publish(), as on real Bun", async () => {
    const errInfo = (fn: () => unknown) => {
      try {
        return ["ok", fn()];
      } catch (err) {
        return ["err", (err as Error).name, (err as { code?: string }).code ?? null, (err as Error).message];
      }
    };
    let realOpened = 0;
    const realMsgs: string[] = [];
    const live = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("v1")),
      error: () => new Response("err1", { status: 500 }),
      websocket: {
        open(s) {
          s.subscribe("room");
          realOpened++;
        },
        message() {},
      },
      get unrelated() {
        throw new Error("unrelated getter read");
      },
    } as Parameters<typeof Bun.serve<undefined>>[0]);
    let realOut: unknown;
    try {
      const c1 = new WebSocket(`ws://127.0.0.1:${live.port}/`);
      c1.addEventListener("message", (e) => void realMsgs.push(String(e.data)));
      await once(c1, "open");
      while (realOpened < 1) await Bun.sleep(1);
      const reloadNull = errInfo(() => live.reload(null as unknown as Parameters<typeof live.reload>[0]));
      const reloadUndef = errInfo(() => live.reload(undefined as unknown as Parameters<typeof live.reload>[0]));
      live.reload({
        fetch: (req, srv) => {
          if (new URL(req.url).pathname === "/boom") throw new Error("boom");
          return srv.upgrade(req) ? undefined : new Response("v2");
        },
        error: undefined,
        websocket: undefined,
        get unrelated() {
          throw new Error("reload unrelated getter read");
        },
      } as Parameters<typeof live.reload>[0]);
      const pubOk = live.publish("room", "hello");
      const pubEmpty = errInfo(() => live.publish("", "x"));
      const errBody = await (await fetch(`http://127.0.0.1:${live.port}/boom`)).text();
      const c2 = new WebSocket(`ws://127.0.0.1:${live.port}/`);
      await once(c2, "open");
      while (realOpened < 2) await Bun.sleep(1);
      await Bun.sleep(20);
      c1.close();
      c2.close();

      // Prototype methods on class instances and Object.create() work for Bun.serve() and server.reload().
      class App1 {
        fetch(_req: Request) {
          return new Response("app1");
        }
      }
      class App2 {
        fetch(_req: Request) {
          return new Response("app2");
        }
      }
      const appSrv = Bun.serve(Object.assign(new App1(), { port: 0, hostname: "127.0.0.1" }) as Parameters<typeof Bun.serve>[0]);
      let appBodies: string[];
      try {
        const b1 = await (await fetch(`http://127.0.0.1:${appSrv.port}/`)).text();
        appSrv.reload(new App2() as Parameters<typeof appSrv.reload>[0]);
        const b2 = await (await fetch(`http://127.0.0.1:${appSrv.port}/`)).text();
        appBodies = [b1, b2];
      } finally {
        await appSrv.stop(true);
      }

      const protoSrv = Bun.serve(
        Object.assign(
          Object.create({
            fetch: (req: Request, s: Bun.Server<undefined>) => (s.upgrade(req) ? undefined : new Response("proto")),
            websocket: { message() {} },
          }),
          { port: 0, hostname: "127.0.0.1" },
        ) as Parameters<typeof Bun.serve<undefined>>[0],
      );
      let protoBody: string;
      try {
        protoBody = await (await fetch(`http://127.0.0.1:${protoSrv.port}/`)).text();
      } finally {
        await protoSrv.stop(true);
      }

      realOut = { reloadNull, reloadUndef, pubOk, pubEmpty, errBody, opened: realOpened, msgs: realMsgs, appBodies, protoBody };
    } finally {
      await live.stop(true);
    }

    let tearOpened = 0;
    let initWsReads = 0;
    let reloadWsReads = 0;
    let srv!: Bun.Server<undefined>;
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => {
            const wsHandlers = {
              open(s: Bun.ServerWebSocket<undefined>) {
                s.subscribe("room");
                tearOpened++;
              },
              message() {},
            };
            srv = Bun.serve<undefined>({
              port: 3008,
              fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("v1")),
              error: () => new Response("err1", { status: 500 }),
              get websocket() {
                if (++initWsReads > 1) throw new Error("initial websocket getter read twice");
                return wsHandlers;
              },
              get unrelated() {
                throw new Error("unrelated getter read");
              },
            } as Parameters<typeof Bun.serve<undefined>>[0]);
            return null;
          },
          act: (_app, kind) => {
            if (kind === "reload-and-publish") {
              const reloadNull = errInfo(() => srv.reload(null as unknown as Parameters<typeof srv.reload>[0]));
              const reloadUndef = errInfo(() => srv.reload(undefined as unknown as Parameters<typeof srv.reload>[0]));
              srv.reload({
                fetch: (req, s) => {
                  if (new URL(req.url).pathname === "/boom") throw new Error("boom");
                  return s.upgrade(req) ? undefined : new Response("v2");
                },
                error: undefined,
                get websocket() {
                  if (++reloadWsReads > 1) throw new Error("reload websocket getter read twice");
                  return undefined;
                },
                get unrelated() {
                  throw new Error("reload unrelated getter read");
                },
              } as Parameters<typeof srv.reload>[0]);
              const pubOk = srv.publish("room", "hello");
              const pubEmpty = errInfo(() => srv.publish("", "x"));
              return { reloadNull, reloadUndef, pubOk, pubEmpty };
            }
            return tearOpened;
          },
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test:3008/")));
    const pub = ok(await h.act("reload-and-publish"));
    const tearMsgs = pub.out.filter((m) => m.kind === "ws-message").map((m) => (m as { body: { text: string } }).body.text);
    const errRes = ok(await h.deliver(msg.request("e/0", "a", "server", "GET", "http://server.tear.test:3008/boom")));
    const errBody = ((errRes.out[0] as { body: { text: string } }).body).text;
    const up2 = ok(await h.deliver(ws.open("b/0", "b", "server", "ws://server.tear.test:3008/")));
    expect(json(up2.out)).toMatchObject([{ conn: "b/0", kind: "ws-accept" }]);
    const opened = ok(await h.act("count")).result as number;

    // Prototype methods on class instances and Object.create() work for Bun.serve() and server.reload() in Tear too.
    let appSrvTear!: Bun.Server<undefined>;
    const hApp = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => {
            class App1 {
              fetch(_req: Request) {
                return new Response("app1");
              }
            }
            appSrvTear = Bun.serve<undefined>(new App1() as unknown as Parameters<typeof Bun.serve<undefined>>[0]);
            return null;
          },
          act: () => {
            class App2 {
              fetch(_req: Request) {
                return new Response("app2");
              }
            }
            appSrvTear.reload(new App2() as unknown as Parameters<typeof appSrvTear.reload>[0]);
            return null;
          },
        }),
        "server",
      ),
    );
    ok(await hApp.open());
    const rApp1 = ok(await hApp.deliver(msg.request("r/1", "a", "server", "GET", "http://server.tear.test/")));
    ok(await hApp.act("reload"));
    const rApp2 = ok(await hApp.deliver(msg.request("r/2", "a", "server", "GET", "http://server.tear.test/")));
    const appBodies = [rApp1, rApp2].map((r) => ((r.out[0] as { body: { text: string } }).body).text);

    const hProto = track(
      drive(
        js<null, null>({
          runtime: builtins(),
          start: () => {
            Bun.serve<undefined>(
              Object.create({
                fetch: (req: Request, s: Bun.Server<undefined>) => (s.upgrade(req) ? undefined : new Response("proto")),
                websocket: { message() {} },
              }) as Parameters<typeof Bun.serve<undefined>>[0],
            );
            return null;
          },
        }),
        "server",
      ),
    );
    ok(await hProto.open());
    const rProto = ok(await hProto.deliver(msg.request("p/1", "a", "server", "GET", "http://server.tear.test/")));
    const protoBody = ((rProto.out[0] as { body: { text: string } }).body).text;
    const upProto = ok(await hProto.deliver(ws.open("p/2", "a", "server", "ws://server.tear.test/")));
    expect(json(upProto.out)).toMatchObject([{ conn: "p/2", kind: "ws-accept" }]);

    expect({ ...(pub.result as Record<string, unknown>), errBody, opened, msgs: tearMsgs, appBodies, protoBody } as unknown).toEqual(realOut);
    expect([initWsReads, reloadWsReads]).toEqual([1, 1]);
    expect(realOut).toEqual({
      reloadNull: ["err", "TypeError", "ERR_INVALID_ARG_TYPE", "Bun.serve expects an object"],
      reloadUndef: ["err", "TypeError", "ERR_INVALID_ARG_TYPE", "Bun.serve expects an object"],
      pubOk: 5,
      pubEmpty: ["err", "Error", null, "publish requires a topic string"],
      errBody: "err1",
      opened: 2,
      msgs: ["hello"],
      appBodies: ["app1", "app2"],
      protoBody: "proto",
    });
  });

  test("closing or terminating a socket during topic or message conversion does not subscribe or send a frame, and boxed topics convert once, as on real Bun", async () => {
    type SrvSocket = {
      subscribe(topic: unknown): boolean;
      unsubscribe(topic: unknown): boolean;
      isSubscribed(topic: unknown): boolean;
      publish(topic: unknown, data: unknown): number;
      publishText(topic: unknown, data: unknown): number;
      publishBinary(topic: unknown, data: unknown): number;
      send(data: unknown): number;
      sendText(data: unknown): number;
      ping(data: unknown): number;
      pong(data: unknown): number;
      close(): void;
      terminate(): void;
    };
    type Srv = { subscriberCount(topic: unknown): number; publish(topic: unknown, data: unknown): number };
    const closing = (ws: SrvSocket, how: "close" | "terminate", value: string) =>
      Object.assign(new String(value), {
        toString() {
          ws[how]();
          return value;
        },
      });
    const counted = (fn: (topic: unknown) => unknown) => {
      let calls = 0;
      const topic = Object.assign(new String("room"), {
        toString() {
          calls++;
          return "room";
        },
      });
      fn(topic);
      return calls;
    };
    const cases: [string, (ws: SrvSocket, srv: Srv) => unknown][] = [
      ["subscribe-close", (s, srv) => [s.subscribe(closing(s, "close", "room")), srv.subscriberCount("room"), srv.publish("room", "ok")]],
      ["subscribe-terminate", (s, srv) => [s.subscribe(closing(s, "terminate", "room")), srv.subscriberCount("room"), srv.publish("room", "ok")]],
      ["unsubscribe-close", (s, srv) => (s.subscribe("room"), [s.unsubscribe(closing(s, "close", "room")), srv.subscriberCount("room")])],
      ["isSubscribed-close", (s, srv) => (s.subscribe("room"), [s.isSubscribed(closing(s, "close", "room")), srv.subscriberCount("room")])],
      ["ping-close", (s) => s.ping(closing(s, "close", "room"))],
      ["ping-terminate", (s) => s.ping(closing(s, "terminate", "room"))],
      ["pong-close", (s) => s.pong(closing(s, "close", "room"))],
      ["pong-terminate", (s) => s.pong(closing(s, "terminate", "room"))],
      [
        "ping-close-126",
        (s) => {
          try {
            return ["ok", s.ping(closing(s, "close", "x".repeat(126)))];
          } catch (err) {
            return ["err", (err as Error).name, (err as Error).message];
          }
        },
      ],
      ["send-close-boxed", (s) => s.send(closing(s, "close", "room"))],
      ["send-terminate-boxed", (s) => s.send(closing(s, "terminate", "room"))],
      ["send-close-obj", (s) => s.send({ toString: () => (s.close(), "room") })],
      ["sendText-close-boxed", (s) => s.sendText(closing(s, "close", "room"))],
      [
        "topic-tostring-once",
        (s) => {
          const out = {
            subscribe: counted((t) => s.subscribe(t)),
            isSubscribed: counted((t) => s.isSubscribed(t)),
            publish: counted((t) => s.publish(t, "x")),
            publishText: counted((t) => s.publishText(t, "x")),
            publishBinary: counted((t) => s.publishBinary(t, new Uint8Array([1]))),
            unsubscribe: counted((t) => s.unsubscribe(t)),
          };
          s.close();
          return out;
        },
      ],
    ];
    const serve = (port: number, onResult: (index: number, value: unknown) => void) =>
      Bun.serve<number>({
        port,
        hostname: "127.0.0.1",
        fetch: (req, s) => {
          const index = Number(new URL(req.url).pathname.slice(1));
          return s.upgrade(req, { data: index }) ? undefined : new Response("no", { status: 400 });
        },
        websocket: {
          open(s) {
            onResult(s.data, cases[s.data]![1](s as unknown as SrvSocket, srv as unknown as Srv));
          },
          message() {},
        },
      });
    let srv!: ReturnType<typeof serve>;
    const realOut: unknown[] = [];
    const realFrames: string[][] = [];
    srv = serve(0, (i, value) => {
      realOut[i] = value;
    });
    try {
      for (let i = 0; i < cases.length; i++) {
        const frames: string[] = [];
        const socket = new WebSocket(`ws://127.0.0.1:${srv.port}/${i}`);
        for (const type of ["message", "ping", "pong"] as const) {
          socket.addEventListener(type as "message", () => void frames.push(type));
        }
        await new Promise<void>((r) => socket.addEventListener("close", () => r(), { once: true }));
        realFrames.push(frames);
      }
    } finally {
      await srv.stop(true);
    }

    const tearOut: unknown[] = [];
    const h = track(
      drive(
        js<null, null>({
          runtime: builtins(),
          start: () => {
            srv = serve(3006, (i, value) => {
              tearOut[i] = value;
            });
            return null;
          },
          act: () => tearOut,
        }),
        "server",
      ),
    );
    ok(await h.open());
    const tearFrames: string[][] = [];
    for (let i = 0; i < cases.length; i++) {
      const opened = ok(await h.deliver(ws.open(`a/${i}`, "a", "server", `ws://server.tear.test:3006/${i}`)));
      tearFrames.push(opened.out.filter((m) => m.kind === "ws-message" || m.kind === "ws-ping" || m.kind === "ws-pong").map((m) => m.kind.replace("ws-", "")));
    }
    const mine = ok(await h.act(null)).result as unknown[];
    for (const [i, [label]] of cases.entries()) {
      expect([label, mine[i], tearFrames[i]]).toEqual([label, realOut[i], realFrames[i]]);
      expect([label, tearFrames[i]]).toEqual([label, []]);
    }
    expect(mine.at(-1)).toEqual({ subscribe: 1, isSubscribed: 1, publish: 1, publishText: 1, publishBinary: 1, unsubscribe: 1 });
    // Topics.publish also skips a recipient whose readyState is no longer OPEN.
    const sent: unknown[] = [];
    const topics = new Topics();
    const sock = new TearServerWebSocket({ node: () => "server", send: (m) => sent.push(m), fail: () => {} }, "c0", "a", null, {}, topics, null);
    topics.subscribe("room", sock);
    sock.readyState = CLOSING;
    expect(topics.publish("room", { text: "ok" }, null)).toBe(0);
    expect(sent).toEqual([]);
  });

  test("topic names with a lone surrogate are normalized to U+FFFD, as on real Bun", async () => {
    type SrvSocket = {
      subscribe(topic: unknown): boolean;
      unsubscribe(topic: unknown): boolean;
      isSubscribed(topic: unknown): boolean;
      readonly subscriptions: string[];
      close(): void;
    };
    type Srv = { subscriberCount(topic: unknown): number; publish(topic: unknown, data: unknown): number };
    const script = (s: SrvSocket, srv: Srv) => {
      const out = [
        s.subscribe("\ud800"),
        s.subscriptions,
        s.isSubscribed("\ud800"),
        s.isSubscribed("\ufffd"),
        srv.subscriberCount("\ud800"),
        srv.subscriberCount("\ufffd"),
        srv.subscriberCount({ toString: () => "\ud800" }),
        srv.publish("\ufffd", "ok"),
        srv.publish("\ud800", "ok2"),
        srv.publish({ toString: () => "\ud800" }, "ok3"),
        s.unsubscribe("\ufffd"),
        srv.subscriberCount("\ufffd"),
      ];
      s.close();
      return out;
    };
    let resolveReal!: (v: unknown) => void;
    const realDone = new Promise<unknown>((r) => (resolveReal = r));
    const realFrames: string[] = [];
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        open(s) {
          resolveReal(script(s as unknown as SrvSocket, srv as unknown as Srv));
        },
        message() {},
      },
    });
    let realOut: unknown;
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${srv.port}/`);
      socket.addEventListener("message", ({ data }) => void realFrames.push(String(data)));
      const closed = new Promise<void>((r) => socket.addEventListener("close", () => r(), { once: true }));
      realOut = await realDone;
      await closed;
    } finally {
      await srv.stop(true);
    }

    let tearOut: unknown;
    const h = track(
      drive(
        js<null, null>({
          runtime: builtins(),
          start: () => {
            const s = Bun.serve({
              port: 3007,
              fetch: (req, server) => (server.upgrade(req) ? undefined : new Response("no", { status: 400 })),
              websocket: {
                open(sock) {
                  tearOut = script(sock as unknown as SrvSocket, s as unknown as Srv);
                },
                message() {},
              },
            });
            return null;
          },
          act: () => tearOut,
        }),
        "server",
      ),
    );
    ok(await h.open());
    const opened = ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test:3007/")));
    const tearFrames = opened.out.filter((m) => m.kind === "ws-message").map((m) => ((m as { body: { text: string } }).body.text));
    expect(ok(await h.act(null)).result).toEqual(realOut);
    expect(tearFrames).toEqual(realFrames);
    expect(realOut).toEqual([true, ["\ufffd"], true, true, 1, 1, 1, 2, 3, 3, true, 0]);
    expect(realFrames).toEqual(["ok", "ok2", "ok3"]);
  });

  test("replacing Function.prototype.call or TypedArray.prototype.byteLength does not break or truncate WebSocket binary sends", async () => {
    let srvSock: Bun.ServerWebSocket<unknown> | null = null;
    let clientSock: WebSocket | null = null;
    let wsSock: WsSocket | null = null;
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => {
            Bun.serve({
              port: 3009,
              fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
              websocket: {
                open(s) {
                  srvSock = s;
                },
                message() {},
              },
            });
            return null;
          },
          act: (_app, kind) => {
            if (kind === "connect") {
              clientSock = new WebSocket("ws://client.tear.test/");
              wsSock = new WsSocket("ws://client.tear.test/ws");
              return null;
            }
            const u8 = new Uint8Array([97, 98, 99, 100]);
            const dv = new DataView(u8.buffer, 0, 4);
            const buf = Buffer.from("abcd");
            if (kind === "override-call") {
              const origCall = Function.prototype.call;
              Function.prototype.call = function () {
                throw new Error("boom-call");
              };
              try {
                const sizes = [
                  srvSock!.send(u8),
                  srvSock!.send(dv),
                  srvSock!.ping(buf),
                  srvSock!.send(shrunk[1]!),
                ];
                clientSock!.send(u8);
                wsSock!.send(buf);
                wsSock!.send(detachedBuffer);
                return sizes;
              } finally {
                Function.prototype.call = origCall;
              }
            }
            if (kind === "override-proto-len") {
              const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
              const origTa = Object.getOwnPropertyDescriptor(TypedArrayProto, "byteLength")!;
              const origDv = Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")!;
              Object.defineProperty(TypedArrayProto, "byteLength", { configurable: true, get: () => 1 });
              Object.defineProperty(DataView.prototype, "byteLength", { configurable: true, get: () => 1 });
              try {
                const sizes = [srvSock!.send(u8), srvSock!.send(dv)];
                clientSock!.send(u8);
                clientSock!.send(dv);
                wsSock!.send(u8);
                wsSock!.send(dv);
                return sizes;
              } finally {
                Object.defineProperty(TypedArrayProto, "byteLength", origTa);
                Object.defineProperty(DataView.prototype, "byteLength", origDv);
              }
            }
            return null;
          },
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(ws.open("s/0", "a", "server", "ws://server.tear.test:3009/")));
    const opened = ok(await h.act("connect"));
    const [clientConn, wsConn] = opened.out.map((m) => m.conn);
    ok(await h.deliver(ws.accept(clientConn!, "client", "server")));
    ok(await h.deliver(ws.accept(wsConn!, "client", "server")));

    const rCall = ok(await h.act("override-call"));
    expect(rCall.result).toEqual([4, 4, 4, 0]);
    expect(
      rCall.out.map((m) => [m.kind, Buffer.from((m as { body: { bytes: string } }).body.bytes, "base64").toString()]),
    ).toEqual([
      ["ws-message", "abcd"],
      ["ws-message", "abcd"],
      ["ws-ping", "abcd"],
      ["ws-message", ""],
      ["ws-message", "abcd"],
      ["ws-message", "abcd"],
      ["ws-message", ""],
    ]);

    const rProto = ok(await h.act("override-proto-len"));
    expect(rProto.result).toEqual([4, 4]);
    expect(
      rProto.out.map((m) => [m.kind, Buffer.from((m as { body: { bytes: string } }).body.bytes, "base64").toString()]),
    ).toEqual(Array(6).fill(["ws-message", "abcd"]));
  });
});

describe("the ws package, shimmed", () => {
  test("WebSocketServer emits connection with a ws-style socket; messages and close arrive as events", async () => {
    const log: unknown[] = [];
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => {
            const wss = new WsServer({ port: 8080, path: "/feed" });
            wss.on("connection", (socket: WsSocket) => {
              socket.send("hi");
              socket.on("message", (data: Buffer, isBinary: boolean) => {
                log.push(["message", data.toString(), isBinary]);
                socket.send(`echo ${data.toString()}`);
              });
              socket.on("close", (code: number, reason: Buffer) => log.push(["close", code, reason.toString()]));
            });
            return null;
          },
          act: () => log.splice(0),
        }),
        "server",
      ),
    );
    ok(await h.open());
    const r = ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/feed", ["v2", "v1"])));
    expect(json(r.out)).toEqual([
      { conn: "c/0", from: "server", to: "c", kind: "ws-accept", protocol: "v2" },
      { conn: "c/0", from: "server", to: "c", kind: "ws-message", body: { text: "hi" } },
    ]);
    const echo = ok(await h.deliver(ws.text("c/0", "c", "server", "ping")));
    expect(json(echo.out)).toEqual([{ conn: "c/0", from: "server", to: "c", kind: "ws-message", body: { text: "echo ping" } }]);
    ok(await h.deliver(ws.close("c/0", "c", "server", 1000, "")));
    expect(ok(await h.act({})).result).toEqual([
      ["message", "ping", false],
      ["close", 1000, ""],
    ]);
  });

  test("the ws client wraps the in-band WebSocket, with ws's events", async () => {
    const log: unknown[] = [];
    let sock: WsSocket | null = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "connect") {
              sock = new WsSocket("ws://server.tear.test/feed");
              sock.on("open", () => log.push(["open"]));
              sock.on("message", (d: Buffer, bin: boolean) => log.push(["message", d.toString(), bin]));
              sock.on("close", (code: number) => log.push(["close", code]));
            }
            return log.splice(0);
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    expect(json(ok(await h.act({ kind: "connect" })).out)[0].kind).toBe("ws-open");
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    ok(await h.deliver(ws.text("client/0", "server", "client", "x")));
    ok(await h.deliver(ws.reset("client/0", "server", "client")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["open"], ["message", "x", false], ["close", 1006]]);
  });

  // What a real ws does, on Node and on Bun.
  test("a detached Buffer goes out empty, and another view on a detached buffer throws", async () => {
    let [client, server]: (WsSocket | null)[] = [null, null];
    let data: unknown;
    const h = track(
      drive(
        js<null, null>({
          runtime: builtins(),
          start: () => {
            new WsServer({ port: 8080 }).on("connection", (socket: WsSocket) => void (server = socket));
            client = new WsSocket("ws://server.tear.test/");
            return null;
          },
          act: () =>
            [client!, server!].flatMap((socket) =>
              (["send", "ping", "pong"] as const).map((name) => {
                try {
                  return (socket[name] as (data: unknown) => void)(data);
                } catch (err) {
                  return (err as Error).name;
                }
              }),
            ),
        }),
        "client",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    ok(await h.deliver(ws.open("c/0", "c", "client", "ws://client.tear.test/")));
    const buffer = new ArrayBuffer(4);
    const views = [new Uint8Array(buffer, 1, 2), new DataView(buffer, 1, 2)];
    data = Buffer.from(buffer, 1, 2);
    structuredClone(buffer, { transfer: [buffer] });
    const sent = ok(await h.act(null));
    expect(sent.result).toEqual(Array(6).fill(null));
    expect(json(sent.out).map((m: { conn: string; kind: string; body: unknown }) => [m.conn, m.kind, m.body])).toEqual(
      ["client/0", "c/0"].flatMap((conn) => ["ws-message", "ws-ping", "ws-pong"].map((kind) => [conn, kind, { bytes: "" }])),
    );
    for (data of [buffer, ...views]) {
      const { result, out } = ok(await h.act(null));
      expect([result, out]).toEqual([Array(6).fill("TypeError"), []]);
    }
  });

  test("Bun's built-in ws module is the shim while a node runs, and itself otherwise", async () => {
    type Ws = { WebSocketServer: new (o: object) => WsServer; WebSocket: new (u: string) => WsSocket };
    const spec = "ws";
    const mod = (await import(spec)) as unknown as Ws;
    const kinds: string[] = [];
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => {
            const wss = new mod.WebSocketServer({ port: 9000 });
            kinds.push(wss instanceof WsServer ? "shim server" : "real server");
            wss.on("connection", (s: WsSocket) => s.send("yo"));
            return null;
          },
          act: () => {
            kinds.push(new mod.WebSocket("ws://client.tear.test/x") instanceof WsSocket ? "shim client" : "real client");
            return kinds;
          },
        }),
        "server",
      ),
    );
    ok(await h.open());
    const r = ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/")));
    expect(json(r.out).map((m: { kind: string }) => m.kind)).toEqual(["ws-accept", "ws-message"]);
    const a = ok(await h.act({}));
    expect(a.result).toEqual(["shim server", "shim client"]);
    expect(json(a.out)[0]).toMatchObject({ kind: "ws-open", to: "client", url: "ws://client.tear.test/x" });
    await h.close();
    open = [];
    expect(mod.WebSocketServer.name).not.toBe("WsServer");
  });

  test("an app's subclass of Bun's own ws WebSocket is its own class, and a proxied class or socket still works, in a node and out", async () => {
    const mod = await import("ws");
    const { get, set } = Object.getOwnPropertyDescriptor(mod.WebSocket.prototype, "binaryType")!;
    expect([get!.name, set!.name]).toEqual(["get binaryType", "set binaryType"]);
    const inBand: unknown[] = [];
    const act = () => void logWsSubclass(mod.WebSocket, "ws://server.tear.test/", inBand);
    const h = track(drive(js<null, null>({ runtime: builtins(), start: () => null, act }), "client"));
    ok(await h.open());
    for (const { conn } of ok(await h.act(null)).out) {
      const [sent] = ok(await h.deliver(ws.accept(conn, "server", "client"))).out as [Extract<Message, { kind: "ws-message" }>];
      const [closing] = ok(await h.deliver({ ...sent, from: "server", to: "client" })).out as [Extract<Message, { kind: "ws-close" }>];
      ok(await h.deliver({ ...closing, from: "server", to: "client" }));
    }
    expect(inBand).toEqual(WS_SUBCLASS_LOG);
    await h.close();

    // Real sockets, an accepted one and those of the default import too, have the prototype an app spies on.
    const server: any = new mod.WebSocketServer({ port: 0, host: "127.0.0.1" });
    server.on("connection", (s: WsSocket) => s.on("message", (data: Buffer) => s.send(String(data))));
    await once(server, "listening");
    const send = spyOn(mod.WebSocket.prototype, "send");
    const real: unknown[] = [];
    const url = `ws://127.0.0.1:${server.address().port}/`;
    await Promise.all(logWsSubclass(mod.WebSocket, url, real).map((s) => once(s, "close")));
    expect(real).toEqual(WS_SUBCLASS_LOG);
    expect(send).toHaveBeenCalledTimes(6);
    const Default = mod.default as any;
    for (const Class of [Default, class extends Default {}] as any[]) {
      const s = new Class(url);
      await once(s, "open");
      s.send("x");
      expect(send.mock.contexts.includes(s)).toBe(true);
      const proxied: any = new Proxy(s, { get: (t, key, self) => (key in t ? Reflect.get(t, key, self) : () => "unknown") });
      proxied.binaryType = "arraybuffer";
      expect([proxied.readyState, proxied.binaryType, proxied.protocol]).toEqual([OPEN, "arraybuffer", ""]);
      s.terminate();
    }
    expect(Default.prototype === mod.WebSocket.prototype).toBe(true);
    send.mockRestore();
    server.close();
  });

  describe("the app's own connection checks don't run here, so they're refused, not skipped", () => {
    const refused = (what: string) => `server: ws WebSocketServer to server's ${what} `;
    /** A server whose `start` runs `setup`; an act runs what `setup` returned and swallows what it throws. */
    const serving = (setup: () => unknown) =>
      track(
        drive(
          js<unknown, unknown>({
            runtime: builtins(),
            start: setup,
            act: (app) => {
              try {
                (app as () => void)();
              } catch {}
              return "ok";
            },
          }),
          "server",
        ),
      );
    const connect = (h: ReturnType<typeof drive>) => h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/"));

    test("verifyClient fails the node as soon as it's set, though the app caught the error", async () => {
      const h = serving(() => {
        try {
          new WsServer({ port: 8080, verifyClient: () => false });
        } catch {}
      });
      const { error } = failed(await h.open());
      expect(error.kind).toBe("unhooked-traffic");
      expect(error.message).toStartWith(refused("verifyClient"));
    });

    for (const none of [undefined, null]) {
      test(`verifyClient: ${none} checks nothing: the connection is accepted`, async () => {
        const h = serving(() => new WsServer({ server: http.createServer().listen(8080), verifyClient: none }));
        ok(await h.open());
        expect(json(ok(await connect(h)).out)).toMatchObject([{ kind: "ws-accept" }]);
      });
    }

    test("a connection for a noServer server fails the node, which still serves plain requests", async () => {
      const seen: string[] = [];
      const h = serving(() => {
        const wss = new WsServer({ noServer: true });
        wss.on("connection", () => seen.push("connection"));
        const server = http.createServer((_req, res) => void res.end("plain"));
        server.on("upgrade", () => seen.push("upgrade"));
        server.listen(8080);
      });
      ok(await h.open());
      const plain = ok(await h.deliver(msg.request("c/1", "c", "server", "GET", "http://server.tear.test/")));
      expect(json(plain.out)).toMatchObject([{ kind: "response", status: 200, body: { text: "plain" } }]);
      const { error, out } = failed(await connect(h));
      expect(error.kind).toBe("unhooked-traffic");
      expect(error.message).toStartWith(refused("upgrade listener"));
      expect(json(out)).toEqual([]);
      expect(seen).toEqual([]);
    });

    for (const [what, listener] of [
      ["and no WebSocketServer", () => {}],
      ["that would make its WebSocketServer later", () => new WsServer({ noServer: true }).handleUpgrade()],
    ] as const) {
      test(`a plain server with an upgrade listener ${what} isn't refused: the connection is reset, as nothing accepts it`, async () => {
        const h = serving(() => http.createServer().on("upgrade", listener).listen(8080));
        ok(await h.open());
        expect(json(ok(await connect(h)).out)).toEqual([{ conn: "c/0", from: "server", to: "c", kind: "reset", reason: "server serves no WebSockets" }]);
      });
    }

    for (const [when, add] of [
      ["before", (server: http.Server, check: () => void) => [server.on("upgrade", check), new WsServer({ server })]],
      ["after", (server: http.Server, check: () => void) => [new WsServer({ server }), server.on("upgrade", check)]],
    ] as const) {
      test(`an upgrade listener added ${when} a WebSocketServer on the same server fails the node, until it's removed`, async () => {
        const server = () => http.createServer().listen(8080);
        const h = serving(() => void add(server(), () => {}));
        ok(await h.open());
        const { error, out } = failed(await connect(h));
        expect(error.kind).toBe("unhooked-traffic");
        expect(error.message).toStartWith(refused("upgrade listener"));
        expect(json(out)).toEqual([]);

        const removed = serving(() => {
          const s = server();
          const check = () => {};
          add(s, check);
          s.off("upgrade", check);
        });
        ok(await removed.open());
        expect(json(ok(await connect(removed)).out)).toMatchObject([{ kind: "ws-accept" }]);
      });
    }

    test("an upgrade listener on another server doesn't count", async () => {
      const h = serving(() => {
        http.createServer().on("upgrade", () => {});
        return new WsServer({ server: http.createServer().listen(8080) });
      });
      ok(await h.open());
      expect(json(ok(await connect(h)).out)).toMatchObject([{ kind: "ws-accept" }]);
    });

    for (const name of ["shouldHandle", "handleUpgrade"]) {
      test(`the app's own ${name}() fails the node when a client connects`, async () => {
        const h = serving(() => Object.assign(new WsServer({ port: 8080 }), { [name]: () => false }));
        ok(await h.open());
        const { error } = failed(await connect(h));
        expect(error.kind).toBe("unhooked-traffic");
        expect(error.message).toStartWith(refused(`own ${name}()`));
      });

      test(`so does a subclass's ${name}(), as soon as it's made`, async () => {
        const mod: Record<string, unknown> = { WebSocketServer: class extends WsServer {} };
        wrapWs(mod);
        const Base = mod["WebSocketServer"] as typeof WsServer;
        class Plain extends Base {}
        class Checked extends Base {}
        Object.defineProperty(Checked.prototype, name, { value: () => false });
        const plain = serving(() => new Plain({ port: 8080 }));
        ok(await plain.open());
        expect(json(ok(await connect(plain)).out)).toMatchObject([{ kind: "ws-accept" }]);
        const { error } = failed(await serving(() => new Checked({ port: 8080 })).open());
        expect(error.kind).toBe("unhooked-traffic");
        expect(error.message).toContain(`a subclass's ${name}() `);
      });
    }

    test("calling handleUpgrade() fails the node, though the app caught the error", async () => {
      const h = serving(() => {
        const wss = new WsServer({ noServer: true });
        return () => wss.handleUpgrade();
      });
      ok(await h.open());
      const { error } = failed(await h.act({}));
      expect(error.kind).toBe("unhooked-traffic");
      expect(error.message).toStartWith(refused("handleUpgrade()"));
    });
  });

  test("a standard client WebSocket answers a ping with pong", async () => {
    const h = track(
      drive(
        js<{ socket: WebSocket | null }, { kind: string }>({
          runtime: builtins(),
          start: () => ({ socket: null }),
          act: (app, a) => {
            if (a.kind === "connect") app.socket = new WebSocket("ws://server.tear.test/live");
            return app.socket?.readyState ?? -1;
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    const pong = ok(await h.deliver(ws.ping("client/0", "server", "client")));
    expect(json(pong.out)).toEqual([
      { conn: "client/0", from: "client", to: "server", kind: "ws-pong" },
    ]);
  });

  for (const [engine, type] of [["bun", "function"], ["node", "undefined"]] as const) {
    test(`the WebSocket global has ${engine === "bun" ? "" : "no "}public ping and pong methods on ${engine}`, async () => {
      const h = track(
        drive(
          js<null, unknown>({
            engine,
            runtime: builtins(),
            start: () => null,
            act: () => {
              const ws = new WebSocket("ws://server.tear.test/live") as unknown as Record<string, unknown>;
              return [typeof ws["ping"], typeof ws["pong"]];
            },
          }),
          "client",
        ),
      );
      ok(await h.open());
      const act = ok(await h.act({}));
      expect(json(act.out)).toMatchObject([{ kind: "ws-open", url: "ws://server.tear.test/live" }]);
      expect(act.result).toEqual([type, type]);
    });
  }

  test("the ws client sends control frames and emits ping/pong events", async () => {
    const log: unknown[] = [];
    let sock: WsSocket | null = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "connect") {
              sock = new WsSocket("ws://server.tear.test/live");
              sock.on("open", () => log.push(["open"]));
              sock.on("ping", (data: Buffer) => log.push(["ping", data.length]));
              sock.on("pong", (data: Buffer) => log.push(["pong", data.length]));
              return sock.readyState;
            }
            if (a.kind === "ping-early") {
              try {
                sock!.ping();
              } catch (err) {
                return (err as Error).message;
              }
            }
            if (a.kind === "ping") sock!.ping("nonce", false, (err?: Error) => log.push(["ping-cb", err?.message ?? "ok"]));
            if (a.kind === "pong") sock!.pong("reply", (err?: Error) => log.push(["pong-cb", err?.message ?? "ok"]));
            if (a.kind === "ping-too-long") {
              try {
                sock!.ping(Buffer.alloc(126));
                return "no throw";
              } catch (err) {
                return (err as Error).name;
              }
            }
            if (a.kind === "ping-object") {
              return [{}, true].map((data) => {
                try {
                  sock!.ping(data);
                  return "no throw";
                } catch (err) {
                  return (err as Error).name;
                }
              });
            }
            if (a.kind === "ping-closed") {
              sock!.ping((err?: Error) => log.push(["closed-ping", err instanceof Error]));
              sock!.pong((err?: Error) => log.push(["closed-pong", err instanceof Error]));
            }
            if (a.kind === "log") return log.splice(0);
            return null;
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    const connected = ok(await h.act({ kind: "connect" }));
    expect(connected.result).toBe(0);
    expect(json(connected.out)).toMatchObject([{ kind: "ws-open", url: "ws://server.tear.test/live" }]);
    expect(ok(await h.act({ kind: "ping-early" })).result).toContain("CONNECTING");
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    expect(ok(await h.act({ kind: "ping-too-long" })).result).toBe("RangeError");
    const object = ok(await h.act({ kind: "ping-object" }));
    expect(object.out).toEqual([]);
    expect(object.result).toEqual(["TypeError", "TypeError"]);
    const ping = ok(await h.act({ kind: "ping" }));
    expect(json(ping.out)).toEqual([
      {
        conn: "client/0",
        from: "client",
        to: "server",
        kind: "ws-ping",
        body: { bytes: Buffer.from("nonce").toString("base64") },
      },
    ]);
    const asked = { bytes: Buffer.from("ask").toString("base64") };
    const answered = ok(await h.deliver(ws.ping("client/0", "server", "client", asked)));
    expect(json(answered.out)).toEqual([
      { conn: "client/0", from: "client", to: "server", kind: "ws-pong", body: asked },
    ]);
    const ans = { bytes: Buffer.from("ans").toString("base64") };
    ok(await h.deliver(ws.pong("client/0", "server", "client", ans)));
    const pong = ok(await h.act({ kind: "pong" }));
    expect(json(pong.out)).toEqual([
      {
        conn: "client/0",
        from: "client",
        to: "server",
        kind: "ws-pong",
        body: { bytes: Buffer.from("reply").toString("base64") },
      },
    ]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["open"],
      ["ping-cb", "ok"],
      ["ping", 3],
      ["pong", 3],
      ["pong-cb", "ok"],
    ]);
    ok(await h.deliver(ws.reset("client/0", "server", "client")));
    const closed = ok(await h.act({ kind: "ping-closed" }));
    expect(json(closed.out)).toEqual([]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["closed-ping", true],
      ["closed-pong", true],
    ]);
  });

  test("ws ping and pong frames reach the peer and back, and stop after a cut", async () => {
    const log: unknown[] = [];
    let sock: WsSocket | null = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => {
            const wss = new WsServer({ port: 8082, path: "/ping" });
            wss.on("connection", (s: WsSocket) => {
              sock = s;
              s.on("ping", (data: Buffer) => log.push(["ping", data.length]));
              s.on("pong", (data: Buffer) => log.push(["pong", data.length]));
            });
            return null;
          },
          act: (_app, a) => {
            if (a.kind === "ping") sock!.ping("nonce");
            else if (a.kind === "ping-number") sock!.ping(7);
            else if (a.kind === "pong") sock!.pong("reply");
            else if (a.kind === "log") return log.splice(0);
            return null;
          },
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/ping")));
    const ping = ok(await h.act({ kind: "ping" }));
    expect(json(ping.out)).toEqual([
      {
        conn: "c/0",
        from: "server",
        to: "c",
        kind: "ws-ping",
        body: { bytes: Buffer.from("nonce").toString("base64") },
      },
    ]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([]);
    const ask = { bytes: Buffer.from("ask").toString("base64") };
    ok(await h.deliver(ws.pong("c/0", "c", "server", ask)));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["pong", 3]]);
    const answered = ok(await h.deliver(ws.ping("c/0", "c", "server", ask)));
    expect(json(answered.out)).toEqual([
      { conn: "c/0", from: "server", to: "c", kind: "ws-pong", body: ask },
    ]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["ping", 3]]);
    const pong = ok(await h.act({ kind: "pong" }));
    expect(json(pong.out)).toEqual([
      {
        conn: "c/0",
        from: "server",
        to: "c",
        kind: "ws-pong",
        body: { bytes: Buffer.from("reply").toString("base64") },
      },
    ]);
    const number = ok(await h.act({ kind: "ping-number" }));
    expect(json(number.out)).toMatchObject([{ kind: "ws-ping", body: { bytes: Buffer.from("7").toString("base64") } }]);
    ok(await h.deliver(ws.reset("c/0", "c", "server")));
    const closed = ok(await h.act({ kind: "ping" }));
    expect(json(closed.out)).toEqual([]);
    const crossed = ok(await h.deliver(ws.ping("c/0", "c", "server")));
    expect(json(crossed.out)).toEqual([]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([]);
  });

  test("wsModule() has ws's export shape", () => {
    const m = wsModule() as { default: { WebSocketServer: unknown }; WebSocketServer: unknown; WebSocket: unknown };
    expect(m.WebSocketServer).toBe(WsServer);
    expect(m.WebSocket).toBe(WsSocket);
    expect(m.default.WebSocketServer).toBe(WsServer);
  });

  test("WsSocket.send handles ArrayBufferView slices with binary:false and strings with binary:true", async () => {
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => {
            const wss = new WsServer({ port: 8081, path: "/frames" });
            wss.on("connection", (socket: WsSocket) => {
              const backing = Buffer.from("xxhello!!");
              const view = new DataView(backing.buffer, backing.byteOffset + 2, 5);
              socket.send(view, { binary: false });

              const hi = new Uint8Array(Buffer.from("hi"));
              const i16 = new Int16Array(hi.buffer, hi.byteOffset, 1);
              socket.send(i16, { binary: false });

              socket.send("hello", { binary: true });
            });
            return null;
          },
          act: () => null,
        }),
        "server",
      ),
    );
    ok(await h.open());
    const r = ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/frames")));
    expect(json(r.out)).toEqual([
      { conn: "c/0", from: "server", to: "c", kind: "ws-accept", protocol: null },
      { conn: "c/0", from: "server", to: "c", kind: "ws-message", body: { text: "hello" } },
      { conn: "c/0", from: "server", to: "c", kind: "ws-message", body: { text: "hi" } },
      {
        conn: "c/0",
        from: "server",
        to: "c",
        kind: "ws-message",
        body: { bytes: Buffer.from("hello").toString("base64") },
      },
    ]);
  });

  // What ws 8.23.4 does over a real connection, on Node 24 and on Bun 1.4.4.
  for (const side of ["client", "server"] as const) {
    test(`a ${side} socket's send() turns its data into a frame, or throws, as ws does`, async () => {
      let sock: WsSocket | null = null;
      let next: () => unknown = () => null;
      const h = track(
        drive(
          js<null, unknown>({
            runtime: builtins(),
            start: () => {
              if (side === "server") new WsServer({ port: 8080 }).on("connection", (s: WsSocket) => (sock = s));
              return null;
            },
            act: () => next(),
          }),
          side,
        ),
      );
      ok(await h.open());
      if (side === "client") {
        next = () => void (sock = new WsSocket("ws://server.tear.test/"));
        ok(await h.act({}));
        ok(await h.deliver(ws.accept("client/0", "server", "client")));
      } else ok(await h.deliver(ws.open("client/0", "client", "server", "ws://server.tear.test/")));

      let callbacks = 0;
      const attempt = async (call: () => void): Promise<unknown> => {
        next = () => {
          try {
            call();
            return null;
          } catch (err) {
            return [(err as Error).constructor.name, (err as { code?: string }).code];
          }
        };
        const r = ok(await h.act({}));
        return r.result ?? (json(r.out) as { body: unknown }[]).map((m) => m.body);
      };
      const send = (data: unknown, opts?: object) => attempt(() => sock!.send(data as string, opts, () => callbacks++));
      const ping = (data: unknown) => attempt(() => sock!.ping(data, undefined, () => callbacks++));
      const bytes = (text: string) => [{ bytes: Buffer.from(text).toString("base64") }];
      for (const data of [{ a: 1 }, true, new Map(), () => 1]) {
        for (const opts of [undefined, { binary: false }]) expect(await send(data, opts)).toEqual(["TypeError", "ERR_INVALID_ARG_TYPE"]);
      }
      expect(await send(new Blob(["x"]))).toEqual(bytes("x"));
      expect(await send(new File([], "f"))).toEqual(bytes(""));
      for (const binary of [false, undefined]) expect(await send(new Blob(["é"]), { binary })).toEqual([{ text: "é" }]);
      expect(await ping(new Blob(["x".repeat(125)]))).toEqual(bytes("x".repeat(125)));
      // On Bun, a file's Blob is refused, unless it's too long anyway.
      expect(await send(Bun.file(import.meta.path))).toEqual(["Error", null]);
      expect(await ping(Bun.file(import.meta.path).slice(0, 1))).toEqual(["Error", null]);
      for (const data of ["x".repeat(126), new Blob(["x".repeat(126)]), Bun.file(import.meta.path)]) expect(await ping(data)).toEqual(["RangeError", null]);
      for (const data of [undefined, null, false]) {
        expect(await send(data)).toEqual(bytes(""));
        expect(await send(data, { binary: false })).toEqual([{ text: "" }]);
      }
      expect(await send("")).toEqual([{ text: "" }]);
      expect(await send(42)).toEqual([{ text: "42" }]);
      expect(await send("hi \ud83d")).toEqual([{ text: "hi \ufffd" }]); // half a character
      expect(await send(0)).toEqual([{ text: "0" }]);
      expect(await send(42, { binary: true })).toEqual(bytes("42"));
      expect(await send([65, 66])).toEqual(bytes("AB"));
      expect(await send([65, 66], { binary: false })).toEqual([{ text: "AB" }]);
      expect(await send(new Uint8Array([67]).buffer)).toEqual(bytes("C"));
      // ws sends a Buffer as it is, so one that's detached is empty. It makes one of any other buffer or view, which throws if that's detached.
      expect(await send(detachedBuffer)).toEqual(bytes(""));
      expect(await send(detachedBuffer, { binary: false })).toEqual([{ text: "" }]);
      expect(await ping(detachedBuffer)).toEqual(bytes(""));
      for (const data of detached) for (const call of [send, ping]) expect(await call(data)).toEqual(["TypeError", null]);
      // A resize that leaves a DataView out of bounds makes it throw too. Other views are empty then.
      for (const [i, data] of resized.entries()) {
        const expected = i % 18 < 9 && types.isDataView(data) ? ["TypeError", null] : bytes(i % 18 < 12 ? "" : "abcd");
        for (const call of [send, ping]) expect(await call(data)).toEqual(expected);
      }
      expect(await send(shrunkBuffer)).toEqual(bytes(""));
      // `binary` counts by its truthiness, once it's there.
      for (const binary of [undefined, null, 0]) expect(await send(Buffer.from("D"), { binary })).toEqual([{ text: "D" }]);
      expect(await send("E", { binary: 1 })).toEqual(bytes("E"));
      expect(await send(Buffer.from("F"), {})).toEqual(bytes("F"));
      for (const data of ["", false, 0n]) expect(await ping(data)).toEqual(bytes(""));
      expect(await ping(0)).toEqual(bytes("0"));
      expect(await ping({ a: 1 })).toEqual(["TypeError", "ERR_INVALID_ARG_TYPE"]);

      // Closing: ws still refuses bad data, without a callback, and gives the callback an error for the rest.
      await attempt(() => sock!.close());
      callbacks = 0;
      for (const data of [{ a: 1 }, true]) {
        expect(await send(data)).toEqual(["TypeError", "ERR_INVALID_ARG_TYPE"]);
        expect(await ping(data)).toEqual(["TypeError", "ERR_INVALID_ARG_TYPE"]);
      }
      expect(callbacks).toBe(0);
      for (const data of ["late", undefined, false, new Blob(["x"]), detachedBuffer]) {
        expect(await send(data)).toEqual([]);
        expect(await ping(data)).toEqual([]);
      }
      expect(await ping(Buffer.alloc(126))).toEqual([]);
      expect(callbacks).toBe(11);
    });
  }

  test("WsSocket exposes ws's DOM event API alongside EventEmitter and omits onping, onpong, and dispatchEvent", async () => {
    const spec = "ws";
    const realWs = (await import(spec)) as unknown as {
      WebSocket: new (url: string) => WsSocket;
      WebSocketServer: new (opts: object) => {
        address(): { port: number };
        on(ev: string, fn: (...args: unknown[]) => void): void;
        close(): void;
      };
    };
    const realSurface = await new Promise<{ has: Record<string, boolean>; earlyName: string; earlyIsDom: boolean; earlyMsg: string; reqUrl: string; reqHostPresent: boolean; reqRemote: string; reqIsReadable: boolean; reqComplete: boolean }>((resolve) => {
      const wss = new realWs.WebSocketServer({ port: 0, host: "127.0.0.1" });
      wss.on("listening", () => {
        const port = wss.address().port;
        let reqInfo = { reqUrl: "", reqHostPresent: false, reqRemote: "", reqIsReadable: false, reqComplete: false };
        wss.on("connection", (srv: unknown, req: unknown) => {
          const r = req as http.IncomingMessage;
          reqInfo = {
            reqUrl: r.url ?? "",
            reqHostPresent: r.headers.host === `127.0.0.1:${port}`,
            reqRemote: r.socket.remoteAddress ?? "",
            reqIsReadable: r instanceof Readable,
            reqComplete: r.complete,
          };
          (srv as WsSocket).close(1000, "ok");
        });
        const s = new realWs.WebSocket(`ws://127.0.0.1:${port}/ws?token=abc`);
        const proto = Object.getPrototypeOf(s) as object;
        const has = {
          addEventListener: "addEventListener" in proto,
          removeEventListener: "removeEventListener" in proto,
          dispatchEvent: "dispatchEvent" in proto,
          onopen: "onopen" in proto,
          onmessage: "onmessage" in proto,
          onerror: "onerror" in proto,
          onclose: "onclose" in proto,
          onping: "onping" in proto,
          onpong: "onpong" in proto,
        };
        let earlyName = "";
        let earlyIsDom = false;
        let earlyMsg = "";
        try {
          s.send("too early");
        } catch (err) {
          earlyName = (err as Error).name;
          earlyIsDom = err instanceof DOMException;
          earlyMsg = (err as Error).message;
        }
        s.addEventListener("close", () => {
          wss.close();
          resolve({ has, earlyName, earlyIsDom, earlyMsg, ...reqInfo });
        });
      });
    });

    const log: unknown[] = [];
    let sock: WsSocket | null = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "connect") {
              sock = new WsSocket("ws://server.tear.test/ws?token=abc");
              const proto = Object.getPrototypeOf(sock) as object;
              const has = {
                addEventListener: "addEventListener" in proto,
                removeEventListener: "removeEventListener" in proto,
                dispatchEvent: "dispatchEvent" in proto,
                onopen: "onopen" in proto,
                onmessage: "onmessage" in proto,
                onerror: "onerror" in proto,
                onclose: "onclose" in proto,
                onping: "onping" in proto,
                onpong: "onpong" in proto,
              };
              let earlyName = "";
              let earlyIsDom = false;
              let earlyMsg = "";
              try {
                sock.send("too early");
              } catch (err) {
                earlyName = (err as Error).name;
                earlyIsDom = err instanceof DOMException;
                earlyMsg = (err as Error).message;
              }
              let earlyCbThrew = "";
              try {
                sock.send("too early cb", () => log.push("early-cb-called"));
              } catch (err) {
                earlyCbThrew = (err as Error).message;
              }
              sock.on("open", () => log.push(["on:open"]));
              const dup = (ev: Event) => log.push(["ael:open:dup", ev.type, ev.target === sock]);
              sock.addEventListener("open", dup);
              sock.addEventListener("open", dup);
              const removed = () => log.push(["ael:open:removed"]);
              sock.addEventListener("open", removed);
              sock.removeEventListener("open", removed);
              const onceListener = (ev: Event) => log.push(["ael:open:once", ev.type, ev.target === sock]);
              sock.addEventListener("open", onceListener, { once: true });
              const onceRemoved = () => log.push(["ael:open:once-removed"]);
              sock.addEventListener("open", onceRemoved, { once: true });
              sock.removeEventListener("open", onceRemoved);
              const objListener = {
                tag: "obj",
                handleEvent(ev: Event) {
                  log.push(["ael:open:obj", this.tag, ev.type, ev.target === sock]);
                },
              };
              sock.addEventListener("open", objListener);
              const attr1 = () => log.push(["onopen:1"]);
              const attr2 = (ev: Event) => log.push(["onopen:2", ev.type, ev.target === sock]);
              sock.onopen = attr1;
              sock.removeEventListener("open", attr1);
              const attrStillSet = sock.onopen === attr1;
              sock.onopen = attr2;
              sock.addEventListener("open", attr2);
              const attrIndependent = sock.onopen === attr2;
              sock.addEventListener("message", (ev) => {
                const d = (ev as MessageEvent).data as unknown;
                log.push([
                  "ael:message",
                  ev.type,
                  ev.target === sock,
                  typeof d,
                  Buffer.isBuffer(d),
                  typeof d === "string" ? d : [...(d as Buffer)],
                ]);
              });
              sock.onmessage = (ev) => {
                const d = ev.data as unknown;
                log.push(["onmessage", typeof d === "string" ? d : [...(d as Buffer)]]);
              };
              sock.on("message", (d: Buffer, isBinary: boolean) => {
                log.push(["on:message", Buffer.isBuffer(d), isBinary, d.toString("utf8")]);
              });
              sock.addEventListener("close", (ev) => {
                const c = ev as CloseEvent;
                log.push(["ael:close", c.type, c.target === sock, c.code, c.reason, c.wasClean]);
              });
              sock.onclose = (ev) => {
                const c = ev as CloseEvent;
                log.push(["onclose", c.code, c.reason, c.wasClean]);
              };
              return { has, earlyName, earlyIsDom, earlyMsg, earlyCbThrew, attrStillSet, attrIndependent, initialOnError: sock.onerror };
            }
            if (a.kind === "clear-onopen") {
              sock!.onopen = "not-a-function" as unknown as null;
              const afterNonFn = sock!.onopen;
              sock!.removeEventListener("open", () => {});
              sock!.emit("open");
              return { afterNonFn, log: log.splice(0) };
            }
            if (a.kind === "send-closed-cb") {
              sock!.send("late");
              sock!.send("late", (err?: Error) => log.push(["closed-cb", err instanceof Error, err?.message]));
              return null;
            }
            return log.splice(0);
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    const init = ok(await h.act({ kind: "connect" })).result as Record<string, unknown>;
    expect(init["has"]).toEqual(realSurface.has);
    expect(init["earlyName"]).toBe(realSurface.earlyName);
    expect(init["earlyIsDom"]).toBe(realSurface.earlyIsDom);
    expect(init["earlyMsg"]).toBe(realSurface.earlyMsg);
    expect(init["earlyCbThrew"]).toBe(realSurface.earlyMsg);
    expect(init["attrStillSet"]).toBe(true);
    expect(init["attrIndependent"]).toBe(true);
    expect(init["initialOnError"]).toBeNull();

    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    ok(await h.deliver(ws.text("client/0", "server", "client", "hi")));
    ok(await h.deliver(ws.bytes("client/0", "server", "client", [5, 6])));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["on:open"],
      ["ael:open:dup", "open", true],
      ["ael:open:once", "open", true],
      ["ael:open:obj", "obj", "open", true],
      ["onopen:2", "open", true],
      ["onopen:2", "open", true],
      ["ael:message", "message", true, "string", false, "hi"],
      ["onmessage", "hi"],
      ["on:message", true, false, "hi"],
      ["ael:message", "message", true, "object", true, [5, 6]],
      ["onmessage", [5, 6]],
      ["on:message", true, true, Buffer.from([5, 6]).toString("utf8")],
    ]);
    expect(ok(await h.act({ kind: "clear-onopen" })).result).toEqual({
      afterNonFn: null,
      log: [
        ["on:open"],
        ["ael:open:dup", "open", true],
        ["ael:open:obj", "obj", "open", true],
        ["onopen:2", "open", true],
      ],
    });
    expect(realSurface).toMatchObject({
      reqUrl: "/ws?token=abc",
      reqHostPresent: true,
      reqRemote: "127.0.0.1",
      reqIsReadable: true,
      reqComplete: true,
    });
    ok(await h.deliver(ws.close("client/0", "server", "client", 1000, "bye")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["ael:close", "close", true, 1000, "bye", true],
      ["onclose", 1000, "bye", true],
    ]);
    ok(await h.act({ kind: "send-closed-cb" }));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["closed-cb", true, "WebSocket is not open: readyState 3 (CLOSED)"],
    ]);
  });

  // What a real ws gives, on Node and on Bun.
  for (const [what, answer, message, fields] of [
    ["a response", { kind: "response", status: 403, headers: {}, body: { text: "no" } }, "Unexpected server response: 403", {}],
    ["a streamed response", { kind: "response", status: 401, headers: {}, stream: true }, "Unexpected server response: 401", {}],
    ["a reset", { kind: "reset", reason: "cut" }, "socket hang up", { code: "ECONNRESET" }],
    [
      "nothing serving",
      { kind: "reset", reason: "server isn't serving", refused: true },
      "connect ECONNREFUSED 127.0.0.1:80",
      {
        code: "ECONNREFUSED",
        errno: [...getSystemErrorMap()].find(([, [name]]) => name === "ECONNREFUSED")?.[0] ?? -constants.errno.ECONNREFUSED,
        syscall: "connect",
        address: "127.0.0.1",
        port: 80,
      },
    ],
  ] as const) {
    test(`a connection refused with ${what} fails with ws's error`, async () => {
      const log: unknown[] = [];
      const h = track(
        drive(
          js<null, null>({
            runtime: builtins(),
            start: () => null,
            act: () => {
              const sock = new WsSocket("ws://server.tear.test/nope");
              sock.on("error", (e: Error) => log.push([e.message, { ...e }]));
              sock.on("close", (c: number) => log.push(c));
            },
          }),
          "client",
        ),
      );
      ok(await h.open());
      ok(await h.act(null));
      const r = ok(await h.deliver({ conn: "client/0", from: "server", to: "client", ...answer } as Message));
      expect(log).toEqual([[message, fields], 1006]);
      // Nothing reads a streamed body, so it's cut.
      expect(r.out).toMatchObject("stream" in answer ? [{ conn: "client/0", to: "server", kind: "reset" }] : []);
    });
  }

  test("WsSocket error and abnormal close deliver ErrorEvent and CloseEvent (wasClean: false)", async () => {
    const log: unknown[] = [];
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "connect") {
              const sock = new WsSocket("ws://server.tear.test/nope");
              sock.addEventListener("error", (ev) => {
                const e = ev as Event & { error?: unknown; message?: string };
                log.push(["ael:error", e.type, (e.target as unknown) === sock, e.error instanceof Error, e.message]);
              });
              sock.onerror = (ev) => {
                const e = ev as Event & { error?: unknown; message?: string };
                log.push(["onerror", e.type, (e.target as unknown) === sock, e.error instanceof Error, e.message]);
              };
              sock.addEventListener("close", (ev) => {
                const c = ev as CloseEvent;
                log.push(["ael:close", c.code, c.reason, c.wasClean]);
              });
            }
            return log.splice(0);
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.reset("client/0", "server", "client", "refused")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["ael:error", "error", true, true, "socket hang up"],
      ["onerror", "error", true, true, "socket hang up"],
      ["ael:close", 1006, "", false],
    ]);
  });

  test("WsServer passes a Node IncomingMessage to connection and handleProtocols (keeping Bun.serve on Request)", async () => {
    const seen: unknown[] = [];
    const readReq = (req: unknown) => {
      const r = req as http.IncomingMessage;
      return {
        isReadable: r instanceof Readable,
        isRequest: req instanceof Request,
        method: r.method,
        url: r.url,
        host: r.headers.host,
        upgrade: r.headers.upgrade,
        connectionHeader: r.headers.connection,
        version: r.headers["sec-websocket-version"],
        hasKey: typeof r.headers["sec-websocket-key"] === "string" && r.headers["sec-websocket-key"].length > 0,
        protocols: r.headers["sec-websocket-protocol"],
        hasRawHeaders: Array.isArray(r.rawHeaders) && r.rawHeaders.includes("host"),
        httpVersion: r.httpVersion,
        complete: r.complete,
        aborted: r.aborted,
        remoteAddress: r.socket.remoteAddress,
        encrypted: (r.socket as { encrypted?: boolean }).encrypted,
        connectionMatchesSocket: r.connection === r.socket,
      };
    };
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => {
            const wss = new WsServer({
              port: 8080,
              handleProtocols: (protocols, req) => {
                seen.push(["handleProtocols", [...protocols], readReq(req)]);
                return [...protocols][0] ?? false;
              },
            });
            wss.on("connection", (socket: WsSocket, req: unknown) => {
              seen.push(["connection", readReq(req)]);
              socket.addEventListener("message", (ev) => {
                const d = (ev as MessageEvent).data as unknown;
                seen.push(["srv:ael:message", (ev.target as unknown) === socket, typeof d, d]);
              });
              socket.onmessage = (ev) => {
                seen.push(["srv:onmessage", typeof ev.data, ev.data]);
              };
            });
            return null;
          },
          act: () => seen.splice(0),
        }),
        "server",
      ),
    );
    ok(await h.open({
      urls: {
        client: "http://client.tear.test",
        server: "http://server.tear.test:8080",
      },
    }));
    ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test:8080/ws?token=abc&v=2", ["chat.v1"])));
    ok(await h.deliver(ws.text("c/0", "c", "server", "ping")));
    const expectedReq = {
      isReadable: true,
      isRequest: false,
      method: "GET",
      url: "/ws?token=abc&v=2",
      host: "server.tear.test:8080",
      upgrade: "websocket",
      connectionHeader: "Upgrade",
      version: "13",
      hasKey: true,
      protocols: "chat.v1",
      hasRawHeaders: true,
      httpVersion: "1.1",
      complete: true,
      aborted: false,
      remoteAddress: "127.0.0.1",
      encrypted: false,
      connectionMatchesSocket: true,
    };
    expect(ok(await h.act({})).result).toEqual([
      ["handleProtocols", ["chat.v1"], expectedReq],
      ["connection", expectedReq],
      ["srv:ael:message", true, "string", "ping"],
      ["srv:onmessage", "string", "ping"],
    ]);

    // wss:// marks socket.encrypted = true and omits query when none is present.
    const hTls = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => {
            const wss = new WsServer({ port: 443 });
            wss.on("connection", (_socket: WsSocket, req: unknown) => {
              seen.push(["tls", readReq(req)]);
            });
            return null;
          },
          act: () => seen.splice(0),
        }),
        "server",
      ),
    );
    ok(await hTls.open({ urls: { client: "http://client.tear.test", server: "https://server.tear.test" } }));
    ok(await hTls.deliver(ws.open("c/1", "c", "server", "wss://server.tear.test")));
    expect(ok(await hTls.act({})).result).toEqual([
      [
        "tls",
        {
          ...expectedReq,
          url: "/",
          host: "server.tear.test",
          protocols: undefined,
          encrypted: true,
        },
      ],
    ]);

    // Bun.serve still receives a standard web Request.
    let bunWasRequest = false;
    const hBun = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => {
            Bun.serve({
              fetch(req, srv) {
                bunWasRequest = req instanceof Request;
                return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
              },
              websocket: { message() {} },
            });
            return null;
          },
          act: () => bunWasRequest,
        }),
        "server",
      ),
    );
    ok(await hBun.open());
    ok(await hBun.deliver(ws.open("c/2", "c", "server", "ws://server.tear.test/bun")));
    expect(ok(await hBun.act({})).result).toBe(true);
  });

  // What ws 8.23.4 and Node's global give on Node 24 and 26, and Bun's own ws and global on 1.4.4, 1.4.5 and 1.5.0.
  test("a client's url is its address in full, login included, whatever its state, and a ws server's socket has none", async () => {
    const changed = new URL("ws://server.tear.test/page");
    const addresses: [address: string | URL, url: string][] = [
      ["ws://server.tear.test/page", "ws://server.tear.test/page"],
      ["ws://server.tear.test", "ws://server.tear.test/"],
      ["ws://server.tear.test?a=b", "ws://server.tear.test/?a=b"],
      ["ws://SERVER.tear.test/a/../b c", "ws://server.tear.test/b%20c"],
      ["ws://us%40er:p%20s@server.tear.test", "ws://us%40er:p%20s@server.tear.test/"],
      [new URL("ws://server.tear.test/page"), "ws://server.tear.test/page"],
      [changed, "ws://server.tear.test/page"],
      ["http://server.tear.test/page", "ws://server.tear.test/page"],
      [" WS://server.tear.test/page", "ws://server.tear.test/page"],
      [new URL("HTTP://us:p@server.tear.test"), "ws://us:p@server.tear.test/"],
      ["ws://server.tear.test/page#", "ws://server.tear.test/page#"], // only ws takes it
    ];
    for (const engine of ["node", "bun"] as const) {
      for (const kind of ["ws", "global"] as const) {
        let socket!: WsSocket | WebSocket;
        const seen: unknown[] = [];
        const see = () => seen.push([socket.readyState, socket.url]);
        const act = (_app: null, i: number) => {
          const [address] = addresses[i]!;
          changed.pathname = "/page";
          socket = kind === "ws" ? new WsSocket(address, undefined, undefined, engine) : new WebSocket(address);
          changed.pathname = "/since";
          see();
          socket.onopen = () => {
            see();
            socket.close();
            see();
          };
          if (socket instanceof WsSocket) socket.on("error", () => {});
          socket.onclose = see;
        };
        const h = track(drive(js<null, number>({ engine, runtime: builtins(), start: () => null, act }), "client"));
        ok(await h.open());
        for (const [i, [, url]] of addresses.entries()) {
          if (kind === "global" && url.endsWith("#")) continue;
          for (const refused of [false, true]) {
            seen.length = 0;
            const { conn, url: asked } = ok(await h.act(i)).out[0] as Extract<Message, { kind: "ws-open" }>;
            expect(asked).toBe(url.replace(/us.*@|#$/g, "")); // neither a login nor a fragment goes out
            if (refused) ok(await h.deliver({ conn, from: "server", to: "client", kind: "response", status: 401, headers: {}, body: { text: "no" } }));
            else {
              ok(await h.deliver(ws.accept(conn, "server", "client")));
              ok(await h.deliver(ws.close(conn, "server", "client")));
            }
            const states = refused ? [CONNECTING, CLOSED] : [CONNECTING, OPEN, CLOSING, CLOSED];
            expect({ engine, kind, i, seen }).toEqual({ engine, kind, i, seen: states.map((state) => [state, url]) });
          }
        }
      }
    }

    let served: WsSocket | null = null;
    const start = () => void new WsServer({ port: 8080 }).on("connection", (s: WsSocket) => (served = s));
    const h = track(drive(js<void, null>({ runtime: builtins(), start, act: () => null }), "server"));
    ok(await h.open());
    ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/page")));
    expect(["url" in served!, served!.url, WsSocket.prototype.url]).toEqual([true, undefined, undefined]);
  });

  test("protocol, readyState, url and the on… attributes are enumerable, as ws 8 defines them", () => {
    for (const name of ["protocol", "readyState", "url", "onopen", "onmessage", "onerror", "onclose"]) {
      expect(Object.getOwnPropertyDescriptor(WsSocket.prototype, name)?.enumerable).toBe(true);
    }
  });

  // What ws 8.23.4 gives on Node 22, 24 and 26, and Bun's own ws on 1.4.4, 1.4.5 and 1.5.0.
  test("a socket's events are instances of ws's own classes, not the runtime's, and have only its fields", async () => {
    let cleanSock: WsSocket | null = null;
    let errSock: WsSocket | null = null;
    const events: Event[] = [];
    const wire = (s: WsSocket) => {
      for (const type of ["open", "message", "error", "close"] as const) {
        s[`on${type}`] = (ev: Event) => events.push(ev);
        s.addEventListener(type, (ev) => events.push(ev));
      }
    };
    const h = track(
      drive(
        js<null, "clean" | "fail">({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            if (a === "clean") {
              cleanSock = new WsSocket("ws://server.tear.test/clean");
              wire(cleanSock);
            } else {
              errSock = new WsSocket("ws://server.tear.test/fail");
              wire(errSock);
            }
            return null;
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    const c1 = ok(await h.act("clean")).out[0]!.conn;
    ok(await h.deliver(ws.accept(c1, "server", "client")));
    ok(await h.deliver(ws.text(c1, "server", "client", "hi")));
    ok(await h.deliver(ws.close(c1, "server", "client", 1000, "bye")));
    const c2 = ok(await h.act("fail")).out[0]!.conn;
    ok(await h.deliver({ conn: c2, from: "server", to: "client", kind: "response", status: 403, headers: {}, body: { text: "" } }));

    const seen = events.map((ev) => {
      const classes: string[] = [];
      for (let p = Object.getPrototypeOf(ev) as object; p !== Object.prototype; p = Object.getPrototypeOf(p) as object) classes.push(p.constructor.name);
      const fields: Record<string, unknown> = {};
      for (const name in ev) fields[name] = ev[name as keyof Event];
      return [classes, fields];
    });
    // Each listener gets an event of its own: open, message, clean close on c1; error, 1006 close on c2.
    expect(new Set(events).size).toBe(10);
    const errObj = (events[6] as unknown as { error: Error }).error;
    expect(seen).toEqual(
      [
        [["Event"], { target: cleanSock, type: "open" }],
        [["MessageEvent", "Event"], { target: cleanSock, type: "message", data: "hi" }],
        [["CloseEvent", "Event"], { target: cleanSock, type: "close", code: 1000, reason: "bye", wasClean: true }],
        [["ErrorEvent", "Event"], { target: errSock, type: "error", error: errObj, message: "Unexpected server response: 403" }],
        [["CloseEvent", "Event"], { target: errSock, type: "close", code: 1006, reason: "", wasClean: false }],
      ].flatMap((one) => [one, one]),
    );
    const [openEv, , msgEv, , closeEv, , errEv] = events;
    // Reflective shape matches ws/lib/event-target.js: base inherits Function.prototype, per-field symbols, named getters, constructor defaults.
    expect(Object.getPrototypeOf(openEv!.constructor)).toBe(Function.prototype);
    expect([openEv, msgEv, errEv, closeEv].map((ev) => Object.getOwnPropertySymbols(ev!).length)).toEqual([2, 3, 4, 5]);
    expect(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(msgEv!), "data")?.get?.name).toBe("get data");
    const msgCopy = new (msgEv!.constructor as new (t: string) => { type: string; target: unknown; data: unknown })("message");
    expect([msgCopy.type, msgCopy.target, msgCopy.data]).toEqual(["message", null, null]);
    const closeCopy = new (closeEv!.constructor as new (t: string) => { code: number; reason: string; wasClean: boolean })("close");
    expect([closeCopy.code, closeCopy.reason, closeCopy.wasClean]).toEqual([0, "", false]);
    const errCopy = new (errEv!.constructor as new (t: string) => { error: unknown; message: string })("error");
    expect([errCopy.error, errCopy.message]).toEqual([null, ""]);

    for (const ev of events) {
      expect([Event, MessageEvent, ErrorEvent, CloseEvent].filter((Class) => ev instanceof Class)).toEqual([]);
      // The fields are getters on the classes.
      expect([String(ev), JSON.stringify(ev), Object.getOwnPropertyNames(ev)]).toEqual(["[object Object]", "{}", []]);
      expect(() => Object.assign(ev, { type: "other" })).toThrow(TypeError);
    }
  });

  test("an error event for an error without a message carries an empty message, as ws does", () => {
    const sock = new WsSocket({ server: {} as TearServerWebSocket });
    const log: unknown[] = [];
    sock.addEventListener("error", (ev) => log.push((ev as ErrorEvent).message));
    sock.emit("error", { code: "ECONNRESET" });
    sock.emit("error", new Error("plain"));
    expect(log).toEqual(["", "plain"]);
  });

  test("addEventListener's once takes any truthy value, as ws does", () => {
    const sock = new WsSocket({ server: {} as TearServerWebSocket });
    const log: unknown[] = [];
    for (const once of [true, 1, 0, undefined]) sock.addEventListener("error", () => log.push(once), { once: once as boolean });
    sock.emit("error", new Error("first"));
    expect(log.splice(0)).toEqual([true, 1, 0, undefined]);
    sock.emit("error", new Error("second"));
    expect(log).toEqual([0, undefined]);
  });

  for (const [state, calls, out] of [
    ["connecting", ["terminate", "terminate"], [{ kind: "reset", reason: "terminated" }]],
    ["connecting", ["close"], [{ kind: "reset", reason: "aborted" }]],
    ["open", ["terminate", "terminate"], [{ kind: "reset", reason: "terminated" }]],
    ["open", ["close", "terminate"], [{ kind: "ws-close", code: 1005, reason: "" }, { kind: "reset", reason: "terminated" }]],
  ] as const) {
    test(`a client socket's ${calls.join("() then ")}() while ${state} stays CLOSING until it closes with 1006, as ws does`, async () => {
      const log: unknown[] = [];
      let sock: WsSocket | null = null;
      const h = track(
        drive(
          js<null, { kind: string }>({
            runtime: builtins(),
            start: () => null,
            act: (_app, a) => {
              if (a.kind === "connect") {
                sock = new WsSocket("ws://server.tear.test/feed");
                return null;
              }
              if (a.kind === "cut") {
                for (const call of calls) sock![call]();
                sock!.on("error", (err: Error) => log.push(["error", err.message, sock!.readyState]));
                sock!.addEventListener("close", (ev) => {
                  const e = ev as CloseEvent;
                  log.push(["close", e.code, e.reason, e.wasClean, sock!.readyState]);
                });
                return sock!.readyState;
              }
              return log;
            },
          }),
          "client",
        ),
      );
      ok(await h.open());
      ok(await h.act({ kind: "connect" }));
      if (state === "open") ok(await h.deliver(ws.accept("client/0", "server", "client")));
      const cut = ok(await h.act({ kind: "cut" }));
      expect(cut.result).toBe(2);
      expect(json(cut.out)).toEqual(out.map((m) => ({ conn: "client/0", from: "client", to: "server", ...m })));
      expect(ok(await h.act({ kind: "log" })).result).toEqual([
        ...(state === "connecting" ? [["error", "WebSocket was closed before the connection was established", 2]] : []),
        ["close", 1006, "", false, 3],
      ]);
    });
  }

  // What ws 8.23.4 does over a real connection, on Node 24.
  for (const side of ["client", "server"] as const) {
    test(`a ${side} socket's close() takes ws's codes and refuses the rest, as ws does`, async () => {
      const peer = side === "client" ? "server" : "client";
      const conn = "client/0";
      let sock: WsSocket | null = null;
      const h = track(
        drive(
          js<null, { connect?: true; args?: [code?: unknown, reason?: string] }>({
            runtime: builtins(),
            start: () => {
              if (side === "server") new WsServer({ port: 8080 }).on("connection", (s: WsSocket) => (sock = s));
              return null;
            },
            act: (_app, a) => {
              if (a.connect) {
                sock = new WsSocket("ws://server.tear.test/feed");
                return null;
              }
              try {
                sock!.close(...(a.args as [number, string]));
              } catch (err) {
                return [(err as Error).constructor.name, (err as Error).message, sock!.readyState];
              }
              return sock!.readyState;
            },
          }),
          side,
        ),
      );
      for (const [args, code, reason] of [
        [[], 1005, ""],
        [[1000, "done"], 1000, "done"],
        [[1001, "going away"], 1001, "going away"],
        [[1008], 1008, ""],
        [[1011], 1011, ""],
        [[1000.5], 1000, ""],
        [[1001.9, "x"], 1001, "x"],
        [[4999, "x".repeat(123)], 4999, "x".repeat(123)],
      ] as const) {
        ok(await h.open());
        if (side === "client") {
          ok(await h.act({ connect: true }));
          ok(await h.deliver(ws.accept(conn, "server", "client")));
        } else ok(await h.deliver(ws.open(conn, "client", "server", "ws://server.tear.test/")));
        for (const bad of [999, 1004, 1005, 1006, 1015, 2999, 5000, "1000", null]) {
          expect(ok(await h.act({ args: [bad] })).result).toEqual(["TypeError", "First argument must be a valid error code number", OPEN]);
        }
        expect(ok(await h.act({ args: [1000, "x".repeat(124)] })).result).toEqual([
          "RangeError",
          "The message must not be greater than 123 bytes",
          OPEN,
        ]);
        const closed = ok(await h.act({ args: [...args] }));
        expect(closed.result).toBe(CLOSING);
        expect(json(closed.out)).toEqual([{ conn, from: side, to: peer, kind: "ws-close", code, reason }]);
        // Already closing: ws ignores the call before it looks at the code.
        const again = ok(await h.act({ args: [999] }));
        expect([again.result, again.out]).toEqual([CLOSING, []]);
      }
    });
  }

  // Before `close` fires, in the same turn.
  for (const side of ["client", "server"] as const) {
    test(`a ${side} socket that terminates drops what comes next, and says nothing once its trial ended`, async () => {
      for (const next of ["close", "reset", "drop"] as const) {
        const log: unknown[] = [];
        const port = { node: () => side, send: () => {}, fail: (err: unknown) => void log.push(err) };
        const peer = side === "client" ? "server" : "client";
        let inner: TearBunClientWebSocket | TearServerWebSocket;
        if (side === "client") {
          inner = new TearBunClientWebSocket(port, "c/0", "server", new SocketArguments("ws://server.tear.test/", new Headers(), []), "blob");
          inner.deliver({ ...ws.accept("c/0", "server", "client"), seq: 0n } as WireMessage);
          inner.onclose = (ev) => log.push([(ev as CloseEvent).code, (ev as CloseEvent).reason]);
          inner.terminate();
        } else {
          inner = new TearServerWebSocket(port, "c/0", "client", null, { close: (_ws, code, reason) => log.push([code, reason]) }, new Topics(), null);
          new WsSocket({ server: inner }).terminate();
        }
        if (next === "close") inner.deliver({ ...ws.close("c/0", peer, side, 1000, "bye"), seq: 1n } as WireMessage);
        if (next === "reset") inner.deliver({ ...ws.reset("c/0", peer, side), seq: 1n } as WireMessage);
        if (next === "drop") inner.drop();
        await Promise.resolve();
        expect(log).toEqual(next === "drop" ? [] : [[1006, ""]]);
      }
    });
  }

  test("a server socket's terminate() stays CLOSING until close fires, once the caller returns, as ws does", async () => {
    const log: unknown[] = [];
    let sock: WsSocket | null = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime: builtins(),
          start: () => {
            new WsServer({ port: 8080 }).on("connection", (s: WsSocket) => (sock = s));
            return null;
          },
          act: (_app, a) => {
            if (a.kind === "log") return log;
            if (a.kind === "terminate") {
              sock!.terminate();
              sock!.terminate();
              sock!.on("close", (code: number) => log.push(["close", code, sock!.readyState]));
              log.push(["returned", sock!.readyState]);
            } else {
              sock!.on("close", () => {
                throw new Error("the app's close handler failed");
              });
              sock!.terminate();
            }
            return null;
          },
        }),
        "server",
      ),
    );
    ok(await h.open());
    ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/")));
    const cut = ok(await h.act({ kind: "terminate" }));
    expect(json(cut.out)).toEqual([{ conn: "c/0", from: "server", to: "c", kind: "reset", reason: "terminated" }]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["returned", CLOSING],
      ["close", 1006, CLOSED],
    ]);

    // The client's close crosses it: `close` still fires once.
    log.length = 0;
    ok(await h.open());
    ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/")));
    ok(await h.act({ kind: "terminate" }));
    expect(ok(await h.deliver(ws.close("c/0", "c", "server", 1000, "bye"))).out).toEqual([]);
    expect(log).toEqual([["returned", CLOSING], ["close", 1006, CLOSED]]);

    // An error thrown in the handler still fails the step.
    ok(await h.open());
    ok(await h.deliver(ws.open("c/0", "c", "server", "ws://server.tear.test/")));
    expect(JSON.stringify(failed(await h.act({ kind: "throw" })))).toContain("the app's close handler failed");
  });
});
