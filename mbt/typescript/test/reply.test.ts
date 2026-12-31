import { describe, expect, test } from "bun:test";
import { normalizeReplyPart, reply, response, responsePart, streamHead } from "../src/index.ts";

const text = (p: { kind: string; text?: string }) => p.text ?? "";

describe("reply: JSON serialization", () => {
  test("rejects values that produce no JSON text", () => {
    const message = "reply value cannot be serialized to JSON";
    expect(() => reply.json(200, undefined)).toThrow(message);
    expect(() => reply.sseJson(undefined)).toThrow(message);
    expect(() => reply.ndjson(undefined)).toThrow(message);
    expect(() => responsePart({ status: 200, json: { toJSON: () => undefined } })).toThrow(message);
  });

  test("keeps JSON null and the usual omission of undefined object fields", () => {
    expect(text(reply.json(200, null)).split("\r\n\r\n")[1]).toBe("null");
    expect(reply.ndjson({ missing: undefined })).toEqual(reply.ndjson({}));
  });
});

describe("reply: NDJSON and spawn-service helpers", () => {
  test("ndjsonHead starts a chunked x-ndjson stream; ndjson sends one line", () => {
    expect(reply.ndjsonHead()).toEqual({
      kind: "send",
      text: "HTTP/1.1 200 OK\r\ncontent-type: application/x-ndjson\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
    });
    expect(reply.ndjson({ a: 1 })).toEqual({ kind: "send", text: "8\r\n{\"a\":1}\n\r\n" });
  });

  test("shellExit and shellError are one-shot JSON answers, with only the fields given", () => {
    const body = (p: ReturnType<typeof reply.shellExit>) => JSON.parse(text(p).split("\r\n\r\n")[1]!);
    expect(reply.shellExit(0).kind).toBe("respond");
    expect(text(reply.shellExit(0))).toContain("content-type: application/json");
    expect(body(reply.shellExit(0))).toEqual({ exitCode: 0 });
    expect(body(reply.shellExit(2, { stdout: "o", stderr: "e" }))).toEqual({ exitCode: 2, stdout: "o", stderr: "e" });
    expect(body(reply.shellExit(null, { signal: "SIGKILL" }))).toEqual({ exitCode: null, signal: "SIGKILL" });
    expect(body(reply.shellError("ENOENT"))).toEqual({ error: "ENOENT" });
    expect(body(reply.shellError("EACCES", "denied"))).toEqual({ error: "EACCES", message: "denied" });
  });

  test("the streamed shell parts are NDJSON lines", () => {
    expect(reply.shellStreamHead()).toEqual(reply.ndjsonHead());
    expect(reply.shellStdout("hi\n")).toEqual(reply.ndjson({ stdout: "hi\n" }));
    expect(reply.shellStderr("oops")).toEqual(reply.ndjson({ stderr: "oops" }));
    expect(reply.shellStreamExit(0)).toEqual(reply.ndjson({ exit: 0 }));
    expect(reply.shellStreamExit(null, "SIGTERM")).toEqual(reply.ndjson({ exit: null, signal: "SIGTERM" }));
  });
});

describe("reply: a plain response", () => {
  test("json makes a complete JSON response, with the status line and content type", () => {
    expect(responsePart({ status: 201, json: { ok: true } })).toEqual({
      kind: "respond",
      text:
        "HTTP/1.1 201 Created\r\ncontent-type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
    });
  });

  test("text and headers pass through; the transport owns content-length and connection", () => {
    expect(responsePart({ status: 404, text: "gone", headers: { "x-a": "1", "Content-Length": "9" } })).toEqual({
      kind: "respond",
      text: "HTTP/1.1 404 Not Found\r\nx-a: 1\r\nContent-Length: 4\r\nConnection: close\r\n\r\ngone",
    });
    expect(responsePart({ status: 204 })).toEqual({
      kind: "respond",
      text: "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    });
  });

  test("a Transfer-Encoding is left out, in any case: the body goes whole, with its Content-Length", () => {
    for (const [name, value] of [["Transfer-Encoding", "chunked"], ["TRANSFER-ENCODING", ["gzip", "chunked"]]] as const) {
      expect(responsePart({ status: 200, text: "ok", headers: { [name]: value } })).toEqual({
        kind: "respond",
        text: "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
      });
    }
  });

  test("headers that aren't an object are ignored", () => {
    for (const headers of ["x", [["x-tag", "a"]], 7, null]) {
      expect(responsePart({ status: 200, text: "ok", headers: headers as never })).toEqual({
        kind: "respond",
        text: "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
      });
    }
  });

  test("normalizeReplyPart passes a part through and makes a response spec a part", () => {
    const end = reply.end();
    expect(normalizeReplyPart(end)).toBe(end);
    expect(normalizeReplyPart({ status: 200, text: "hi" }).kind).toBe("respond");
    expect(() => responsePart({ status: 99 })).toThrow("status must be a whole number in 100..599");
    expect(() => responsePart({ status: 200, json: 1, text: "x" })).toThrow("'json' or 'text', not both");
    expect(() => normalizeReplyPart({ kind: "nope" } as never)).toThrow("unknown reply part kind");
  });
});

describe("reply: repeated headers (S3-08)", () => {
  test("a header given several values is one line per value, in order", () => {
    const headers = { "Set-Cookie": ["a=1; Path=/", "b=2; HttpOnly"], "Content-Type": "text/plain" };
    expect(response(200, "ok", headers)).toBe(
      "HTTP/1.1 200 OK\r\nSet-Cookie: a=1; Path=/\r\nSet-Cookie: b=2; HttpOnly\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
    );
    expect(streamHead(200, headers)).toBe(
      "HTTP/1.1 200 OK\r\nSet-Cookie: a=1; Path=/\r\nSet-Cookie: b=2; HttpOnly\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
    );
  });
});

describe("reply: caller framing headers, like the Rust codecs", () => {
  test("a caller's Content-Length is sent once, in any case", () => {
    expect(response(200, "ok", { "content-length": "2" })).toBe(
      "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nConnection: close\r\n\r\nok",
    );
    expect(response(200, "ok", { "CONTENT-LENGTH": "2" })).toBe(
      "HTTP/1.1 200 OK\r\nCONTENT-LENGTH: 2\r\nConnection: close\r\n\r\nok",
    );
    expect(response(200, "ok", { "Content-Length": [] })).toBe(
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
    );
  });

  test("a caller's Transfer-Encoding is sent once, in any case", () => {
    expect(streamHead(200, { "transfer-encoding": "gzip, chunked" })).toBe(
      "HTTP/1.1 200 OK\r\ntransfer-encoding: gzip, chunked\r\nConnection: close\r\n\r\n",
    );
    expect(streamHead(200, { "Transfer-Encoding": "chunked" })).toBe(
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
    );
  });

  test("a caller's Connection is sent once, in response and streamHead", () => {
    expect(response(200, "ok", { Connection: "keep-alive" })).toBe(
      "HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\nok",
    );
    expect(streamHead(200, { CONNECTION: "keep-alive" })).toBe(
      "HTTP/1.1 200 OK\r\nCONNECTION: keep-alive\r\nTransfer-Encoding: chunked\r\n\r\n",
    );
  });
});
