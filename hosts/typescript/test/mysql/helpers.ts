import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SERVER_STATUS,
  buildEof,
  encodeLenencInt,
  encodeLenencString,
  encodePacket,
  type Packet,
} from "../../src/db/mysql/protocol.ts";

const FIXTURES = join(import.meta.dir, "..", "fixtures", "mysql");

/** Reads a raw response fixture captured from a real mysqld. */
export function fixture(name: string): Buffer {
  return readFileSync(join(FIXTURES, name + ".bin"));
}

/** A deterministic xorshift32 generator, so the property loops replay exactly. */
export function rng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

/** Random bytes from a seeded generator. */
export function randomBytes(length: number, random: () => number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i++) bytes[i] = Math.floor(random() * 256);
  return bytes;
}

/** Splits bytes at seeded random boundaries. */
export function randomChunks(bytes: Buffer, random: () => number, maxChunk = 32): Buffer[] {
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const length = 1 + Math.floor(random() * maxChunk);
    chunks.push(bytes.subarray(offset, Math.min(bytes.length, offset + length)));
    offset += length;
  }
  return chunks;
}

/** A column-definition packet payload with just the fields the tests need. */
export function columnDefinition(name: string): Buffer {
  return Buffer.concat([
    encodeLenencString("def"),
    encodeLenencString(""),
    encodeLenencString(""),
    encodeLenencString(""),
    encodeLenencString(name),
    encodeLenencString(name),
    encodeLenencInt(0x0c),
    Buffer.from([0x3f, 0x00]),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from([0xfd]),
    Buffer.from([0x00, 0x00]),
    Buffer.from([0x00]),
    Buffer.alloc(2, 0),
  ]);
}

/** A text-protocol row payload. */
export function textRow(values: ReadonlyArray<string | null>): Buffer {
  return Buffer.concat(
    values.map((value) => (value === null ? Buffer.from([0xfb]) : encodeLenencString(value))),
  );
}

/** A classic result set: count, definitions, EOF, rows, EOF. Sequences start at 1. */
export function resultSet(
  columns: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | null>>,
  status = SERVER_STATUS.AUTOCOMMIT,
): Packet[] {
  const packets: Packet[] = [];
  let seq = 1;
  const push = (payload: Buffer): void => {
    packets.push({ seq, payload, raw: encodePacket(seq, payload) });
    seq = (seq + 1) & 0xff;
  };
  push(encodeLenencInt(columns.length));
  for (const column of columns) push(columnDefinition(column));
  push(Buffer.from([0xfe, 0x00, 0x00, status & 0xff, (status >>> 8) & 0xff]));
  for (const row of rows) push(textRow(row));
  push(Buffer.from([0xfe, 0x00, 0x00, status & 0xff, (status >>> 8) & 0xff]));
  return packets;
}

/** The raw bytes of a packet list, as a connection would write them. */
export function rawOf(packets: readonly Packet[]): Buffer {
  return Buffer.concat(packets.map((packet) => packet.raw));
}

/** A packet with framing derived from its payload. */
export function packet(seq: number, payload: Buffer): Packet {
  return { seq, payload, raw: encodePacket(seq, payload) };
}

/** A classic result-set EOF packet the tests can splice into synthesized streams. */
export function eof(seq: number, status = SERVER_STATUS.AUTOCOMMIT): Packet {
  return packet(seq, Buffer.from([0xfe, 0x00, 0x00, status & 0xff, (status >>> 8) & 0xff]));
}

/** A DEPRECATE_EOF terminator: an OK packet whose header is 0xFE. */
export function okEof(seq: number, status = SERVER_STATUS.AUTOCOMMIT): Packet {
  return packet(seq, Buffer.from([0xfe, 0x00, 0x00, status & 0xff, (status >>> 8) & 0xff, 0x00, 0x00]));
}

export { buildEof };