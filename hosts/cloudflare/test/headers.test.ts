/** S3-08: repeated headers (`Set-Cookie`) cross the wire losslessly, both ways. */
import { describe, expect, test } from "bun:test";
import type { Message, WireMessage } from "@tear/host/system";
import { Wire } from "../src/index.ts";

const COOKIES = ["session=abc; Path=/; HttpOnly", "theme=dark; Path=/"];

describe("S3-08: repeated headers on the wire", () => {
  const setup = () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "n", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    return { sent, wire };
  };

  test("a response the node sends keeps every Set-Cookie, in order", async () => {
    const { sent, wire } = setup();
    wire.accept("client/1", "client");
    const headers = new Headers({ "content-type": "text/plain" });
    for (const c of COOKIES) headers.append("set-cookie", c);
    wire.respond("client/1", new Response("ok", { headers }));
    await new Promise((r) => setImmediate(r));
    expect(sent).toEqual([{ conn: "client/1", from: "n", to: "client", kind: "response", status: 200, headers: { "content-type": "text/plain", "set-cookie": COOKIES }, body: { text: "ok" } }]);
  });

  test("a response delivered to fetch has every Set-Cookie", async () => {
    const { sent, wire } = setup();
    const res = wire.fetch("http://payments.tear.test/charge");
    await new Promise((r) => setImmediate(r));
    const m: WireMessage = { conn: sent[0]!.conn, from: "payments", to: "n", kind: "response", status: 200, headers: { "set-cookie": COOKIES, "x-many": ["a", "b"] }, body: { text: "ok" }, seq: 1n };
    wire.deliver(m);
    const got = await res;
    expect(got.headers.getSetCookie()).toEqual(COOKIES);
    expect(got.headers.get("x-many")).toBe("a, b");
  });

  test("a request the node sends keeps a repeated header", async () => {
    const { sent, wire } = setup();
    void wire.fetch("http://payments.tear.test/charge", { headers: [["x-many", "a"], ["x-many", "b"]] }).catch(() => {});
    await new Promise((r) => setImmediate(r));
    expect(sent[0]).toMatchObject({ kind: "request", headers: { "x-many": "a, b" } });
  });
});
