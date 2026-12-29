import { afterEach, expect, test } from "bun:test";
import http from "node:http";
import https from "node:https";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { WsServer, WsSocket } from "../../src/js/ws.ts";
import { drive, failed, json, msg, ok } from "./helpers.ts";

let hosts: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of hosts) await h.close();
  hosts = [];
});
const open = (conn: string, path: string) => ({ conn, from: "client", to: "server", kind: "ws-open" as const, url: "ws://server.tear.test" + path, protocols: ["chat.v1"] });
const setup = (listen: (server: http.Server, wss: WsServer, seen: string[]) => void, verifyClient?: unknown) => {
  const seen: string[] = [];
  const h = drive(js({
    runtime: builtins(),
    start: () => {
      const wss = new WsServer({ noServer: true, path: "/chat", verifyClient });
      wss.on("connection", (socket: WsSocket) => {
        seen.push("connection");
        socket.send("fictional secret");
        socket.on("message", (data: Buffer) => socket.send(data.toString()));
      });
      const server = http.createServer((_req, res) => res.end("plain"));
      listen(server, wss, seen);
      server.listen(8080);
      return wss;
    },
    act: (wss, action) => {
      if (action === "close") wss.close();
      return { seen, clients: wss.clients.size };
    },
  }), "server");
  hosts.push(h);
  return h;
};

test("noServer authenticates the real upgrade event; reject, ignore, path mismatch, accept and clean up", async () => {
  const h = setup((server, wss, seen) => {
    server.on("upgrade", (req, socket, head) => {
      seen.push(req.url!);
      expect(req.socket as unknown).toBe(socket);
      expect(req.method).toBe("GET");
      expect(req.headers.upgrade).toBe("websocket");
      expect(head.length).toBe(0);
      const token = new URL(req.url!, "http://fictional").searchParams.get("token");
      if (token === "ignore") return;
      if (token !== "fictional-ok") {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws: WsSocket, request: unknown) => {
        expect(request).toBe(req);
        wss.emit("connection", ws, request);
      });
    });
  });
  ok(await h.open());
  expect(json(ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/"))).out)).toMatchObject([{ kind: "response", status: 200 }]);
  for (const [conn,path] of [["client/1","/chat?token=no"], ["client/3","/else?token=fictional-ok"]]) {
    expect(json(ok(await h.deliver(open(conn!,path!))).out)).toMatchObject([{ kind: "reset" }]);
    expect(ok(await h.act({})).result).toMatchObject({ clients: 0 });
  }
  const ignored = failed(await h.deliver(open("client/2", "/chat?token=ignore")));
  expect(ignored.error.kind).toBe("unhooked-traffic");
  expect(json(ignored.out)).toEqual([]);
  expect(ok(await h.act({})).result).toMatchObject({ clients: 0 });
  const accepted = json(ok(await h.deliver(open("client/4","/chat?token=fictional-ok"))).out);
  expect(accepted).toMatchObject([{ kind: "ws-accept", protocol: "chat.v1" }, { kind: "ws-message", body: { text: "fictional secret" } }]);
  expect(ok(await h.act({})).result).toEqual({ seen: ["/chat?token=no", "/else?token=fictional-ok", "/chat?token=ignore", "/chat?token=fictional-ok", "connection"], clients: 1 });
  expect(json(ok(await h.deliver({ conn: "client/4", from: "client", to: "server", kind: "ws-message", body: { text: "ping" } })).out)).toMatchObject([{ kind: "ws-message", body: { text: "ping" } }]);
  ok(await h.deliver({ conn: "client/4", from: "client", to: "server", kind: "ws-close", code: 1000, reason: "" }));
  expect(ok(await h.act({})).result).toMatchObject({ clients: 0 });
});

test("a caught unsupported raw socket operation cannot proceed to accept", async () => {
  const h = setup((server,wss) => server.on("upgrade", (req,socket,head) => {
    try { socket.write("HTTP/1.1 101 Switching Protocols\r\n\r\n"); } catch {}
    wss.handleUpgrade(req,socket,head, (ws: WsSocket) => wss.emit("connection",ws,req));
  }));
  ok(await h.open());
  const reply = failed(await h.deliver(open("client/1","/chat")));
  expect(reply.error.kind).toBe("unhooked-traffic");
  expect(json(reply.out)).toEqual([]);
  expect(ok(await h.act({})).result).toEqual({clients:0,seen:[]});
});

test("the handleUpgrade callback runs in call order before the listener returns; connection is not automatic", async () => {
  const h = setup((server, wss, seen) => server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, () => seen.push("callback"));
    seen.push("after");
  }));
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1","/chat"))).out)).toMatchObject([{ kind: "ws-accept" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 1, seen: ["callback", "after"] });
});

for (const [name, before] of [
  ["request destroyed", (req: http.IncomingMessage) => req.destroy()],
  ["request changed", (req: http.IncomingMessage) => { req.method = "POST"; }],
  ["foreign socket", () => {}],
] as const) {
  test(`a ${name} fails closed when handleUpgrade is called`, async () => {
    const h = setup((server, wss) => server.on("upgrade", (req,socket,head) => {
      before(req);
      try {
        wss.handleUpgrade(req, name === "foreign socket" ? {} : socket, head, (ws: WsSocket) => wss.emit("connection",ws,req));
      } catch {}
    }));
    ok(await h.open());
    const reply = failed(await h.deliver(open("client/1","/chat")));
    expect(reply.error.kind).toBe("unhooked-traffic");
    expect(json(reply.out).every((m: { kind: string }) => m.kind === "reset")).toBe(true);
    expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: [] });
  });
}

test("a noServer without any upgrade listener never gets a connection", async () => {
  const h = setup(() => {});
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1","/chat"))).out)).toMatchObject([{ kind: "reset" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: [] });
});

test("an upgrade listener can return the socket from destroy()", async () => {
  const h = setup((server) => server.on("upgrade", (_req, socket) => socket.destroy()));
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toMatchObject([{ kind: "reset" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: [] });
});

test("an upgrade listener can return the socket from on() after handoff", async () => {
  const h = setup((server, wss, seen) => server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, () => seen.push("upgraded"));
    return socket.on("close", () => seen.push("closed"));
  }));
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toMatchObject([{ kind: "ws-accept" }]);
  ok(await h.deliver({ conn: "client/1", from: "client", to: "server", kind: "ws-close", code: 1000, reason: "" }));
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: ["upgraded", "closed"] });
});

test("verifyClient can return the destroyed request socket without failing the node", async () => {
  const h = setup(handoff, (info: Info) => info.req.socket.destroy());
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toMatchObject([{ kind: "reset" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: ["upgrade", "raw-close", "after"] });
});

test("Bun's imported ws server and HTTP upgrade listener authenticate an application token", async () => {
  const spec = "ws";
  const mod = (await import(spec)) as unknown as { WebSocketServer: typeof WsServer };
  const h = drive(js({
    runtime: builtins(),
    start: () => {
      const wss = new mod.WebSocketServer({ noServer: true });
      wss.on("connection", (ws: WsSocket) => ws.send("fictional private feed"));
      const server = http.createServer().listen(8080);
      server.on("upgrade", (req, socket, head) => {
        if (req.url !== "/?token=demo") return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        wss.handleUpgrade(req, socket, head, (ws: WsSocket) => wss.emit("connection", ws, req));
      });
      return wss;
    },
    act: (wss) => wss.clients.size,
  }), "server");
  hosts.push(h);
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/?token=wrong"))).out)).toMatchObject([{ kind: "reset" }]);
  expect(ok(await h.act({})).result).toBe(0);
  expect(json(ok(await h.deliver(open("client/2", "/?token=demo"))).out)).toMatchObject([
    { kind: "ws-accept" }, { kind: "ws-message", body: { text: "fictional private feed" } },
  ]);
  expect(ok(await h.act({})).result).toBe(1);
});

test("terminating in the handoff callback removes the client immediately", async () => {
  const h = setup((server,wss) => server.on("upgrade", (req,socket,head) =>
    wss.handleUpgrade(req,socket,head, (ws: WsSocket) => ws.terminate())
  ));
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toMatchObject([{ kind: "ws-accept" }, { kind: "reset" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: [] });
});

type Info = { secure: boolean; origin?: string; req: http.IncomingMessage };
type Done = (accept: boolean, status?: number) => void;

const handoff = (server: http.Server, wss: WsServer, seen: string[]) => server.on("upgrade", (req, socket, head) => {
  seen.push("upgrade");
  socket.on("close", () => seen.push("raw-close"));
  wss.handleUpgrade(req, socket, head, (ws: WsSocket, request: unknown) => {
    expect(request).toBe(req);
    seen.push("callback");
    wss.emit("connection", ws, request);
  });
  seen.push("after");
});

test("noServer verifyClient runs before handoff, sees real request fields and rejects before callback", async () => {
  const h = setup(handoff, (info: Info) => {
    expect(info.origin).toBeUndefined();
    expect(info.secure).toBe(false);
    expect(info.req.method).toBe("GET");
    expect(info.req.headers["sec-websocket-protocol"]).toBe("chat.v1");
    expect(info.req.socket).toBe(info.req.connection);
    return info.req.url === "/chat?allow";
  });
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toMatchObject([{ kind: "reset", reason: "server refused the upgrade (401)" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: ["upgrade", "raw-close", "after"] });
  expect(json(ok(await h.deliver(open("client/2", "/chat?allow"))).out)).toMatchObject([{ kind: "ws-accept" }, { kind: "ws-message" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 1, seen: ["upgrade", "raw-close", "after", "upgrade", "callback", "connection", "after"] });
});

test("manual handoff waits on verifyClient, cancels on reset and drops old callbacks on conn reuse", async () => {
  let calls = 0;
  const h = setup(handoff, (_info: Info, done: Done) => {
    const accept = calls++ === 0;
    setTimeout(() => done(accept, 403), 10);
  });
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toEqual([]);
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: ["upgrade", "after"] });
  ok(await h.deliver({ conn: "client/1", from: "client", to: "server", kind: "reset", reason: "cut" }));
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: ["upgrade", "after", "raw-close"] });
  // A frame already on the link is dropped, not delivered to a socket that never opened.
  expect(json(ok(await h.deliver({ conn: "client/1", from: "client", to: "server", kind: "ws-message", body: { text: "late" } })).out)).toEqual([]);
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toEqual([]);
  expect(json(ok(await h.timers(h.now + 10_000_000n)).out)).toMatchObject([{ kind: "reset", reason: "server refused the upgrade (403)" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: ["upgrade", "after", "raw-close", "upgrade", "after", "raw-close"] });
});

test("manual asynchronous permit opens exactly once and only after the timer", async () => {
  const h = setup(handoff, (_info: Info, done: Done) => setTimeout(() => { done(true); done(true); }, 10));
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toEqual([]);
  expect(json(ok(await h.timers(h.now + 10_000_000n)).out)).toMatchObject([{ kind: "ws-accept" }, { kind: "ws-message" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 1, seen: ["upgrade", "after", "callback", "connection"] });
});

test("server close cancels a manual pending verifyClient verdict", async () => {
  const h = setup(handoff, (_info: Info, done: Done) => setTimeout(() => done(true), 10));
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toEqual([]);
  expect(json(ok(await h.act("close")).out)).toMatchObject([{ kind: "reset" }]);
  expect(json(ok(await h.timers(h.now + 10_000_000n)).out)).toEqual([]);
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: ["upgrade", "after", "raw-close"] });
});

for (const target of ["request", "socket"] as const) {
  test(`destroying the manual ${target} inside verifyClient prevents acceptance`, async () => {
    const h = setup(handoff, (info: Info) => {
      (target === "request" ? info.req : info.req.socket).destroy();
      return true;
    });
    ok(await h.open());
    expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toMatchObject([{ kind: "reset" }]);
    expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: ["upgrade", "raw-close", "after"] });
  });
}

test("a listener returning a promise after inline handoff still fails and closes the opened socket", async () => {
  const h = setup((server, wss) => server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, () => {});
    return Promise.resolve();
  }));
  ok(await h.open());
  const result = failed(await h.deliver(open("client/1", "/chat")));
  expect(result.error.kind).toBe("unhooked-traffic");
  expect(json(result.out)).toMatchObject([{ kind: "ws-accept" }, { kind: "reset" }]);
  expect(ok(await h.act({})).result).toEqual({ clients: 0, seen: [] });
});

for (const caught of [false, true]) {
  test(`a manual verifier throw unwinds handleUpgrade (${caught ? "caught" : "uncaught"})`, async () => {
    const error = new Error("manual verify failed");
    const events: string[] = [];
    let late: Done | undefined;
    const h = setup((server, wss) => server.on("upgrade", (req, socket, head) => {
      socket.on("close", () => events.push("close"));
      try {
        wss.handleUpgrade(req, socket, head, () => events.push("accept"));
        events.push("after");
      } catch (err) {
        expect(err).toBe(error);
        if (!caught) throw err;
        events.push("caught");
      }
    }), (_info: Info, done: Done) => { late = done; throw error; });
    ok(await h.open());
    const reply = await h.deliver(open("client/1", "/chat"));
    if (caught) {
      expect(json(ok(reply).out)).toMatchObject([{ kind: "reset" }]);
    } else {
      expect(failed(reply).error.message).toContain(error.message);
      expect(json(reply.out)).toEqual([]);
    }
    expect(events).toEqual(caught ? ["caught", "close"] : ["close"]);
    late!(true);
    expect(ok(await h.act({})).result).toMatchObject({ clients: 0 });
    expect(events).not.toContain("accept");
  });
}

test("a listener can send a rejection after catching a verifier throw", async () => {
  const seen: string[] = [];
  const error = new Error("verifier unavailable");
  const h = setup((server, wss) => server.on("upgrade", (req, socket, head) => {
    socket.on("close", () => seen.push("close"));
    try {
      wss.handleUpgrade(req, socket, head, () => seen.push("accept"));
    } catch (err) {
      expect(err).toBe(error);
      seen.push("caught");
      socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
    }
  }), () => { throw error; });
  ok(await h.open());
  expect(json(ok(await h.deliver(open("client/1", "/chat"))).out)).toMatchObject([
    { kind: "reset", reason: "server refused the upgrade (503)" },
  ]);
  expect(seen).toEqual(["caught", "close"]);
  expect(ok(await h.act({})).result).toMatchObject({ clients: 0 });
});

for (const manual of [true, false]) {
  const mode = manual ? "noServer" : "attached";
  const serving = (secure: boolean, options: ConstructorParameters<typeof WsServer>[0]) => {
    const h = drive(js({
      runtime: builtins(),
      start: () => {
        const server = (secure ? https.createServer() : http.createServer()).listen(8080);
        const wss = new WsServer({ ...(manual ? { noServer: true } : { server }), ...options });
        if (manual) server.on("upgrade", (req, socket, head) => wss.handleUpgrade(req, socket, head, () => {}));
        return wss;
      },
      act: wss => wss.clients.size,
    }), "server");
    hosts.push(h);
    return h;
  };
  test(`${mode} refuses an unoffered subprotocol without opening a socket`, async () => {
    const h = serving(false, { handleProtocols: () => "unoffered" });
    ok(await h.open());
    const reply = failed(await h.deliver(open("client/1", "/")));
    expect(reply.error.message).toContain("unoffered protocol");
    expect(json(reply.out)).toEqual([]);
    expect(ok(await h.act({})).result).toBe(0);
  });
  test(`${mode} uses 401 for a zero rejection status`, async () => {
    const h = serving(false, { verifyClient: (_info: Info, done: Done) => done(false, 0) });
    ok(await h.open());
    expect(json(ok(await h.deliver(open("client/1", "/"))).out)).toMatchObject([
      {kind: "reset", reason: "server refused the upgrade (401)"},
    ]);
  });
  for (const secure of [true, false]) {
    test(`${mode} exposes the ${secure ? "HTTPS" : "HTTP"} server transport even when the request URL differs`, async () => {
      const seen: boolean[] = [];
      const h = serving(secure, { verifyClient: (info: Info) => { seen.push(info.secure); return true; } });
      ok(await h.open());
      const result = ok(await h.deliver({ ...open("client/1", "/"), url: (secure ? "ws:" : "wss:") + "//server.tear.test/" }));
      expect(json(result.out)).toMatchObject([{kind: "ws-accept"}]);
      expect(seen).toEqual([secure]);
    });
  }
}
