/** S3-08: web Headers to a message's header map and back, and reading one header. */
import { describe, expect, test } from "bun:test";
import { handshakeHeaders, headerMapOf, headerOf, webHeaders } from "../../src/system/index.ts";

const COOKIES = ["session=abc; Path=/", "theme=dark; Path=/"];

describe("headers", () => {
  test("headerMapOf keeps every Set-Cookie and webHeaders appends them back", () => {
    const h = new Headers([["set-cookie", COOKIES[0]!], ["x-many", "a"], ["set-cookie", COOKIES[1]!], ["x-many", "b"]]);
    const m = headerMapOf(h);
    expect(m).toEqual({ "set-cookie": COOKIES, "x-many": "a, b" });
    expect(headerMapOf(new Headers([["set-cookie", "only=1"]]))).toEqual({ "set-cookie": "only=1" });
    const back = webHeaders(m);
    expect(back.getSetCookie()).toEqual(COOKIES);
    expect(back.get("x-many")).toBe("a, b");
  });

  test("headerOf matches the name in any case and joins cookies with '; '", () => {
    const m = { "Content-Type": "text/plain", cookie: ["a=1", "b=2"], "x-many": ["a", "b"], Cookie: "c=3" };
    expect(headerOf(m, "content-type")).toBe("text/plain");
    expect(headerOf(m, "CONTENT-TYPE")).toBe("text/plain");
    expect(headerOf(m, "X-Many")).toBe("a, b");
    expect(headerOf(m, "cookie")).toBe("a=1; b=2; c=3");
    expect(headerOf(m, "missing")).toBeUndefined();
  });

  test("handshakeHeaders leaves out only the headers the handshake itself writes", () => {
    const written = { upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "k", "sec-websocket-version": "13", "sec-websocket-extensions": "e", "sec-websocket-protocol": "p", "sec-websocket-accept": "a" };
    expect(handshakeHeaders(new Headers(written))).toEqual({});
    expect(handshakeHeaders(new Headers({ ...written, authorization: "t", "sec-websocket-foo": "bar" }))).toEqual({ headers: { authorization: "t", "sec-websocket-foo": "bar" } });
  });
});
