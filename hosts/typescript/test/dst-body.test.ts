import { describe, expect, test } from "bun:test";
import { decodeOpenCallBody } from "../src/dst/body.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const JSON_TYPE = "application/json";

describe("decodeOpenCallBody", () => {
  test("an empty body is null and non-UTF-8 bytes are base64", () => {
    expect(decodeOpenCallBody(JSON_TYPE, new Uint8Array())).toBeNull();
    expect(decodeOpenCallBody(JSON_TYPE, new Uint8Array([0xff, 0x00, 0x01]))).toEqual({ bytes: "/wAB" });
  });

  test("JSON the protocol allows is the parsed value", () => {
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{"a":1}'))).toEqual({ a: 1 });
    expect(decodeOpenCallBody("Application/JSON; charset=utf-8", bytes('{"a": 1}'))).toEqual({ a: 1 });
    // Newlines are gone: the value is parsed, so writing it compacts instead of splitting a frame.
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{\n  "a": 1\n}'))).toEqual({ a: 1 });
    expect(decodeOpenCallBody(JSON_TYPE, bytes("null"))).toBeNull();
  });

  test("protocol-forbidden JSON is its UTF-8 string", () => {
    // JSON.parse alone would give { a: 2 }, an object and -0; the protocol allows none of them.
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{"a":1,"a":2}'))).toBe('{"a":1,"a":2}');
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{"outer":{"k":1,"k":2}}'))).toBe('{"outer":{"k":1,"k":2}}');
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{"__proto__":1}'))).toBe('{"__proto__":1}');
    expect(decodeOpenCallBody(JSON_TYPE, bytes("-0.0"))).toBe("-0.0");
    expect(decodeOpenCallBody(JSON_TYPE, bytes("[-0]"))).toBe("[-0]");
    // JavaScript parses 1e999 as Infinity, which no protocol frame can carry.
    expect(decodeOpenCallBody(JSON_TYPE, bytes("1e999"))).toBe("1e999");
    // Lone surrogates fail wire encoding; valid surrogate pairs still parse.
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{"a":"\\uD800"}'))).toBe('{"a":"\\uD800"}');
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{"\\uD800":1}'))).toBe('{"\\uD800":1}');
    expect(decodeOpenCallBody(JSON_TYPE, bytes('"\\uDC00"'))).toBe('"\\uDC00"');
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{"a":"\\uDC00\\uD800"}'))).toBe('{"a":"\\uDC00\\uD800"}');
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{"a":"\\uD800\\u0041"}'))).toBe('{"a":"\\uD800\\u0041"}');
    expect(decodeOpenCallBody(JSON_TYPE, bytes('{"a":"\\uD83D\\uDE00"}'))).toEqual({ a: "😀" });
  });

  test("other content types and JSON that does not parse are the UTF-8 string", () => {
    expect(decodeOpenCallBody("text/plain", bytes('{"a":1}'))).toBe('{"a":1}');
    expect(decodeOpenCallBody("", bytes('{"a":1}'))).toBe('{"a":1}');
    expect(decodeOpenCallBody(JSON_TYPE, bytes("not json"))).toBe("not json");
    expect(decodeOpenCallBody(JSON_TYPE, bytes("pong ☃"))).toBe("pong ☃");
  });

  test("a leading UTF-8 BOM stays in text and makes JSON its UTF-8 string, as Rust does", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    expect(decodeOpenCallBody("text/plain", bom)).toBe("\uFEFFa");
    const json = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('{"a":1}')]);
    expect(decodeOpenCallBody(JSON_TYPE, json)).toBe('\uFEFF{"a":1}');
  });
});
