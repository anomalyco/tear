import { describe, expect, test } from "bun:test";
import {
  CLIENT,
  COM,
  ER,
  MAX_FRAME_PAYLOAD,
  PacketReader,
  ProtocolError,
  SERVER_STATUS,
  buildErr,
  buildEof,
  buildOk,
  encodeLenencBytes,
  encodeLenencInt,
  encodeLenencString,
  encodePacket,
  isEofPayload,
  parseEof,
  parseErr,
  parseOk,
  readLenencBytes,
  readLenencInt,
  readLenencString,
  rewriteErr,
  type Packet,
} from "../../src/db/mysql/protocol.ts";
import { randomBytes, randomChunks, rng } from "./helpers.ts";

/*
 * `@tear/pbt` is not a dependency of `@tear/host` (it is a separate workspace package), so the
 * properties here run in a small deterministic seeded loop instead. Each property names the
 * planted bug it catches.
 */

function view(packet: Packet): { seq: number; payload: string; raw: string } {
  return { seq: packet.seq, payload: packet.payload.toString("hex"), raw: packet.raw.toString("hex") };
}

describe("MySQL protocol constants", () => {
  test("the bits the proxy and clients depend on keep their wire values", () => {
    expect(CLIENT.PROTOCOL_41).toBe(0x0000_0200);
    expect(CLIENT.SECURE_CONNECTION).toBe(0x0000_8000);
    expect(CLIENT.PLUGIN_AUTH).toBe(0x0008_0000);
    expect(CLIENT.LOCAL_FILES).toBe(0x0000_0080);
    expect(CLIENT.MULTI_FACTOR_AUTHENTICATION).toBe(0x1000_0000);
    expect(COM.QUERY).toBe(0x03);
    expect(COM.STMT_PREPARE).toBe(0x16);
    expect(COM.STMT_EXECUTE).toBe(0x17);
    expect(COM.RESET_CONNECTION).toBe(0x1f);
    expect(SERVER_STATUS.MORE_RESULTS_EXISTS).toBe(0x0008);
    expect(ER.ACCESS_DENIED).toBe(1045);
    expect(ER.UNKNOWN_COM_ERROR).toBe(1047);
    expect(ER.LOCK_WAIT_TIMEOUT).toBe(1205);
    expect(ER.QUERY_INTERRUPTED).toBe(1317);
  });
});

describe("packet framing", () => {
  test("encode then read returns the same seq, payload and raw frames", () => {
    const payload = Buffer.from("SELECT 1", "utf8");
    const raw = encodePacket(7, payload);
    const packets = new PacketReader().push(raw);
    expect(packets).toHaveLength(1);
    expect(packets[0].seq).toBe(7);
    expect(packets[0].payload.equals(payload)).toBe(true);
    expect(packets[0].raw.equals(raw)).toBe(true);
  });

  test("an empty payload is one empty frame", () => {
    const raw = encodePacket(3, Buffer.alloc(0));
    expect(raw.length).toBe(4);
    expect(raw.readUIntLE(0, 3)).toBe(0);
    const packets = new PacketReader().push(raw);
    expect(packets).toHaveLength(1);
    expect(packets[0].payload.length).toBe(0);
  });

  test("a payload over 16 MiB is split into continuation frames and reassembled", () => {
    // Planted bug: a reader that treats every 0xFFFFFF frame as a complete packet returns two
    // packets (or a truncated first one) instead of one logical packet.
    const payload = Buffer.alloc(MAX_FRAME_PAYLOAD + 7, 0x5a);
    const raw = encodePacket(9, payload);
    expect(raw.length).toBe(4 + MAX_FRAME_PAYLOAD + 4 + 7);
    const packets = new PacketReader().push(raw);
    expect(packets).toHaveLength(1);
    expect(packets[0].seq).toBe(9);
    expect(packets[0].payload.length).toBe(payload.length);
    expect(packets[0].payload.equals(payload)).toBe(true);
    expect(packets[0].raw.equals(raw)).toBe(true);
  });

  test("an exact multiple of 16 MiB ends with an empty trailing frame", () => {
    // Planted bug: an encoder that stops at the last full frame (or a reader that waits for one
    // more data frame) loses the empty terminator and never completes the logical packet.
    const payload = Buffer.alloc(MAX_FRAME_PAYLOAD, 0x41);
    const raw = encodePacket(1, payload);
    expect(raw.length).toBe(4 + MAX_FRAME_PAYLOAD + 4);
    expect(raw.readUIntLE(0, 3)).toBe(MAX_FRAME_PAYLOAD);
    expect(raw[3]).toBe(1);
    expect(raw.readUIntLE(4 + MAX_FRAME_PAYLOAD, 3)).toBe(0);
    expect(raw[4 + MAX_FRAME_PAYLOAD + 3]).toBe(2);
    const packets = new PacketReader().push(raw);
    expect(packets).toHaveLength(1);
    expect(packets[0].payload.equals(payload)).toBe(true);
    expect(packets[0].raw.equals(raw)).toBe(true);
  });

  test("a stream split at arbitrary chunk boundaries yields the same logical packets", () => {
    // Planted bugs this catches: a reader that assumes a whole frame arrives in one chunk, or that
    // drops a partial header between chunks.
    const random = rng(0x51);
    const expected: Packet[] = [];
    for (let i = 0; i < 3; i++) {
      const seq = Math.floor(random() * 256);
      const payload = randomBytes(Math.floor(random() * 600), random);
      expected.push({ seq, payload, raw: encodePacket(seq, payload) });
    }
    const stream = Buffer.concat(expected.map((packet) => packet.raw));
    const reader = new PacketReader();
    const actual: Packet[] = [];
    for (const chunk of randomChunks(stream, random, 11)) actual.push(...reader.push(chunk));
    expect(actual.map(view)).toEqual(expected.map(view));
    expect(reader.pendingBytes).toBe(0);
  });

  test("a continuation packet split into random chunks reassembles", () => {
    const payload = Buffer.alloc(MAX_FRAME_PAYLOAD + 123, 0x33);
    const raw = encodePacket(4, payload);
    const reader = new PacketReader();
    const actual: Packet[] = [];
    for (const chunk of randomChunks(raw, rng(0x99), 1_000_000)) actual.push(...reader.push(chunk));
    expect(actual).toHaveLength(1);
    expect(actual[0].seq).toBe(4);
    expect(actual[0].payload.equals(payload)).toBe(true);
    expect(actual[0].raw.equals(raw)).toBe(true);
  });

  test("a header split across chunks waits for the rest of the frame", () => {
    const raw = encodePacket(7, Buffer.from("hello", "utf8"));
    const reader = new PacketReader();
    expect(reader.push(raw.subarray(0, 2))).toHaveLength(0);
    expect(reader.push(raw.subarray(2, 5))).toHaveLength(0);
    const packets = reader.push(raw.subarray(5));
    expect(packets).toHaveLength(1);
    expect(packets[0].payload.toString()).toBe("hello");
  });

  test("property: any packet stream split at arbitrary boundaries reassembles to the same packets", () => {
    // Planted bug: reassembly that depends on chunk boundaries (for example, one that only checks
    // for a complete frame when a new chunk arrives).
    for (let iteration = 0; iteration < 120; iteration++) {
      const random = rng(iteration + 1);
      const expected: Packet[] = [];
      const count = 1 + Math.floor(random() * 5);
      for (let i = 0; i < count; i++) {
        const seq = Math.floor(random() * 256);
        const payload = randomBytes(Math.floor(random() * 400), random);
        expected.push({ seq, payload, raw: encodePacket(seq, payload) });
      }
      const stream = Buffer.concat(expected.map((packet) => packet.raw));
      const reader = new PacketReader();
      const actual: Packet[] = [];
      for (const chunk of randomChunks(stream, random, 19)) actual.push(...reader.push(chunk));
      expect(actual.map(view)).toEqual(expected.map(view));
    }
  });

  test("property: encode then read round-trips across the 16 MiB boundary", () => {
    // Planted bug: splitting at the boundary without the empty trailing frame, or reassembling the
    // continuation frames into the wrong payload.
    const sizes = [0, 1, MAX_FRAME_PAYLOAD - 1, MAX_FRAME_PAYLOAD, MAX_FRAME_PAYLOAD + 1, 2 * MAX_FRAME_PAYLOAD];
    for (const [iteration, size] of sizes.entries()) {
      const payload = Buffer.alloc(size, (iteration * 17) & 0xff);
      const seq = iteration + 3;
      const raw = encodePacket(seq, payload);
      const packets = new PacketReader().push(raw);
      expect(packets).toHaveLength(1);
      expect(packets[0].seq).toBe(seq);
      expect(packets[0].payload.length).toBe(size);
      expect(packets[0].payload.equals(payload)).toBe(true);
      expect(packets[0].raw.equals(raw)).toBe(true);
    }
  });
});

describe("length-encoded values", () => {
  test("integers round-trip at every encoding boundary", () => {
    const values = [0, 1, 250, 251, 252, 65_535, 65_536, 0xff_ffff - 1, 0xff_ffff, 0x100_0000, 0xffff_ffff, 2 ** 40];
    for (const value of values) {
      const encoded = encodeLenencInt(value);
      const decoded = readLenencInt(encoded);
      expect(decoded.value).toBe(value);
      expect(decoded.size).toBe(encoded.length);
    }
    expect(encodeLenencInt(250).length).toBe(1);
    expect(encodeLenencInt(251).length).toBe(3);
    expect(encodeLenencInt(65_536).length).toBe(4);
    expect(encodeLenencInt(0x100_0000).length).toBe(9);
  });

  test("the NULL marker decodes as null and 0xff is rejected", () => {
    expect(readLenencInt(Buffer.from([0xfb])).value).toBeNull();
    expect(() => readLenencInt(Buffer.from([0xff]))).toThrow(ProtocolError);
    expect(() => readLenencInt(Buffer.from([0xfc, 0x01]))).toThrow(ProtocolError);
    expect(() => readLenencInt(Buffer.from([0xfe, 0x01]))).toThrow(ProtocolError);
  });

  test("byte strings and UTF-8 strings round-trip, including embedded NULs", () => {
    const bytes = Buffer.from([0x00, 0x01, 0xfe, 0x41]);
    const encoded = encodeLenencBytes(bytes);
    const decoded = readLenencBytes(encoded);
    expect(decoded.value?.equals(bytes)).toBe(true);
    expect(decoded.size).toBe(encoded.length);

    const text = encodeLenencString("héllo");
    expect(readLenencString(text).value).toBe("héllo");
    expect(readLenencString(Buffer.from([0xfb])).value).toBeNull();
  });

  test("property: integer and string encodings round-trip for seeded random values", () => {
    // Planted bug: using the 0xFB or 0xFF marker for values that cross a boundary.
    const random = rng(0x1234);
    for (let i = 0; i < 200; i++) {
      const value = Math.floor(random() * 2 ** 42);
      const decoded = readLenencInt(encodeLenencInt(value));
      expect(decoded.value).toBe(value);
      const bytes = randomBytes(Math.floor(random() * 300), random);
      expect(readLenencBytes(encodeLenencBytes(bytes)).value?.equals(bytes)).toBe(true);
    }
  });
});

describe("OK, ERR and EOF packets", () => {
  test("OK packets round-trip", () => {
    const packet = new PacketReader().push(
      buildOk(4, { affectedRows: 5, insertId: 7, status: SERVER_STATUS.MORE_RESULTS_EXISTS, warnings: 2, info: "hi" }),
    )[0];
    const ok = parseOk(packet.payload);
    expect(ok).toEqual({ affectedRows: 5, insertId: 7, status: SERVER_STATUS.MORE_RESULTS_EXISTS, warnings: 2, info: "hi" });
    expect(packet.seq).toBe(4);
  });

  test("the DEPRECATE_EOF OK variant (header 0xFE) parses as an OK", () => {
    const payload = Buffer.from([0xfe, 0x01, 0x02, 0x0a, 0x00, 0x03, 0x00]);
    expect(parseOk(payload)).toEqual({ affectedRows: 1, insertId: 2, status: 0x000a, warnings: 3, info: "" });
    // A classic 5-byte EOF is not an OK.
    expect(() => parseOk(Buffer.from([0xfe, 0, 0, 2, 0]))).toThrow(ProtocolError);
  });

  test("ERR packets round-trip, and rewriting one rebuilds it at the right offsets", () => {
    // Planted bug: writing the marker, SQL state or message at the old offsets (5/6/11) instead of
    // 3/4/9. mysql2 then shows a garbled message.
    const original = new PacketReader().push(buildErr(3, ER.QUERY_INTERRUPTED, "HY000", "Query execution was interrupted"))[0];
    expect(parseErr(original.payload)).toEqual({
      errno: ER.QUERY_INTERRUPTED,
      sqlState: "HY000",
      message: "Query execution was interrupted",
    });

    const rewritten = rewriteErr(original, ER.LOCK_WAIT_TIMEOUT, "HY000", "Lock wait timeout exceeded; try restarting transaction");
    const packet = new PacketReader().push(rewritten)[0];
    expect(packet.seq).toBe(3);
    expect(packet.payload[0]).toBe(0xff);
    expect(packet.payload[3]).toBe(0x23);
    expect(packet.payload.subarray(4, 9).toString("latin1")).toBe("HY000");
    expect(packet.payload.subarray(9).toString("utf8")).toBe("Lock wait timeout exceeded; try restarting transaction");
    expect(packet.payload.length).not.toBe(original.payload.length);
    expect(parseErr(packet.payload).errno).toBe(ER.LOCK_WAIT_TIMEOUT);
  });

  test("an old-style ERR without a SQL state marker still parses", () => {
    const payload = Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from("denied", "utf8")]);
    expect(parseErr(payload)).toEqual({ errno: 1045, sqlState: "HY000", message: "denied" });
  });

  test("EOF detection uses the shorter-than-9-bytes rule", () => {
    expect(isEofPayload(Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00]))).toBe(true);
    expect(isEofPayload(Buffer.from([0xfe, 0, 0, 0, 0, 0, 0, 0]))).toBe(true);
    expect(isEofPayload(Buffer.from([0xfe, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
    expect(isEofPayload(Buffer.from([0x00, 0, 0, 0, 0]))).toBe(false);
    expect(parseEof(Buffer.from([0xfe, 0x01, 0x00, 0x0a, 0x00]))).toEqual({ warnings: 1, status: 0x000a });
    const eof = new PacketReader().push(buildEof(2, SERVER_STATUS.MORE_RESULTS_EXISTS))[0];
    expect(eof.payload.equals(Buffer.from([0xfe, 0x00, 0x00, 0x08, 0x00]))).toBe(true);
  });
});