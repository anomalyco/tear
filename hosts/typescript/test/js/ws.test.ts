/** WebSockets in-band (plan §7.4, §14.2): the client `WebSocket`, `Bun.serve`'s handlers, and the `ws` shim. */
import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import { Readable } from "node:stream";
import { js } from "../../src/js/index.ts";
import { CLOSED, CLOSING, OPEN, TearBunClientWebSocket, TearClientWebSocket, TearServerWebSocket, Topics, WsServer, WsSocket, wsModule } from "../../src/js/ws.ts";
import { builtins } from "../../src/builtins/index.ts";
import type { Message } from "../../src/system/index.ts";
import type { WireMessage } from "../../src/system/protocol.ts";
import { wrapWs } from "../../src/system/hooks.ts";
import { drive, failed, json, msg, ok } from "./helpers.ts";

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
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    const closing = ok(await h.act({ kind: "close", code: 4001 }));
    expect(json(closing.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "ws-close", code: 4001, reason: "bye" }]);
    const echoed = ok(await h.deliver(ws.close("client/0", "server", "client", 4001, "bye")));
    expect(echoed.out).toEqual([]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["open", "", 1],
      ["close", 4001, "bye", true, 3],
    ]);
  });

  test("a close the server starts is echoed back, with its code and reason", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    const r = ok(await h.deliver(ws.close("client/0", "server", "client", 1001, "going away")));
    expect(json(r.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "ws-close", code: 1001, reason: "going away" }]);
    expect((ok(await h.act({ kind: "log" })).result as unknown[]).at(-1)).toEqual(["close", 1001, "going away", true, 3]);
  });

  test("a reset (a cut) closes it abnormally: error, then close with code 1006; later frames are dropped", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.accept("client/0", "server", "client")));
    ok(await h.deliver(ws.reset("client/0", "server", "client", "cut")));
    ok(await h.deliver(ws.text("client/0", "server", "client", "late")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["open", "", 1], ["error"], ["close", 1006, "", false, 3]]);
  });

  test("a reset before the accept fails the connection with 1006 and frees inFlight", async () => {
    const h = client();
    ok(await h.open());
    ok(await h.act({ kind: "connect" }));
    ok(await h.deliver(ws.reset("client/0", "server", "client", "server refused the upgrade")));
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["error"], ["close", 1006, "", false, 3]]);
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
        const socket = new Client(port, "client/0", "server", "ws://server.tear.test/", [], "blob");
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

  test("send supports string, ArrayBuffer, and sliced TypedArray; rejects Blob in-band", async () => {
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
              try {
                socket!.send(new Blob([new Uint8Array([7])]));
                return "no throw";
              } catch (err) {
                return `${(err as Error).name}: ${(err as Error).message}`;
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
    expect(r.result).toBe("TypeError: tear: Blob frames aren't supported in-band; send a string or bytes");
    expect(json(r.out)).toEqual([
      { conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { text: "text" } },
      { conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { bytes: Buffer.from([1, 2, 3]).toString("base64") } },
      { conn: "client/0", from: "client", to: "server", kind: "ws-message", body: { bytes: Buffer.from([4, 5, 6]).toString("base64") } },
    ]);
  });

  test("an undeclared URL fails at once as unhooked-traffic", async () => {
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => null,
          act: () => {
            try {
              new WebSocket("wss://push.example.com/socket");
            } catch {
              return "caught";
            }
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    const r = failed(await h.act({}));
    expect(r.error.kind).toBe("unhooked-traffic");
    expect(r.error.message).toContain("WebSocket to wss://push.example.com/socket");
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

  test("a reset (a cut) closes the socket with 1006", async () => {
    const h = server();
    ok(await h.open());
    ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test/room?user=ann")));
    ok(await h.deliver(ws.reset("a/0", "a", "server")));
    expect((ok(await h.act({ kind: "log" })).result as unknown[]).at(-1)).toEqual(["close", "ann", 1006, ""]);
  });

  test("a fetch handler that answers instead of upgrading refuses the connection with a reset", async () => {
    const h = server({ refuse: true });
    ok(await h.open());
    const r = ok(await h.deliver(ws.open("a/0", "a", "server", "ws://server.tear.test/room")));
    expect(json(r.out)).toEqual([{ conn: "a/0", from: "server", to: "a", kind: "reset", reason: "server refused the upgrade (403)" }]);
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

  describe("verifyClient", () => {
    type Info = { origin?: string; secure: boolean; req: { url: string; headers: Record<string, string>; socket: { encrypted: boolean; destroy(): void }; destroy(): void } };
    type Done = (accept: boolean, status?: number) => void;
    function checked(verifyClient: unknown) {
      const seen: string[] = [];
      return {
        seen,
        h: track(drive(js<WsServer, string>({
          runtime: builtins(),
          start: () => {
            const wss = new WsServer({ port: 8080, path: "/feed", verifyClient });
            wss.on("connection", (s: WsSocket) => {
              seen.push("connection");
              s.send("private");
            });
            return wss;
          },
          act: (wss, action) => {
            if (action === "close") wss.close();
            return wss.clients.size;
          },
        }), "server")),
      };
    }
    const attempt = (path = "/feed?q=1", id = "c/0") => ws.open(id, "c", "server", `wss://server.tear.test${path}`, ["v2"]);
    const accepted = [{ kind: "ws-accept", protocol: "v2" }, { kind: "ws-message", body: { text: "private" } }];

    test("sync verifier gets the upgrade request, is called only on the matching path, and controls all payload", async () => {
      const infos: Info[] = [];
      const { h, seen } = checked((info: Info) => {
        infos.push(info);
        return info.req.url === "/feed?q=allow";
      });
      ok(await h.open());
      expect(json(ok(await h.deliver(attempt("/wrong"))).out)).toMatchObject([{ kind: "reset" }]);
      expect(infos).toHaveLength(0);
      expect(json(ok(await h.deliver(attempt())).out)).toMatchObject([{ kind: "reset", reason: "server refused the upgrade (401)" }]);
      expect(seen).toEqual([]);
      expect(ok(await h.act("count")).result).toBe(0);
      expect(infos[0]).toMatchObject({ secure: true, req: { url: "/feed?q=1", headers: { host: "server.tear.test", upgrade: "websocket", "sec-websocket-protocol": "v2" }, socket: { encrypted: true } } });
      expect(infos[0]!.origin).toBeUndefined();
      expect(infos[0]!.req.headers.authorization).toBeUndefined();
      expect(json(ok(await h.deliver(attempt("/feed?q=allow", "c/1"))).out)).toMatchObject(accepted);
      expect(ok(await h.act("count")).result).toBe(1);
      expect(seen).toEqual(["connection"]);
    });

    test("callback verdict goes through a virtual timer, once; denial cannot become an acceptance", async () => {
      const { h, seen } = checked((info: Info, done: Done) => {
        setTimeout(() => {
          done(info.req.url.endsWith("allow"), 403);
          done(true);
        }, 10);
      });
      ok(await h.open());
      expect(json(ok(await h.deliver(attempt())).out)).toEqual([]);
      expect(seen).toEqual([]);
      expect(json(ok(await h.timers(h.now + 10_000_000n)).out)).toMatchObject([{ kind: "reset", reason: "server refused the upgrade (403)" }]);
      expect(seen).toEqual([]);
      expect(json(ok(await h.deliver(attempt("/feed?allow", "c/1"))).out)).toEqual([]);
      expect(json(ok(await h.timers(h.now + 10_000_000n)).out)).toMatchObject(accepted);
      expect(seen).toEqual(["connection"]);
    });

    test("a verifier can wait on a fake service without exposing a socket or payload", async () => {
      const { h, seen } = checked((_info: Info, done: Done) => {
        void fetch("http://llm.tear.test/verify").then(res => done(res.ok, 403));
      });
      ok(await h.open());
      const first = json(ok(await h.deliver(attempt())).out);
      expect(first).toMatchObject([{ kind: "request", url: "http://llm.tear.test/verify" }]);
      expect(seen).toEqual([]);
      const denied = ok(await h.deliver(msg.response(first[0].conn, "llm", "server", "denied", 403)));
      expect(json(denied.out)).toMatchObject([{ conn: "c/0", kind: "reset" }]);
      expect(seen).toEqual([]);
      const next = json(ok(await h.deliver(attempt("/feed", "c/1"))).out);
      expect(next).toMatchObject([{ kind: "request", url: "http://llm.tear.test/verify" }]);
      const allowed = ok(await h.deliver(msg.response(next[0].conn, "llm", "server", "allowed", 200)));
      expect(json(allowed.out)).toMatchObject(accepted);
      expect(seen).toEqual(["connection"]);
    });

    test("peer reset and reused connection name suppress an old callback; closing the server rejects pending verification", async () => {
      const callbacks: Done[] = [];
      const { h, seen } = checked((_info: Info, done: Done) => {
        callbacks.push(done);
        setTimeout(() => callbacks.shift()!(true), 10);
      });
      ok(await h.open());
      expect(json(ok(await h.deliver(attempt())).out)).toEqual([]);
      ok(await h.deliver(ws.reset("c/0", "c", "server")));
      ok(await h.timers(h.now + 5_000_000n));
      expect(json(ok(await h.deliver(attempt())).out)).toEqual([]);
      expect(json(ok(await h.timers(h.now + 5_000_000n)).out)).toEqual([]);
      expect(seen).toEqual([]);
      expect(json(ok(await h.act("close")).out)).toMatchObject([{ kind: "reset", reason: "server closed during verification" }]);
      expect(json(ok(await h.timers(h.now + 5_000_000n)).out)).toEqual([]);
      expect(seen).toEqual([]);
    });

    test("verifier throws even after synchronously calling done: the node fails without opening", async () => {
      const { h, seen } = checked((_info: Info, done: Done) => {
        done(true);
        throw new Error("verifier failed");
      });
      ok(await h.open());
      const result = failed(await h.deliver(attempt()));
      expect(result.error.message).toContain("verifier failed");
      expect(json(result.out)).toEqual([]);
      expect(seen).toEqual([]);
    });

    test("async callback rejection before a verdict fails the node", async () => {
      const { h, seen } = checked(async (_info: Info, _done: Done) => {
        await Promise.resolve();
        throw new Error("async verifier failed");
      });
      ok(await h.open());
      const result = failed(await h.deliver(attempt()));
      expect(result.error.message).toContain("async verifier failed");
      expect(json(result.out)).toEqual([]);
      expect(seen).toEqual([]);
    });

    test("a returned promise rejection after denial still fails the node", async () => {
      const { h, seen } = checked(async (_info: Info, done: Done) => {
        done(false);
        await Promise.resolve();
        throw new Error("late verifier failure");
      });
      ok(await h.open());
      const result = failed(await h.deliver(attempt()));
      expect(result.error.message).toContain("late verifier failure");
      expect(json(result.out)).toMatchObject([{ kind: "reset" }]);
      expect(seen).toEqual([]);
    });

    test("async callback verdict is not delayed by unrelated pending work", async () => {
      const { h, seen } = checked(async (_info: Info, done: Done) => {
        await Promise.resolve();
        done(true);
        await new Promise(() => {});
      });
      ok(await h.open());
      expect(json(ok(await h.deliver(attempt())).out)).toMatchObject(accepted);
      expect(seen).toEqual(["connection"]);
    });

    for (const target of ["req", "socket"] as const) {
      test(`destroying the ${target} during verification cannot accept even when the verifier returns true`, async () => {
        const { h, seen } = checked((info: Info) => {
          (target === "req" ? info.req : info.req.socket).destroy();
          return true;
        });
        ok(await h.open());
        expect(json(ok(await h.deliver(attempt())).out)).toMatchObject([{ kind: "reset" }]);
        expect(seen).toEqual([]);
      });
    }

    test("promise-returning single-argument verifier is explicitly unsupported rather than accepted truthily", async () => {
      const { h, seen } = checked(async (_info: Info) => false);
      ok(await h.open());
      const result = failed(await h.deliver(attempt()));
      expect(result.error.kind).toBe("unhooked-traffic");
      expect(json(result.out)).toEqual([]);
      expect(seen).toEqual([]);
    });
  });

  describe("unsupported connection checks are refused, not skipped", () => {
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

    test("non-function verifyClient fails the node as soon as it's set, though the app caught the error", async () => {
      const h = serving(() => {
        try {
          new WsServer({ port: 8080, verifyClient: true });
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

    test("a noServer server runs the HTTP upgrade listener instead of emitting connection automatically", async () => {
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
      expect(failed(await connect(h)).error.kind).toBe("unhooked-traffic");
      expect(seen).toEqual(["upgrade"]);
    });

    test("a plain server runs its upgrade listener and resets if nothing accepts it", async () => {
      const seen: string[] = [];
      const h = serving(() => http.createServer().on("upgrade", () => seen.push("upgrade")).listen(8080));
      ok(await h.open());
      expect(json(ok(await connect(h)).out)).toMatchObject([{ kind: "reset" }]);
      expect(seen).toEqual(["upgrade"]);
    });

    test("a handleUpgrade call without the current request, socket and head remains refused", async () => {
      const h = serving(() => http.createServer().on("upgrade", () => {
        new WsServer({ noServer: true }).handleUpgrade();
      }).listen(8080));
      ok(await h.open());
      expect(failed(await connect(h)).error.kind).toBe("unhooked-traffic");
    });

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

  test("the WebSocket global has no public ping or pong methods", async () => {
    const h = track(
      drive(
        js<null, unknown>({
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
    expect(act.result).toEqual(["undefined", "undefined"]);
  });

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
      // ws can send a Blob. The shim can't, and says so.
      expect(await send(new Blob(["x"]))).toEqual(["TypeError", null]);
      for (const data of [undefined, null, false]) {
        expect(await send(data)).toEqual(bytes(""));
        expect(await send(data, { binary: false })).toEqual([{ text: "" }]);
      }
      expect(await send("")).toEqual([{ text: "" }]);
      expect(await send(42)).toEqual([{ text: "42" }]);
      expect(await send(0)).toEqual([{ text: "0" }]);
      expect(await send(42, { binary: true })).toEqual(bytes("42"));
      expect(await send([65, 66])).toEqual(bytes("AB"));
      expect(await send([65, 66], { binary: false })).toEqual([{ text: "AB" }]);
      expect(await send(new Uint8Array([67]).buffer)).toEqual(bytes("C"));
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
      for (const data of ["late", undefined, false, new Blob(["x"])]) {
        expect(await send(data)).toEqual([]);
        expect(await ping(data)).toEqual([]);
      }
      expect(await ping(Buffer.alloc(126))).toEqual([]);
      expect(callbacks).toBe(9);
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
      ["ael:error", "error", true, true, "WebSocket connection failed"],
      ["onerror", "error", true, true, "WebSocket connection failed"],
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

  test("the on… attributes are enumerable, as ws 8 defines them", () => {
    for (const name of ["onopen", "onmessage", "onerror", "onclose"]) {
      expect(Object.getOwnPropertyDescriptor(WsSocket.prototype, name)?.enumerable).toBe(true);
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
          inner = new TearBunClientWebSocket(port, "c/0", "server", "ws://server.tear.test/", [], "blob");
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
