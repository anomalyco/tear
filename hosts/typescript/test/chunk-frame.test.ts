import { describe, expect, test } from "bun:test";
import { PassThrough, Readable } from "node:stream";
import { onLines, readLines } from "../src/channel.ts";
import { ProtocolError, type Test, host, serveTestsOn } from "../src/index.ts";
import {
  FrameReassembler,
  MAX_CHUNKS_PER_FRAME,
  MAX_FRAME_BYTES,
  MAX_IN_FLIGHT_STREAMS,
  SystemHostDispatcher,
  decodeSystemReply,
  decodeSystemRequest,
  emptyLog,
  encodeChunkedFrame,
  encodeSystemRequest,
  serveSystemOn,
  type PlatformAdapter,
  type RuntimeAdapter,
} from "../src/system/index.ts";

async function* linesOf(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

describe("T28 ChunkEnvelope (>1 MiB frame chunking)", () => {
  test("<= 1 MiB frames pass through unchanged; >1.5 MiB frames chunk and reassemble identically", () => {
    const small = '{"v":4,"id":1,"op":"close"}\n';
    const smallOut = encodeChunkedFrame(small, 1);
    expect(smallOut).toEqual([small]);

    const payload = "x".repeat(1_600_000);
    const big = encodeSystemRequest(42, {
      op: "act",
      node: "app",
      nowNs: 100n,
      action: { blob: payload },
      schedules: {},
    });
    expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(1_500_000);

    const chunks = encodeChunkedFrame(big, 7);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    }

    const reassembler = new FrameReassembler();
    let assembled: string | null = null;
    for (const c of chunks) {
      const r = reassembler.pushLine(c);
      if (r !== null) {
        expect(assembled).toBeNull();
        assembled = r;
      }
    }
    expect(assembled).toBe(big);
    expect(reassembler.inFlightCount()).toBe(0);
    expect(() => reassembler.finish()).not.toThrow();
  });

  test("planted-bug: rejects OOM total > cap, empty multi-chunk payload, malformed base64, duplicate seq, and truncated EOF", () => {
    const r = new FrameReassembler();
    // OOM total > cap rejected before allocating
    expect(() =>
      r.pushLine(JSON.stringify({ v: 4, chunk: { id: "1", seq: 0, total: MAX_CHUNKS_PER_FRAME + 1, data: "YQ==" } })),
    ).toThrow(ProtocolError);
    expect(r.inFlightCount()).toBe(0);

    // Empty chunk when total > 1
    expect(() =>
      r.pushLine(JSON.stringify({ v: 4, chunk: { id: "2", seq: 0, total: 2, data: "" } })),
    ).toThrow(ProtocolError);

    // Invalid base64
    expect(() =>
      r.pushLine(JSON.stringify({ v: 4, chunk: { id: "3", seq: 0, total: 2, data: "not!base64" } })),
    ).toThrow(ProtocolError);

    // Duplicate seq
    expect(r.pushLine(JSON.stringify({ v: 4, chunk: { id: "4", seq: 0, total: 2, data: "YQ==" } }))).toBeNull();
    expect(() =>
      r.pushLine(JSON.stringify({ v: 4, chunk: { id: "4", seq: 0, total: 2, data: "Yg==" } })),
    ).toThrow(ProtocolError);
    expect(r.inFlightCount()).toBe(0);

    // Max concurrent in-flight streams
    for (let i = 1; i <= MAX_IN_FLIGHT_STREAMS; i++) {
      expect(r.pushLine(JSON.stringify({ v: 4, chunk: { id: String(100 + i), seq: 0, total: 2, data: "YQ==" } }))).toBeNull();
    }
    expect(() =>
      r.pushLine(JSON.stringify({ v: 4, chunk: { id: "999", seq: 0, total: 2, data: "YQ==" } })),
    ).toThrow(ProtocolError);

    // Truncated EOF fails loudly
    expect(() => r.finish()).toThrow(/truncated chunked frame at EOF/);
  });

  test("rejects invalid UTF-8 in reassembled chunked frames while preserving valid multi-byte UTF-8 split across chunks", () => {
    const r = new FrameReassembler();
    const badPayload = Buffer.concat([
      Buffer.from('{"v":4,"id":1,"op":"act","node":"app","nowNs":"0","action":"', "utf8"),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('","schedules":{}}\n', "utf8"),
    ]);
    const badChunk = JSON.stringify({
      v: 4,
      chunk: { id: "50", seq: 0, total: 1, data: badPayload.toString("base64") },
    });
    expect(() => r.pushLine(badChunk)).toThrow(ProtocolError);
    expect(r.inFlightCount()).toBe(0);

    // Valid 4-byte UTF-8 character split across two chunks must still reassemble cleanly.
    const goodBytes = Buffer.from('{"v":4,"action":"😀"}\n', "utf8");
    const split = goodBytes.indexOf(0xf0) + 2;
    const c0 = JSON.stringify({
      v: 4,
      chunk: { id: "51", seq: 0, total: 2, data: goodBytes.subarray(0, split).toString("base64") },
    });
    const c1 = JSON.stringify({
      v: 4,
      chunk: { id: "51", seq: 1, total: 2, data: goodBytes.subarray(split).toString("base64") },
    });
    expect(r.pushLine(c0)).toBeNull();
    expect(r.pushLine(c1)).toBe('{"v":4,"action":"😀"}\n');
    expect(r.inFlightCount()).toBe(0);
  });

  test("serveTestsOn round-trips >1.5 MiB request & reply and fails loudly on truncated EOF", async () => {
    const app = host<{ last: string }, { blob: string }, number>({
      open: () => ({ last: "" }),
      act: (state, action) => {
        state.last = action.blob;
        return action.blob.length;
      },
    });
    const t1: Test<{ blob: string }, { last: string }, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      state: () => ({ last: "" }),
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
        w.state.last = action.blob;
      },
    };
    const bigBlob = "A".repeat(1_600_000);
    const openReq = encodeSystemRequest(1, {
      op: "open",
      test: "t1",
      seed: 1n,
      nowNs: 0n,
      nodes: ["app"],
      urls: {},
      dataDir: "",
      bug: null,
      restart: false,
    });
    const actReq = encodeSystemRequest(2, {
      op: "act",
      node: "app",
      nowNs: 1n,
      action: { blob: bigBlob },
      schedules: {},
    });
    const closeReq = encodeSystemRequest(3, { op: "close" });

    const wireIn = [...encodeChunkedFrame(openReq, 1), ...encodeChunkedFrame(actReq, 2), ...encodeChunkedFrame(closeReq, 3)];
    expect(wireIn.length).toBeGreaterThan(3);

    const wireOut: string[] = [];
    await serveTestsOn([t1], linesOf(wireIn), (frame) => wireOut.push(frame));
    // Reply to act must also be chunked (>1.5 MiB)
    expect(wireOut.length).toBeGreaterThan(3);

    const reassembler = new FrameReassembler();
    const replies = [];
    for (const line of wireOut) {
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(MAX_FRAME_BYTES);
      const assembled = reassembler.pushLine(line);
      if (assembled !== null) replies.push(decodeSystemReply(assembled));
    }
    reassembler.finish();
    expect(replies.length).toBe(3);
    expect(replies[1]!.ok).toBe(true);
    if (replies[1]!.ok) {
      expect(replies[1]!.state).toEqual({ last: bigBlob });
    }

    // Planted bug: truncated chunked request at EOF must reject
    const truncated = encodeChunkedFrame(actReq, 99).slice(0, 1);
    await expect(serveTestsOn([t1], linesOf([openReq, ...truncated]), () => {})).rejects.toThrow(
      /truncated chunked frame at EOF/,
    );
  });

  test("serveSystemOn round-trips >1.5 MiB request & reply and fails loudly on truncated EOF", async () => {
    const platform: PlatformAdapter = {
      nodes: () => [{ name: "svc" }],
      async open() {},
      async close() {},
      async act(_node, action) {
        return { kind: "done", result: action };
      },
      async deliver() {},
      async observe() {
        return null;
      },
      evict() {},
      quiet() {
        return true;
      },
      drainOut: () => [],
      drainEvents: () => [],
      drainNodes: () => [],
      drainDecisions: () => emptyLog(),
    };
    const runtime: RuntimeAdapter = {
      install() {},
      begin() {},
      async run<A>(_n: string, fn: () => A | Promise<A>) {
        return { done: true as const, value: await fn() };
      },
      quiet() {
        return { idle: true, nextTimerNs: null };
      },
      drainDecisions: () => emptyLog(),
    };
    const dispatcher = new SystemHostDispatcher(platform, runtime);
    const bigBlob = "B".repeat(1_600_000);
    const openReq = encodeSystemRequest(1, {
      op: "open",
      seed: 1n,
      nowNs: 0n,
      nodes: ["svc"],
      urls: {},
      dataDir: "",
      bug: null,
      restart: false,
    });
    const actReq = encodeSystemRequest(2, {
      op: "act",
      node: "svc",
      nowNs: 1n,
      action: { blob: bigBlob },
      schedules: {},
    });
    const closeReq = encodeSystemRequest(3, { op: "close" });

    const wireOut: string[] = [];
    await serveSystemOn(
      dispatcher,
      linesOf([...encodeChunkedFrame(openReq, 1), ...encodeChunkedFrame(actReq, 2), ...encodeChunkedFrame(closeReq, 3)]),
      (f) => wireOut.push(f),
    );
    expect(wireOut.length).toBeGreaterThan(3);

    const reassembler = new FrameReassembler();
    const replies = [];
    for (const line of wireOut) {
      const assembled = reassembler.pushLine(line);
      if (assembled !== null) replies.push(decodeSystemReply(assembled));
    }
    reassembler.finish();
    expect(replies.length).toBe(3);
    expect(replies[1]!.ok).toBe(true);
    if (replies[1]!.ok && "result" in replies[1]!) {
      expect((replies[1]!.result as { blob: string }).blob).toBe(bigBlob);
    }

    const truncated = encodeChunkedFrame(actReq, 77).slice(0, 1);
    await expect(serveSystemOn(dispatcher, linesOf([openReq, ...truncated]), () => {})).rejects.toThrow(
      /truncated chunked frame at EOF/,
    );
  });
});

describe("strict protocol framing boundaries", () => {
  test("only a newline ends a line, wherever the input is cut", async () => {
    const input = Buffer.from("é\u2028😀\u2029x\ry\r\n\nlast");
    for (const size of [1, 2, 3, input.length]) {
      const cuts: Buffer[] = [];
      for (let at = 0; at < input.length; at += size) cuts.push(input.subarray(at, at + size));
      const stream = Readable.from(cuts);
      const lines: string[] = [];
      onLines(stream, (line) => lines.push(line));
      await new Promise((resolve) => stream.once("end", resolve));
      expect(lines).toEqual(["é\u2028😀\u2029x\ry", "", "last"]);
    }
  });

  test("no line arrives after reading stops, not even an unfinished one", async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    const stop = onLines(stream, (line) => lines.push(line));
    stream.write("a\nb");
    await new Promise((resolve) => setImmediate(resolve));
    stop();
    stream.end("c\nd\n");
    stream.resume();
    await new Promise((resolve) => stream.once("end", resolve));
    expect(lines).toEqual(["a"]);
  });

  test("the iterator pauses a full queue and resumes as it drains", async () => {
    const stream = new PassThrough();
    const reader = readLines(stream);
    const burst = Array.from({ length: 1025 }, (_, i) => String(i));
    stream.write(burst.join("\n") + "\n");
    await new Promise((resolve) => setImmediate(resolve));
    expect(stream.isPaused()).toBe(true);

    stream.end("last\n");
    const received: string[] = [];
    for await (const line of reader.lines) received.push(line);
    expect(received).toEqual([...burst, "last"]);
  });

  const nestedArray = (depth: number): string => "[".repeat(depth) + "0" + "]".repeat(depth);
  const actFrameWithRawAction = (rawAction: string): string =>
    '{"v":4,"id":1,"op":"act","node":"app","nowNs":"0","action":' + rawAction + ',"schedules":{}}';

  test("nesting depth limit 64 is accepted and 65 is rejected when decoded", () => {
    const atLimit = actFrameWithRawAction(nestedArray(63));
    const overLimit = actFrameWithRawAction(nestedArray(64));
    const deepAction = actFrameWithRawAction(nestedArray(70));

    expect(() => decodeSystemRequest(atLimit)).not.toThrow();
    expect(() => decodeSystemRequest(overLimit)).toThrow(ProtocolError);
    expect(() => decodeSystemRequest(overLimit)).toThrow(/too deep/);
    expect(() => decodeSystemRequest(deepAction)).toThrow(ProtocolError);
    expect(() => decodeSystemRequest(deepAction)).toThrow(/too deep/);

    const reassembler = new FrameReassembler();
    expect(reassembler.pushLine(atLimit)).toBe(atLimit);
    expect(reassembler.pushLine(overLimit)).toBe(overLimit);
    expect(reassembler.pushLine(deepAction)).toBe(deepAction);

    const replyWithDeepState =
      '{"v":4,"id":1,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}},"nodes":[],"state":' +
      nestedArray(64) +
      "}";
    expect(() => decodeSystemReply(replyWithDeepState)).toThrow(ProtocolError);
    expect(() => decodeSystemReply(replyWithDeepState)).toThrow(/too deep/);

    const deepChunked = actFrameWithRawAction(nestedArray(1000));
    const chunks = encodeChunkedFrame(deepChunked, 5, 512);
    expect(chunks.length).toBeGreaterThan(1);
    const chunkReassembler = new FrameReassembler();
    let assembled: string | null = null;
    for (const chunk of chunks) {
      const result = chunkReassembler.pushLine(chunk);
      if (result !== null) assembled = result;
    }
    expect(assembled).toBe(deepChunked);
    expect(() => decodeSystemRequest(assembled!)).toThrow(/too deep/);
  });

  test("an escaped chunk key is decoded and the payload reassembles", () => {
    const payload = '{"v":4,"id":9,"op":"close"}\n';
    const escapedEnvelope =
      '{"v":4,"chu\\u006ek":{"id":"77","seq":0,"total":1,"data":"' +
      Buffer.from(payload, "utf8").toString("base64") +
      '"}}';
    const reassembler = new FrameReassembler();
    expect(reassembler.pushLine(escapedEnvelope)).toBe(payload);
    expect(reassembler.inFlightCount()).toBe(0);
  });

  test("pushLine passes ordinary frames through, including escaped keys", () => {
    const openReq = encodeSystemRequest(1, {
      op: "open",
      test: "t1",
      seed: 1n,
      nowNs: 0n,
      nodes: ["app"],
      urls: {},
      dataDir: "",
      bug: null,
      restart: false,
    });
    const escapedKey = openReq.replace('"urls"', '"u\\u0072ls"');
    expect(escapedKey).not.toBe(openReq);
    const reassembler = new FrameReassembler();
    expect(reassembler.pushLine(escapedKey)).toBe(escapedKey);
    expect(decodeSystemRequest(escapedKey).request.op).toBe("open");
    expect(reassembler.inFlightCount()).toBe(0);
  });

  test("malformed chunk envelopes pass through unchanged like Rust push_line", () => {
    const malformed = [
      '{"v":4,"v":4,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":4,"chunk":{"id":"1","seq":0,"total":1,"total":1,"data":"YQ=="}}',
      '{"v":4.0,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":4,"chunk":{"id":"1","seq":0.0,"total":1,"data":"YQ=="}}',
      '{"v":4,"chunk":{"id":"1","seq":0,"total":2e0,"data":"YQ=="}}',
      '{"v":4,"chunk":{"id":"1","seq":-0,"total":1,"data":"YQ=="}}',
      '{"v":4,"__proto__":{},"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":4,"extra":1,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":4,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ==","extra":1}}',
      '{"v":"4","chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":null,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":true,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":[],"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":{},"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":4,"chunk":{"id":"01","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":4,"chunk":{"id":"abc","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":4,"chunk":{"id":1,"seq":0,"total":1,"data":"YQ=="}}',
      '{"v":4,"chunk":{"id":"18446744073709551616","seq":0,"total":1,"data":"YQ=="}}',
      '{"v":4,"chunk":null}',
      '{"v":4,"chunk":{"id":"1","seq":0,"total":1}}',
      '{"v":4,"chunk":',
    ];
    for (const line of malformed) {
      const reassembler = new FrameReassembler();
      expect(reassembler.pushLine(line)).toBe(line);
      expect(reassembler.inFlightCount()).toBe(0);
    }
    expect(new FrameReassembler().pushLine('{"v":4,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}')).toBe("a");
    expect(() =>
      new FrameReassembler().pushLine('{"v":3,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="}}'),
    ).toThrow(/unsupported protocol version/);
  });

  test("lone surrogate escapes and raw surrogates are rejected in values and keys; pairs are accepted", () => {
    const badEscapes = [
      '\\ud800',
      '\\udc00',
      '\\udc00\\ud800',
      '\\ud800\\ud800',
      '\\ud800\\u0041',
    ];
    for (const raw of badEscapes) {
      const valueLine = actFrameWithRawAction(`{"s":"${raw}"}`);
      expect(() => decodeSystemRequest(valueLine)).toThrow(ProtocolError);
      expect(() => decodeSystemRequest(valueLine)).toThrow(/surrogate/);
      expect(new FrameReassembler().pushLine(valueLine)).toBe(valueLine);

      const keyLine = actFrameWithRawAction(`{"${raw}":1}`);
      expect(() => decodeSystemRequest(keyLine)).toThrow(ProtocolError);
      expect(() => decodeSystemRequest(keyLine)).toThrow(/surrogate/);
      expect(new FrameReassembler().pushLine(keyLine)).toBe(keyLine);
    }

    const loneHigh = String.fromCharCode(0xd800);
    const loneLow = String.fromCharCode(0xdc00);
    for (const cut of [loneHigh, loneLow, `a${loneHigh}`, `${loneLow}b`]) {
      const valueLine = actFrameWithRawAction(`{"s":"${cut}"}`);
      expect(() => decodeSystemRequest(valueLine)).toThrow(ProtocolError);
      expect(() => decodeSystemRequest(valueLine)).toThrow(/surrogate/);
      expect(new FrameReassembler().pushLine(valueLine)).toBe(valueLine);

      const keyLine = actFrameWithRawAction(`{"${cut}":1}`);
      expect(() => decodeSystemRequest(keyLine)).toThrow(ProtocolError);
      expect(() => decodeSystemRequest(keyLine)).toThrow(/surrogate/);
      expect(new FrameReassembler().pushLine(keyLine)).toBe(keyLine);
    }

    const escapedPair = decodeSystemRequest(actFrameWithRawAction('{"s":"\\ud83d\\ude00"}'));
    expect(escapedPair.request).toMatchObject({ action: { s: "😀" } });
    const escapedKeyPair = decodeSystemRequest(actFrameWithRawAction('{"\\ud83d\\ude00":1}'));
    expect(escapedKeyPair.request).toMatchObject({ action: { "😀": 1 } });
    const literal = "😀";
    expect(decodeSystemRequest(actFrameWithRawAction(`{"s":"${literal}"}`)).request).toMatchObject({ action: { s: literal } });
    expect(decodeSystemRequest(actFrameWithRawAction(`{"${literal}":1}`)).request).toMatchObject({ action: { [literal]: 1 } });
  });

  test("chunk envelope lines with lone surrogates pass through and decoders reject them", () => {
    const badValue =
      '{"v":4,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="},"note":"\\ud800"}';
    const badKey =
      '{"v":4,"chunk":{"id":"1","seq":0,"total":1,"data":"YQ=="},"a\\udc00":1}';
    const badData =
      '{"v":4,"chunk":{"id":"1","seq":0,"total":1,"data":"\\ud800YQ=="}}';
    for (const line of [badValue, badKey, badData]) {
      expect(new FrameReassembler().pushLine(line)).toBe(line);
      expect(() => decodeSystemRequest(line)).toThrow(ProtocolError);
      expect(() => decodeSystemRequest(line)).toThrow(/surrogate/);
    }
  });

  test("encodeChunkedFrame bounds stream ids to MAX_ID", () => {
    const frame = "x".repeat(1200);
    const chunks = encodeChunkedFrame(frame, 9007199254740991, 512);
    expect(chunks.length).toBeGreaterThan(1);
    expect(() => encodeChunkedFrame(frame, 9007199254740992, 512)).toThrow(ProtocolError);
    expect(() => encodeChunkedFrame(frame, 9007199254740992, 512)).toThrow(/MAX_ID/);
    expect(() => encodeChunkedFrame(frame, 9007199254740992n, 512)).toThrow(/MAX_ID/);
    expect(() => encodeChunkedFrame('{"v":4,"id":1,"op":"close"}', 9007199254740992)).toThrow(/MAX_ID/);
  });
});
