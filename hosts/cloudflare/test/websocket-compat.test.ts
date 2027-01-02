/**
 * What a WebSocket does by the Worker's compatibility date and flags: `binaryType`'s default, who
 * answers the peer's close, and what a listener that throws stops. And what the app sees of a
 * connection that ended without a close, whatever the date. The expectations were recorded from
 * workerd 1.20261216.1.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtins } from "@tear/host/builtins";
import { effect } from "@tear/host/effect";
import type { WireMessage } from "@tear/host/system";
import { cloudflare } from "../src/index.ts";
import { SocketEnd } from "../src/websocket.ts";
import { compatible } from "../src/wrangler.ts";
import { MS, Rig, T0 } from "./helpers.ts";

const BLOB = ["websocket_standard_binary_type", "no_websocket_standard_binary_type"] as const;
const REPLY = ["web_socket_auto_reply_to_close", "web_socket_manual_reply_to_close"] as const;
const REPORT = ["spec_compliant_dispatch_exceptions", "no_spec_compliant_dispatch_exceptions"] as const;

test.each([
  ["blobMessages", "2026-03-16", "2026-03-17", BLOB],
  ["autoReplyToClose", "2026-04-06", "2026-04-07", REPLY],
  ["reportThrows", "2026-09-14", "2026-09-15", REPORT],
] as const)("%s is off up to %s and on from %s, unless a flag says; without a date it's on", (behaviour, before, since, [on, off]) => {
  const has = (compatibilityDate: string | null, ...compatibilityFlags: string[]) => compatible({ compatibilityDate, compatibilityFlags }, behaviour);
  expect([has(before), has(since), has(null)]).toEqual([false, true, true]);
  expect([has(before, on), has(since, off), has(null, off)]).toEqual([true, false, false]);
  expect(() => has(since, on, off)).toThrow(`Compatibility flags are mutually contradictory: ${on} vs ${off}`);
  // As on workerd, a day up to 31 is fine in any month.
  expect(has("2027-02-30")).toBe(true);
  for (const date of ["", "2026-3-17", "2026-13-01", "1999-01-01"]) expect(() => has(date)).toThrow(`Invalid compatibility date: ${date}`);
});

const dir = mkdtempSync(join(tmpdir(), "tear-cf-ws-compat-"));
writeFileSync(
  join(dir, "worker.js"),
  `const log = [];
  const room = new Set();
  function listen(ws, ctx) {
    ws.addEventListener("message", async ({ data }) => {
      if (data === "timer") return void setTimeout(() => log.push("timer"), 2000);
      if (data === "arraybuffer" || data === "nonsense") ws.binaryType = data;
      if (typeof data === "string") return ws.send(data);
      log.push(data.constructor.name);
      ws.send(data);
      ws.send("sent");
    });
    ws.addEventListener("message", ({ data }) => {
      if (data === "abort") ctx.abort("planned");
      if (data === "fail") {
        // The second write is unconfirmed when the object fails: what it sends from there is held.
        ctx.storage.put("k", 1).then(() => {
          ctx.storage.put("k", 2);
          const aborter = new AbortController();
          fetch("http://payments.tear.test/", { signal: aborter.signal }).catch(() => {});
          aborter.abort();
        });
        ctx.blockConcurrencyWhile(async () => { throw new Error("failed"); });
      }
      if (data === "block") ctx.blockConcurrencyWhile(() => fetch("http://payments.tear.test/"));
      if (data === "throw undefined") throw undefined;
      if (data === "join") room.add(ws);
      if (data === "hi") for (const member of room) member.send("B:" + data);
      if (data.startsWith?.("closed")) ws.close(4100, "mine");
      if (data.startsWith?.("closes")) ws.closes = true;
      if (data.includes?.("then ")) setTimeout(() => {
        try { ws.close(4200, "late"); ws.send("late"); log.push("ignored:" + ws.readyState); } catch (e) { log.push(e.name + ":" + ws.readyState); }
      }, 1000);
      if (data === "fail" || data.endsWith?.("throw") || data.endsWith?.("throws")) throw new Error("planned");
    });
    ws.addEventListener("error", (e) => log.push("error:" + e.error?.message + ":" + ws.readyState));
    ws.addEventListener("close", (e) => {
      log.push("close:" + e.code + ":" + e.reason + ":" + ws.readyState);
      if (e.reason === "answer") (ws.send("late"), ws.close(4100, "mine"), log.push("answered:" + ws.readyState));
      if (e.reason === "lost") setTimeout(() => { log.push("lost:" + ws.readyState); try { ws.send("late"); } catch {} }, 1000);
      if (e.reason === "answer later") setTimeout(() => ws.close(4100, "later"), 1000);
      if (e.reason === "abort") (ctx.storage.put("x", 1), ws.close(4100, "mine"), ctx.abort("planned"));
      if (e.reason === "throw undefined") throw undefined;
      if (ws.closes) (ws.close(), log.push("closed:" + ws.readyState));
      if (e.reason === "throw" || e.code === 1006) throw new Error("planned");
    });
    for (const type of ["message", "close"]) ws.addEventListener(type, (e) => void ((e.data ?? e.reason) === "throw" && log.push("next:" + type)));
  }
  // ?half=<JSON>: accept()'s allowHalfOpen.
  const half = ({ url }) => {
    const value = new URL(url).searchParams.get("half");
    return value === null ? undefined : { allowHalfOpen: value === "undefined" ? undefined : JSON.parse(value) };
  };
  // /named?name=&when=: every end has its own property \`name\`, and the app uses only the prototype's methods.
  const names = new WeakMap();
  function put(ws, name) {
    names.set(ws, name);
    if (!Reflect.set(ws, name, "own") || ws[name] !== "own") Object.defineProperty(ws, name, { value: "own" });
  }
  const echo = (ws, data) => Object.getPrototypeOf(ws).send.call(ws, ws[names.get(ws)] + ":" + data);
  function named({ url }, ctx) {
    const { name, when } = Object.fromEntries(new URL(url).searchParams);
    const [client, server] = Object.values(new WebSocketPair());
    const methods = Object.getPrototypeOf(server);
    const set = () => [client, server].forEach((ws) => put(ws, name));
    if (when === "before") set();
    if (url.includes("/hibernatable")) ctx.acceptWebSocket(server);
    else methods.accept.call(server);
    if (when === "after") set();
    Reflect.set(methods, "onmessage", ({ data }) => echo(server, data), server);
    methods.serializeAttachment.call(server, "kept");
    return new Response(null, { status: 101, webSocket: client });
  }
  function serve(options, ctx) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept(options);
    listen(server, ctx);
    return new Response(null, { status: 101, webSocket: client });
  }
  export class Room {
    constructor(ctx, env) { Object.assign(this, { ctx, env }); }
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/object/log") return Response.json(log);
      if (path === "/object/calls") return this.env.ROOM.getByName("b").fetch("http://do/hibernatable", { headers: { Upgrade: "websocket" } }).then(() => this.ctx.abort("planned"));
      if (path === "/object/hold") {
        request.signal.addEventListener("abort", () => log.push("listed:" + this.ctx.getWebSockets().length));
        return new Promise(() => {});
      }
      if (path === "/object/say") {
        for (const member of room) member.send("http");
        return new Response("said");
      }
      if (path.startsWith("/named")) return named(request, this.ctx);
      if (path === "/object" || path === "/relay") return serve(half(request), this.ctx);
      const [client, server] = Object.values(new WebSocketPair());
      if (path === "/hibernatable") (this.ctx.acceptWebSocket(server), server.serializeAttachment(["kept"]));
      else {
        server.accept();
        server.addEventListener("close", (e) => log.push("close:" + e.code + ":" + e.reason + ":" + server.readyState));
        server.send(new Uint8Array([1]));
        server.close(4001, path.slice("/upstream/".length) || "object");
      }
      return new Response(null, { status: 101, webSocket: client });
    }
    async webSocketMessage(ws, data) {
      if (names.has(ws)) return echo(ws, data);
      if (data === "close") ws.close(4100, "mine");
      if (data === "fail later") throw await new Promise((done) => setTimeout(done, 500, new Error("planned")));
      ws.send(data.constructor.name);
    }
    async webSocketClose(ws, code, reason) {
      if (names.has(ws)) {
        const methods = Object.getPrototypeOf(ws);
        return methods.close.call(ws, code, methods.deserializeAttachment.call(ws));
      }
      const listed = () => this.ctx.getWebSockets().includes(ws);
      log.push(reason + ":" + code + ":" + ws.readyState + ":" + listed());
      // Each call gives a new copy.
      if (code === 1006) (ws.deserializeAttachment().push("changed"), log.push(...ws.deserializeAttachment()));
      if (code === 1006 && ["", "planned"].includes(reason) && ws.readyState === 2) return void setTimeout(() => { ws.close(4100, "later"); try { ws.send("late"); log.push("ignored:" + ws.readyState); } catch (e) { log.push(e.name + ":" + ws.readyState); } }, 1000);
      if (code === 1006) try { ws.send("late"); } catch (e) { log.push(e.name); }
      if (reason === "throw") throw new Error("planned");
      if (reason === "answer") (ws.send("late"), ws.close(4100, "mine"), log.push("answered:" + ws.readyState));
      if (reason === "abort") this.ctx.abort("planned");
      if (!reason.startsWith("later")) return;
      ws.serializeAttachment(reason);
      if (reason === "later, in it") await new Promise((done) => setTimeout(done, 1000));
      else await void setTimeout(() => (ws.close(4100, "later"), log.push(ws.deserializeAttachment())), 1000);
      if (reason === "later, in it") (log.push("still listed:" + listed()), ws.close(4100, "later"), log.push(ws.deserializeAttachment()));
    }
  }
  export default {
    async fetch(request, env) {
      const path = new URL(request.url).pathname;
      if (path === "/worker/log") return Response.json(log);
      if (path === "/worker") return serve(half(request));
      if (path === "/worker/names") {
        const all = [];
        for (let o = new WebSocketPair()[1]; o !== Object.prototype; o = Object.getPrototypeOf(o)) all.push(...Object.getOwnPropertyNames(o));
        return Response.json([...new Set(all)]);
      }
      if (path === "/named/worker") return named(request);
      const room = env.ROOM.getByName("a");
      if (path.startsWith("/named")) {
        const res = await room.fetch(request);
        put(res.webSocket, new URL(request.url).searchParams.get("name"));
        return res;
      }
      if (!path.startsWith("/upstream") && path !== "/relay") return room.fetch(request);
      const { webSocket } = await room.fetch(new Request(request.url, { headers: { Upgrade: "websocket" } }));
      if (path === "/relay") {
        const [client, server] = Object.values(new WebSocketPair());
        for (const [name, from, to] of [["client", server, webSocket], ["object", webSocket, server]]) {
          from.accept();
          from.addEventListener("message", (e) => {
            const err = e.data.endsWith("undefined") ? undefined : new Error("planned");
            if (name === "object" && e.data.startsWith("throw")) throw err;
            if (name === "object" && e.data.startsWith("reject")) return Promise.reject(err);
            to.send(e.data);
          });
          from.addEventListener("close", (e) => {
            log.push(name + ":" + e.code + ":" + e.reason + ":" + from.readyState);
            to.close(e.code, e.reason);
            setTimeout(() => log.push("timer"), 1000);
          });
        }
        return new Response(null, { status: 101, webSocket: client });
      }
      listen(webSocket);
      webSocket.accept(half(request));
      return new Response("held");
    },
  };`,
);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let rig: Rig;
afterEach(async () => {
  await rig?.close();
});

let runtime: ReturnType<typeof effect | typeof builtins>;
beforeEach(() => void (runtime = effect({ patchBuiltins: true })));

async function boot(...compatibility_flags: string[]): Promise<void> {
  const wrangler = join(dir, "wrangler.json");
  writeFileSync(wrangler, JSON.stringify({ main: "worker.js", compatibility_date: "2026-04-07", compatibility_flags, durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] } }));
  rig = new Rig(cloudflare({ wrangler, runtime }));
  await rig.open();
}

async function settled(): Promise<void> {
  const replies = await rig.run();
  expect(replies.filter((r) => !r.ok)).toEqual([]);
  expect(replies.flatMap((r) => r.decisions.platform?.decisions ?? [])).toEqual([]);
}

async function get(path: string): Promise<string> {
  const c = rig.send(path, "GET");
  await settled();
  return rig.response(c)!.text;
}
const log = async (owner: string) => JSON.parse(await get(`/${owner}/log`)) as string[];

async function open(path: string): Promise<string> {
  const ws = rig.wsOpen(path);
  await settled();
  return ws;
}

function sendBinary(conn: string, bytes: string): void {
  const r = rig as unknown as { seq: bigint };
  rig.queue.push({ conn, from: "client", to: "worker", kind: "ws-message", body: { bytes }, seq: ++r.seq } as WireMessage);
}

/** What reached the client, with a binary frame's bytes. */
const received = (ws: string) => rig.client.flatMap((m) => (m.conn === ws && m.kind === "ws-message" ? ["text" in m.body ? m.body.text : m.body.bytes] : []));

const owners = ["worker", "object"];

test.each(owners)("a binary message is a Blob until binaryType says otherwise, and goes back in order (%s)", async (owner) => {
  await boot();
  const ws = await open(`/${owner}`);
  sendBinary(ws, "AQI=");
  rig.wsSend(ws, "nonsense");
  sendBinary(ws, "Aw==");
  rig.wsSend(ws, "arraybuffer");
  sendBinary(ws, "BA==");
  await settled();
  expect(received(ws)).toEqual(["AQI=", "sent", "nonsense", "Aw==", "sent", "arraybuffer", "BA==", "sent"]);
  expect(await log(owner)).toEqual(["Blob", "Blob", "ArrayBuffer"]);
});

test.each(owners)("before the binary type's date it's an ArrayBuffer (%s)", async (owner) => {
  await boot(BLOB[1]);
  const ws = await open(`/${owner}`);
  sendBinary(ws, "AQI=");
  await settled();
  expect(await log(owner)).toEqual(["ArrayBuffer"]);
});

test("webSocketMessage always gets an ArrayBuffer", async () => {
  await boot();
  const ws = await open("/hibernatable");
  sendBinary(ws, "AQI=");
  await settled();
  expect(received(ws)).toEqual(["ArrayBuffer"]);
});

test.each(owners)("with a manual reply, a client waits for the app's own close, in its listener or later (%s)", async (owner) => {
  await boot(REPLY[1]);
  const [never, now, later, lost] = [await open(`/${owner}`), await open(`/${owner}`), await open(`/${owner}`), await open(`/${owner}`)];
  rig.wsClose(never, 4002, "never");
  rig.wsClose(now, 4002, "answer");
  rig.wsClose(later, 4002, "answer later");
  rig.wsClose(lost, 4002, "lost");
  // A connection lost after its close gives no second event, and the app can't send on it.
  rig.wsReset(lost);
  rig.sendFrom({ conn: never, from: "client", to: "worker", kind: "ws-ping" });
  await settled();
  expect([never, now, later].map((ws) => rig.frames(ws).slice(1))).toEqual([[], ["late", "close:4100:mine"], []]);
  await rig.timers(owner === "worker" ? "worker" : "do:Room/a", T0 + 1000n * MS);
  await settled();
  expect([never, later, lost].map((ws) => rig.frames(ws).slice(1))).toEqual([[], ["close:4100:later"], []]);
  expect(await log(owner)).toEqual(["close:4002:never:2", "close:4002:answer:2", "answered:3", "close:4002:answer later:2", "close:4002:lost:2", "lost:2"]);
});

test.each(REPLY)("only the app answers a hibernatable socket's close, in webSocketClose or later (%s)", async (flag) => {
  await boot(flag);
  const reasons = ["never", "throw", "answer", "later, in it", "later, after it", "later, but lost", "later, but 1006"];
  const conns: string[] = [];
  for (const _ of reasons) conns.push(await open("/hibernatable"));
  const open1 = await open("/hibernatable");
  rig.wsSend(conns[0]!, "fail later");
  reasons.forEach((reason, i) => rig.wsClose(conns[i]!, 4002, reason));
  await settled();
  // A connection lost while its client waits runs no handler, and a later close on it goes nowhere.
  rig.wsReset(conns[5]!);
  rig.wsClose(conns[6]!, 1006);
  rig.sendFrom({ conn: conns[0]!, from: "client", to: "worker", kind: "ws-ping" });
  await settled();
  const got = () => conns.map((ws) => rig.frames(ws).slice(1));
  expect(got()).toEqual([[], [], ["late", "close:4100:mine"], [], [], [], []]);
  await rig.timers("do:Room/a", T0 + 1000n * MS);
  await settled();
  expect(got()).toEqual([[], [], ["late", "close:4100:mine"], ["close:4100:later"], ["close:4100:later"], [], []]);
  expect(rig.platform.inspect("do:Room/a")!.sockets).toHaveLength(3);
  // Of those, only the open one is still stored.
  expect(rig.platform.storageFile("do:Room/a").sql`select conn from _tear_ws`).toHaveLength(1);
  const entries = await log("object");
  expect(entries.slice(0, 8)).toEqual(["never:4002:2:true", "throw:4002:2:true", "answer:4002:2:true", "answered:3", "later, in it:4002:2:true", "later, after it:4002:2:true", "later, but lost:4002:2:true", "later, but 1006:4002:2:true"]);
  expect(entries.slice(8).sort()).toEqual(["later, after it", "later, but 1006", "later, but lost", "later, in it", "still listed:false"]);
  // An eviction ends the connections still waiting, and keeps the open socket.
  await rig.evict("do:Room/a");
  await settled();
  expect(got().slice(0, 2)).toEqual([["close:1006:Connection ended"], ["close:1006:Connection ended"]]);
  sendBinary(open1, "AQI=");
  await settled();
  expect(received(open1)).toEqual(["ArrayBuffer"]);
  expect(await log("object")).toHaveLength(entries.length);
});

test.each(["hibernatable", "object", "worker"].flatMap((accept) => [[accept, "before"], [accept, "after"]]))("an app's own property is only its own, whatever its name (%s, set %s accepting)", async (accept, when) => {
  await boot();
  // Every name a socket has, so one of tear's own that gets there is tried too.
  const names = [...(JSON.parse(await get("/worker/names")) as string[]), "role"];
  const conns = names.map((name) => rig.wsOpen(`/named/${accept}?when=${when}&name=${name}`));
  while (rig.queue.length > 0) await rig.next();
  for (const ws of conns) (rig.wsSend(ws, "hi"), rig.wsClose(ws, 4002, "bye"));
  while (rig.queue.length > 0) await rig.next();
  const closed = `close:4002:${accept === "hibernatable" ? "kept" : "bye"}`;
  expect(names.map((name, i) => [name, ...rig.frames(conns[i]!)])).toEqual(names.map((name) => [name, "ws-accept", "own:hi", closed]));
});

test("a hibernatable socket's 1006 is a lost connection, not a close to answer", async () => {
  await boot();
  const ws = await open("/hibernatable");
  rig.wsClose(ws, 1006, "gone");
  await settled();
  // The app may still think it can send, and can close it, unless it had closed it.
  expect(await log("object")).toEqual(["gone:1006:2:true", "kept"]);
  const [later, closed] = [await open("/hibernatable"), await open("/hibernatable")];
  rig.wsSend(closed, "close");
  rig.wsReset(closed);
  rig.wsClose(later, 1006, "later, in it");
  await settled();
  await rig.timers("do:Room/a", T0 + 1000n * MS);
  await settled();
  expect((await log("object")).slice(2)).toEqual([":1006:3:true", "kept", "TypeError", "later, in it:1006:2:true", "kept", "still listed:false", "later, in it"]);
  expect([later, closed].map((conn) => rig.frames(conn).filter((f) => f.includes("late")))).toEqual([[], []]);
  expect(rig.replies.flatMap((r) => r.events).filter((e) => e.name.startsWith("webSocketClose"))).toEqual([]);
  expect(rig.platform.inspect("do:Room/a")!.sockets).toEqual([]);
  await rig.evict("do:Room/a");
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept"]);
});

test.each(["is reset", "belongs to an object that aborts"])("close() after a lost hibernatable socket's webSocketClose does nothing (the other side %s)", async (how) => {
  await boot();
  if (how === "is reset") rig.wsReset(await open("/hibernatable"));
  else rig.send("/object/calls", "GET");
  await settled();
  await rig.timers(how === "is reset" ? "do:Room/a" : "do:Room/b", T0 + 1000n * MS);
  await settled();
  expect(await log("object")).toEqual([`${how === "is reset" ? "" : "planned"}:1006:2:true`, "kept", "ignored:2"]);
});

test("a lost hibernatable socket isn't listed once webSocketClose aborts the object", async () => {
  await boot();
  const ws = await open("/hibernatable");
  rig.send("/object/hold", "GET");
  while (rig.queue.length > 0) await rig.next();
  rig.wsClose(ws, 1006, "abort");
  while (rig.queue.length > 0) await rig.next();
  expect(await log("object")).toEqual(["abort:1006:2:true", "kept", "listed:0"]);
});

test("an eviction lets the object's answer to a close arrive, and ends the sockets still waiting for one", async () => {
  await boot();
  const [idle, unanswered, answered] = [await open("/hibernatable"), await open("/hibernatable"), await open("/hibernatable")];
  const names = rig.platform.inspect("do:Room/a")!.sockets;
  rig.wsClose(unanswered, 4002, "never");
  rig.wsClose(answered, 4002, "answer");
  await settled();
  for (const _ of ["evicted", "evicted again"]) expect(await rig.evict("do:Room/a")).toMatchObject({ result: { kept: [names[0], names[2]] } });
  await settled();
  expect([idle, unanswered, answered].map((ws) => rig.frames(ws).slice(1))).toEqual([[], ["close:1006:Connection ended"], ["late", "close:4100:mine"]]);
});

test.each(["answers late", "is evicted"])("an object that %s leaves alone the connection a restarted client opens by its old socket's name", async (how) => {
  await boot();
  const ws = await open("/hibernatable");
  rig.wsClose(ws, 4002, "later, after it");
  await settled();
  const reopen = () => rig.sendFrom({ conn: ws, from: "client", to: "worker", kind: "ws-open", url: "http://worker.tear.test/hibernatable", protocols: [] });
  reopen();
  if (how === "is evicted") await rig.evict("do:Room/a");
  await settled();
  await rig.timers("do:Room/a", T0 + 1000n * MS);
  sendBinary(ws, "AQI=");
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept", "ws-accept", "ArrayBuffer"]);
  expect(rig.platform.inspect("do:Room/a")!.sockets).toHaveLength(1);
});

test("with a manual reply, what a Worker's socket left runs until the app answers, or the connection is lost", async () => {
  await boot(REPLY[1]);
  for (const [reason, left] of [["never", ["timer"]], ["answer later", []], ["reset", []]] as const) {
    const ws = await open("/worker");
    rig.wsSend(ws, "timer");
    rig.wsClose(ws, 4002, reason);
    if (reason === "reset") rig.wsReset(ws);
    await settled();
    await rig.timers("worker", T0 + 1000n * MS);
    await rig.timers("worker", T0 + 2000n * MS);
    expect((await log("worker")).slice(1)).toEqual([...left]);
    await rig.close();
    await boot(REPLY[1]);
  }
});

describe.each(owners)("a listener that throws (%s)", (owner) => {
  test.each([
    ["before", [REPORT[1]], []],
    ["from", [REPORT[0]], ["next:message"]],
  ] as const)("in a message ends the connection, %s the date the listeners after it run", async (_, flags, next) => {
    await boot(...flags);
    const ws = await open(`/${owner}`);
    rig.wsSend(ws, "throw");
    rig.wsSend(ws, "crossing");
    await settled();
    expect(rig.frames(ws)).toEqual(["ws-accept", "throw", "reset"]);
    expect(await log(owner)).toEqual([...next, "error:planned:3"]);
  });

  test.each([
    ["before its date it gets an error event and ends the connection", [REPORT[1], REPLY[1]], ["reset"], ["close:4002:throw:2", "error:planned:3"]],
    ["before its date it gets an error event after the platform's answer", [REPORT[1]], ["close:4002:throw"], ["close:4002:throw:3", "error:planned:3"]],
    ["from its date the connection waits for the app", [REPORT[0], REPLY[1]], [], ["close:4002:throw:2", "next:close"]],
  ] as const)("in a close: %s", async (_, flags, frames, logged) => {
    await boot(...flags);
    const ws = await open(`/${owner}`);
    rig.wsClose(ws, 4002, "throw");
    await settled();
    expect(rig.frames(ws)).toEqual(["ws-accept", ...frames]);
    expect(await log(owner)).toEqual([...logged]);
  });

  test.each(["wsReset", "wsClose"] as const)("in a close ends nothing more when the connection was lost (%s)", async (how) => {
    await boot(REPORT[1], REPLY[1]);
    const ws = await open(`/${owner}`);
    if (how === "wsReset") rig.wsReset(ws);
    else rig.wsClose(ws, 1006);
    await settled();
    expect(rig.frames(ws)).toEqual(["ws-accept"]);
    expect((await log(owner)).map((l) => l.split(":")[0])).toEqual(["close"]);
  });

  test("afterwards send() does nothing, or throws if the app had closed the socket", async () => {
    await boot();
    for (const [message, end, later] of [["then throws", "reset", "ignored:3"], ["closed, then throws", "close:4100:mine", "TypeError:3"]] as const) {
      const ws = await open(`/${owner}`);
      const other = await open(`/${owner}`);
      rig.wsSend(ws, message);
      await settled();
      await rig.timers(owner === "worker" ? "worker" : "do:Room/a", rig.T + 1000n * MS);
      await settled();
      expect(rig.frames(ws)).toEqual(["ws-accept", message, end]);
      expect((await log(owner)).at(-1)).toBe(later);
      rig.wsClose(other, 4002, "bye");
      await settled();
    }
  });

  test("undefined still throws", async () => {
    await boot(REPORT[1], REPLY[1]);
    const [message, close] = [await open(`/${owner}`), await open(`/${owner}`)];
    rig.wsSend(message, "throw undefined");
    rig.wsClose(close, 4002, "throw undefined");
    await settled();
    expect([message, close].map((ws) => rig.frames(ws).at(-1))).toEqual(["reset", "reset"]);
    expect(rig.replies.flatMap((r) => r.events).filter((e) => e.name.endsWith(".failed")).map((e) => [e.name, e.data])).toEqual([
      ["webSocketMessage.failed", "undefined"],
      ["webSocketClose.failed", "undefined"],
    ]);
  });
});

describe.each(owners.flatMap((owner) => REPORT.map((flag) => [owner, flag] as const)))("a lost connection (%s, %s)", (owner, flag) => {
  // Where the listener's throw stops the event, `readyState` stays as it was.
  const stays = flag === REPORT[1];
  test.each([
    ["wsReset", "then lost", [], ["close:1006::1", `ignored:${stays ? 1 : 2}`]],
    ["wsClose", "then lost", [], ["close:1006::1", `ignored:${stays ? 1 : 2}`]],
    ["wsReset", "closed, then lost", ["close:4100:mine"], ["close:1006::2", `TypeError:${stays ? 2 : 3}`]],
    ["wsReset", "closes in the event, then lost", [], ["close:1006::1", "closed:2", "TypeError:3"]],
    ["wsClose", "closes in the event, then lost", [], ["close:1006::1", "closed:2", "TypeError:3"]],
  ] as const)("keeps its readyState in the close event, and sends nothing after it (%s, %s)", async (how, message, frames, logged) => {
    await boot(flag);
    await open(`/${owner}`); // While it's open, the Worker's timers run.
    const ws = await open(`/${owner}`);
    rig.wsSend(ws, message);
    if (how === "wsReset") rig.wsReset(ws);
    else rig.wsClose(ws, 1006);
    await settled();
    await rig.timers(owner === "worker" ? "worker" : "do:Room/a", T0 + 1000n * MS);
    await settled();
    const sent = rig.replies.flatMap((r) => r.out).filter((m) => m.from === (owner === "worker" ? "worker" : "do:Room/a") && m.kind === "ws-close");
    expect(sent.map((m) => m.kind === "ws-close" && `close:${m.code}:${m.reason}`)).toEqual([...frames]);
    expect(await log(owner)).toEqual([...logged]);
  });
});

test("one client's message that makes the listener throw leaves a room's other clients connected", async () => {
  await boot();
  const [a, b] = [await open("/object"), await open("/object")];
  rig.wsSend(a, "join");
  rig.wsSend(b, "join");
  rig.wsSend(a, "throw");
  await settled();
  rig.wsSend(b, "hi");
  await settled();
  expect(await get("/object/say")).toBe("said");
  expect(rig.frames(a)).toEqual(["ws-accept", "join", "throw", "reset"]);
  expect(rig.frames(b)).toEqual(["ws-accept", "join", "hi", "B:hi", "http"]);
});

test("an object's listener that throws sends nothing on a connection lost while the message waited", async () => {
  await boot(REPORT[0]);
  const ws = await open("/object");
  rig.wsSend(ws, "block");
  rig.wsSend(ws, "throw");
  rig.wsReset(ws);
  await settled();
  rig.pay(rig.payments[0]!);
  await settled();
  const sent = rig.replies.flatMap((r) => r.out).filter((m) => m.from === "do:Room/a" && m.to === "worker");
  expect(sent.map((m) => m.kind)).toEqual(["ws-accept", "ws-message", "ws-message"]);
  expect(await log("object")).toEqual(["next:message", "error:planned:3"]);
});

test.each([
  ["abort", "close:1006:Connection ended"],
  ["fail", "reset"],
])("an object reset by the listener that throws (%s) ends its connection once", async (how, end) => {
  await boot();
  const ws = await open("/object");
  rig.wsSend(ws, how);
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept", how, end]);
  expect(rig.payments).toEqual([]);
});

test.each([
  ["true", true, true],
  ["false", false, false],
  ["null", false, false],
  ["1", true, true],
  ["undefined", false, true],
] as const)("accept({ allowHalfOpen: %s }) says who answers a close, or leaves it to the date", async (value, waitsNew, waitsOld) => {
  for (const [flags, waits] of [[[], waitsNew], [[REPLY[1]], waitsOld]] as const) {
    await boot(...flags);
    for (const owner of owners) {
      const ws = await open(`/${owner}?half=${value}`);
      rig.wsClose(ws, 4002, "never");
      await settled();
      expect(rig.frames(ws)).toEqual(["ws-accept", ...(waits ? [] : ["close:4002:never"])]);
    }
    // And a stub's socket, which the object closes.
    await get(`/upstream?half=${value}`);
    expect((await log("worker")).at(-1)).toBe(`close:4001:object:${waits ? 2 : 3}`);
    await rig.close();
  }
  await boot();
});

test.each([
  ["the platform answers", [], "never", ["close:4002:never"], ["client:4002:never:3", "object:4002:never:3"]],
  ["the object answers", [REPLY[1]], "answer", ["late", "close:4100:mine"], ["client:4002:answer:2", "object:4100:mine:3"]],
] as const)("a Worker passes closes on between two sockets it holds: %s", async (_, flags, reason, frames, worker) => {
  await boot(...flags);
  const ws = await open("/relay");
  rig.wsClose(ws, 4002, reason);
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept", ...frames]);
  // Both are closed, so what their listeners left is dropped.
  await rig.timers("worker", T0 + 1000n * MS);
  expect(await log("worker")).toEqual([...worker]);
});

test.each([
  ["throw", "planned"],
  ["reject", "planned"],
  ["throw undefined", "undefined"],
  ["reject undefined", "undefined"],
])("a listener of a stub's socket that fails (%s) fails the turn", async (how, message) => {
  for (const chosen of [builtins(), effect({ patchBuiltins: true })]) {
    runtime = chosen;
    await boot();
    const ws = await open("/relay");
    rig.wsSend(ws, how);
    expect((await rig.run()).at(-1)).toMatchObject({ ok: false, error: { message } });
    await rig.close();
  }
  await boot();
});

test.each(owners.flatMap((owner) => [[owner, "answer later"], [owner, "lost"]] as const))("with a manual reply, what the app sends late doesn't reach the connection a restarted client opens by the same name (%s, %s)", async (owner, reason) => {
  await boot(REPLY[1]);
  const ws = await open(`/${owner}`);
  rig.wsClose(ws, 4002, reason);
  rig.sendFrom({ conn: ws, from: "client", to: "worker", kind: "ws-open", url: `http://worker.tear.test/${owner}`, protocols: [] });
  await settled();
  await rig.timers(owner === "worker" ? "worker" : "do:Room/a", T0 + 1000n * MS);
  rig.wsSend(ws, "hi");
  await settled();
  expect(rig.frames(ws)).toEqual(["ws-accept", "ws-accept", "hi"]);
});

test("with a manual reply, an answer that an abort drops with its write still ends the connection", async () => {
  await boot(REPLY[1]);
  const ws = await open("/object");
  rig.wsClose(ws, 4002, "abort");
  await rig.run();
  expect(rig.frames(ws)).toEqual(["ws-accept", "close:1006:planned"]);
});

test("with a manual reply, a lost connection isn't a close to answer", async () => {
  await boot(REPLY[1]);
  await open("/relay");
  await rig.evict("worker");
  await settled();
  expect(await log("object")).toEqual(["close:1006:evicted:1"]);
});

test("a trial's socket defaults end with it, and contradictory flags leave another trial's globals alone", async () => {
  await boot(BLOB[1], REPLY[1]);
  const first = rig;
  runtime = effect();
  await expect(boot(...REPLY)).rejects.toThrow("Compatibility flags are mutually contradictory");
  expect(globalThis).toHaveProperty("WebSocketPair");
  await first.close();
  const { binaryType, halfOpen } = new SocketEnd("pair");
  expect([binaryType, halfOpen]).toEqual(["blob", false]);
});

test("a relay that passes on a message after its client left, and throws, fails nothing", async () => {
  await boot();
  const ws = await open("/relay");
  rig.wsSend(ws, "hi");
  rig.wsClose(ws, 4002, "bye");
  await settled();
  expect(await log("worker")).toEqual(["client:4002:bye:3", "object:4002:bye:3"]);
  expect(rig.replies.flatMap((r) => r.events).map((e) => e.name)).toContain("webSocketMessage.failed");
});

test.each([
  ["the platform answers", [], "/upstream", ["close:4001:object:3"], ["close:4001:object:3"]],
  ["nobody answers", [REPLY[1]], "/upstream", ["close:4001:object:2"], []],
  ["the Worker answers", [REPLY[1]], "/upstream/answer", ["close:4001:answer:2", "answered:3"], ["close:4100:mine:3"]],
] as const)("an object closes a socket the Worker holds: %s", async (_, flags, path, worker, object) => {
  await boot(...flags);
  expect(await get(path)).toBe("held");
  expect(await log("worker")).toEqual(["Blob", ...worker]);
  expect(await log("object")).toEqual([...object]);
});
