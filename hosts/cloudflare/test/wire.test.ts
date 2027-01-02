/** The wire's crossing messages and `AbortSignal` handling (review B2). */
import { describe, expect, test } from "bun:test";
import { SystemFailure, type Message, type WireMessage } from "@tear/host/system";
import { Wire, bodyOf, bytesOf } from "../src/index.ts";
import { SocketEnd } from "../src/websocket.ts";

test("an outbound WebSocket's close is sent and heard once, and a lost connection isn't answered", () => {
  const closed = { kind: "ws-close", code: 4001, reason: "bye" } as const;
  for (const [app, peer, seen, kinds, state, throws] of [
    [false, [{ kind: "ws-close", code: 1006, reason: "gone" }], ["1006 false 1"], [], 2],
    [false, [{ kind: "reset", reason: "gone" }], ["1006 false 1"], [], 2],
    [false, [{ kind: "reset", reason: "gone" }], ["1006 false 1"], [], 1, true],
    [false, [closed, { kind: "reset", reason: "gone" }], ["4001 true 2"], [], 2],
    [true, [], [], ["ws-close"], 2],
    [true, [{ kind: "reset", reason: "gone" }], ["1006 false 2"], ["ws-close"], 3],
  ] as const) {
    const sent: Message[] = [];
    const end = Object.assign(new SocketEnd("proxy"), { throwStops: throws === true });
    end.reportListenerError = () => {};
    const wire = new Wire({ node: "n", urls: {}, send: (m) => sent.push(m), accepted: () => end });
    void wire.request("peer", "http://peer/", { headers: { Upgrade: "websocket" } });
    const from = { conn: sent.pop()!.conn, from: "peer", to: "n", seq: 1n };
    wire.deliver({ ...from, kind: "ws-accept", protocol: null });
    end.accept({ allowHalfOpen: true });
    const codes: unknown[] = [];
    end.addEventListener("close", (e) => {
      const { code, wasClean } = e as Event & { code: number; wasClean: boolean };
      if (code === 1006) end.close(4100);
      codes.push(`${code} ${wasClean} ${end.readyState}`);
      if (throws) throw new Error("planned");
    });
    if (app) {
      end.close(4000, "bye");
      wire.closeSocket(from.conn, 4000, "bye");
      wire.deliver({ ...from, kind: "ws-ping" });
      expect(wire.release(from.conn)).toBeNull();
    }
    for (const m of peer) wire.deliver({ ...from, ...m });
    wire.close(true);
    expect(codes).toEqual([...seen]);
    if (!app) end.close(4100);
    expect(end.readyState).toBe(state);
    expect(sent.map((m) => m.kind)).toEqual([...kinds]);
  }
});

describe("B2: the wire's crossing messages and AbortSignal", () => {
  const URLS = { payments: "http://payments.tear.test" };
  const setup = () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "n", urls: URLS, send: (m) => sent.push(m) });
    return { sent, wire };
  };
  const response = (m: Message, seq = 1n): WireMessage => ({ conn: m.conn, from: "payments", to: "n", kind: "response", status: 200, headers: {}, body: { text: "ok" }, seq });

  /** A signal that counts its abort listeners. */
  const counted = () => {
    const c = new AbortController();
    let live = 0;
    const add = c.signal.addEventListener.bind(c.signal);
    const remove = c.signal.removeEventListener.bind(c.signal);
    c.signal.addEventListener = ((...args: Parameters<typeof add>) => {
      live += 1;
      add(...args);
    }) as typeof c.signal.addEventListener;
    c.signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      live -= 1;
      remove(...args);
    }) as typeof c.signal.removeEventListener;
    return { c, live: () => live };
  };

  test("a response crossing a local abort is dropped, not a protocol failure", async () => {
    const { sent, wire } = setup();
    const c = new AbortController();
    const res = wire.fetch("http://payments.tear.test/charge", { method: "POST", body: "x", signal: c.signal });
    const outcome = res.then(() => "resolved", (e: unknown) => `rejected: ${(e as Error).name}`);
    expect(sent.map((m) => m.kind)).toEqual(["request"]);
    c.abort();
    expect(sent.map((m) => m.kind)).toEqual(["request", "reset"]);
    expect(() => wire.deliver(response(sent[0]!))).not.toThrow();
    expect(await outcome).toBe("rejected: AbortError");
    // A connection the node never had is still a protocol error.
    expect(() => wire.deliver({ ...response(sent[0]!), conn: "n/99" })).toThrow(SystemFailure);
  });

  test("an already-aborted signal rejects before anything is sent", async () => {
    const { sent, wire } = setup();
    const c = new AbortController();
    c.abort();
    await expect(wire.fetch("http://payments.tear.test/charge", { signal: c.signal })).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  test("an abort while a streamed body is still being read sends nothing", async () => {
    const { sent, wire } = setup();
    const c = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode("late"));
        ctl.close();
      },
    });
    const res = wire.fetch("http://payments.tear.test/charge", { method: "POST", body, signal: c.signal, duplex: "half" } as RequestInit);
    c.abort();
    await expect(res).rejects.toThrow();
    await wire.settleLocal();
    expect(sent).toEqual([]);
  });

  test("the abort listener is detached once the response arrives", async () => {
    const { sent, wire } = setup();
    const { c, live } = counted();
    const res = wire.fetch("http://payments.tear.test/charge", { method: "POST", body: "x", signal: c.signal });
    expect(live()).toBe(1);
    wire.deliver(response(sent[0]!));
    expect((await res).status).toBe(200);
    expect(live()).toBe(0);
    c.abort();
    expect(sent.map((m) => m.kind)).toEqual(["request"]);
  });

  test("closing a wire clears its pending failures and silences it", () => {
    const { sent, wire } = setup();
    void wire.fetch("http://evil.test/").catch(() => {});
    expect(wire.failures).toHaveLength(1);
    wire.close(true);
    expect(wire.failures).toEqual([]);
    expect(() => wire.deliver({ conn: "n/1", from: "payments", to: "n", kind: "response", status: 200, headers: {}, body: { text: "" }, seq: 1n })).not.toThrow();
    expect(sent).toEqual([]);
  });

  test("an outbound WebSocket answers a peer ping with pong", async () => {
    const sent: Message[] = [];
    const wire = new Wire({
      node: "n",
      urls: URLS,
      send: (m) => sent.push(m),
      accepted: () => new SocketEnd("pair"),
    });
    const opening = wire.fetch("http://payments.tear.test/ws", { headers: { upgrade: "websocket" } });
    expect(sent).toEqual([
      { conn: "n/1", from: "n", to: "payments", kind: "ws-open", url: "http://payments.tear.test/ws", protocols: [] },
    ]);
    wire.deliver({ conn: "n/1", from: "payments", to: "n", kind: "ws-accept", protocol: null, seq: 1n });
    expect((await opening).status).toBe(101);
    wire.deliver({ conn: "n/1", from: "payments", to: "n", kind: "ws-ping", body: { text: "nonce" }, seq: 2n });
    expect(sent.at(-1)).toEqual({
      conn: "n/1",
      from: "n",
      to: "payments",
      kind: "ws-pong",
      body: { text: "nonce" },
    });
    wire.deliver({ conn: "n/1", from: "payments", to: "n", kind: "ws-pong", body: { text: "nonce" }, seq: 3n });
    expect(sent.filter((m) => m.kind === "ws-pong")).toHaveLength(1);
  });

  test("a leading UTF-8 BOM is kept byte for byte in message bodies", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    const body = bodyOf(bom);
    expect(body).toEqual({ text: "\uFEFFa" });
    expect([...bytesOf(body)]).toEqual([...bom]);
  });
});
