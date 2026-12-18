import { describe, expect, test } from "bun:test";
import { ProtocolError, type Test, host, serveTestsOn } from "../src/index.ts";
import {
  FrameReassembler,
  MAX_CHUNKS_PER_FRAME,
  MAX_FRAME_BYTES,
  MAX_IN_FLIGHT_STREAMS,
  SystemHostDispatcher,
  decodeSystemReply,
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
