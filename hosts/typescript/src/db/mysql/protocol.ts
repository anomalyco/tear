/**
 * The MySQL wire protocol's framing layer: capability bits, command bytes, status flags, packet
 * reassembly (16 MiB continuation frames), length-encoded values, and the OK/ERR/EOF packets the
 * proxy parses and builds. No I/O: a connection feeds bytes to a PacketReader and relays the
 * packets it returns.
 */

/** Client capability flags (CLIENT_*). */
export const CLIENT = {
  LONG_PASSWORD: 0x00000001,
  FOUND_ROWS: 0x00000002,
  LONG_FLAG: 0x00000004,
  CONNECT_WITH_DB: 0x00000008,
  NO_SCHEMA: 0x00000010,
  COMPRESS: 0x00000020,
  ODBC: 0x00000040,
  LOCAL_FILES: 0x00000080,
  IGNORE_SPACE: 0x00000100,
  PROTOCOL_41: 0x00000200,
  INTERACTIVE: 0x00000400,
  SSL: 0x00000800,
  IGNORE_SIGPIPE: 0x00001000,
  TRANSACTIONS: 0x00002000,
  RESERVED: 0x00004000,
  SECURE_CONNECTION: 0x00008000,
  MULTI_STATEMENTS: 0x00010000,
  MULTI_RESULTS: 0x00020000,
  PS_MULTI_RESULTS: 0x00040000,
  PLUGIN_AUTH: 0x00080000,
  CONNECT_ATTRS: 0x00100000,
  PLUGIN_AUTH_LENENC_CLIENT_DATA: 0x00200000,
  CAN_HANDLE_EXPIRED_PASSWORDS: 0x00400000,
  SESSION_TRACK: 0x00800000,
  DEPRECATE_EOF: 0x01000000,
  OPTIONAL_RESULTSET_METADATA: 0x02000000,
  ZSTD_COMPRESSION_ALGORITHM: 0x04000000,
  QUERY_ATTRIBUTES: 0x08000000,
  MULTI_FACTOR_AUTHENTICATION: 0x10000000,
  CAPABILITY_EXTENSION: 0x20000000,
  SSL_VERIFY_SERVER_CERT: 0x40000000,
  REMEMBER_OPTIONS: 0x80000000,
} as const;

/** Command bytes (COM_*). */
export const COM = {
  SLEEP: 0x00,
  QUIT: 0x01,
  INIT_DB: 0x02,
  QUERY: 0x03,
  FIELD_LIST: 0x04,
  CREATE_DB: 0x05,
  DROP_DB: 0x06,
  REFRESH: 0x07,
  SHUTDOWN: 0x08,
  STATISTICS: 0x09,
  PROCESS_INFO: 0x0a,
  CONNECT: 0x0b,
  PROCESS_KILL: 0x0c,
  DEBUG: 0x0d,
  PING: 0x0e,
  TIME: 0x0f,
  DELAYED_INSERT: 0x10,
  CHANGE_USER: 0x11,
  BINLOG_DUMP: 0x12,
  TABLE_DUMP: 0x13,
  CONNECT_OUT: 0x14,
  REGISTER_SLAVE: 0x15,
  STMT_PREPARE: 0x16,
  STMT_EXECUTE: 0x17,
  STMT_SEND_LONG_DATA: 0x18,
  STMT_CLOSE: 0x19,
  STMT_RESET: 0x1a,
  SET_OPTION: 0x1b,
  STMT_FETCH: 0x1c,
  DAEMON: 0x1d,
  BINLOG_DUMP_GTID: 0x1e,
  RESET_CONNECTION: 0x1f,
  CLONE: 0x20,
} as const;

/** Server status flags (SERVER_STATUS_*). */
export const SERVER_STATUS = {
  IN_TRANS: 0x0001,
  AUTOCOMMIT: 0x0002,
  MORE_RESULTS_EXISTS: 0x0008,
  NO_GOOD_INDEX_USED: 0x0010,
  NO_INDEX_USED: 0x0020,
  CURSOR_EXISTS: 0x0040,
  LAST_ROW_SENT: 0x0080,
  DB_DROPPED: 0x0100,
  NO_BACKSLASH_ESCAPES: 0x0200,
  METADATA_CHANGED: 0x0400,
  QUERY_WAS_SLOW: 0x0800,
  PS_OUT_PARAMS: 0x1000,
  IN_TRANS_READONLY: 0x2000,
  SESSION_STATE_CHANGED: 0x4000,
} as const;

/** The error numbers the proxy raises or rewrites. */
export const ER = {
  ACCESS_DENIED: 1045,
  UNKNOWN_COM_ERROR: 1047,
  NO_SUCH_THREAD: 1094,
  LOCK_WAIT_TIMEOUT: 1205,
  QUERY_INTERRUPTED: 1317,
} as const;

/** The largest payload one frame carries; longer logical packets continue in further frames. */
export const MAX_FRAME_PAYLOAD = 0xff_ffff;

export class ProtocolError extends Error {
  override readonly name = "ProtocolError";
}

/** One logical packet: the sequence id of its first frame, its reassembled payload and its raw frames. */
export interface Packet {
  /** Sequence id of the first frame (continuation frames count on from it). */
  readonly seq: number;
  /** The reassembled payload, without frame headers. */
  readonly payload: Buffer;
  /** The exact frame bytes, headers included, for verbatim relaying. */
  readonly raw: Buffer;
}

/**
 * Reassembles logical packets from arbitrary byte chunks. A logical packet longer than 16 MiB
 * arrives as 0xFFFFFF-payload continuation frames followed by a shorter frame; a payload that is
 * an exact multiple of 0xFFFFFF ends with an empty frame.
 */
export class PacketReader {
  private buffer: Buffer = Buffer.alloc(0);
  private offset = 0;
  private readonly parts: Buffer[] = [];
  private readonly raws: Buffer[] = [];
  private partBytes = 0;
  private rawBytes = 0;
  private firstSeq = 0;

  /** Feeds bytes and returns every logical packet they complete, in order. */
  push(chunk: Uint8Array): Packet[] {
    if (chunk.length === 0) return [];
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer =
      this.offset === this.buffer.length
        ? bytes
        : Buffer.concat([this.buffer.subarray(this.offset), bytes]);
    this.offset = 0;

    const out: Packet[] = [];
    for (;;) {
      if (this.buffer.length - this.offset < 4) break;
      const frameLength = this.buffer.readUIntLE(this.offset, 3);
      if (this.buffer.length - this.offset - 4 < frameLength) break;
      const frameEnd = this.offset + 4 + frameLength;
      if (this.parts.length === 0) this.firstSeq = this.buffer[this.offset + 3];
      const payload = this.buffer.subarray(this.offset + 4, frameEnd);
      const raw = this.buffer.subarray(this.offset, frameEnd);
      this.parts.push(payload);
      this.raws.push(raw);
      this.partBytes += payload.length;
      this.rawBytes += raw.length;
      this.offset = frameEnd;
      if (frameLength === MAX_FRAME_PAYLOAD) continue;

      out.push({
        seq: this.firstSeq,
        payload: this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.partBytes),
        raw: this.raws.length === 1 ? this.raws[0] : Buffer.concat(this.raws, this.rawBytes),
      });
      this.parts.length = 0;
      this.raws.length = 0;
      this.partBytes = 0;
      this.rawBytes = 0;
    }

    if (this.offset === this.buffer.length) {
      this.buffer = Buffer.alloc(0);
      this.offset = 0;
    } else if (this.offset > 65_536) {
      this.buffer = Buffer.from(this.buffer.subarray(this.offset));
      this.offset = 0;
    }
    return out;
  }

  /** Bytes buffered but not yet part of a complete logical packet. */
  get pendingBytes(): number {
    return this.buffer.length - this.offset;
  }
}

/** Frames a payload, splitting it at 0xFFFFFF and numbering each frame from seq. */
export function encodePacket(seq: number, payload: Uint8Array): Buffer {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const frames: Buffer[] = [];
  let offset = 0;
  let next = seq & 0xff;
  for (;;) {
    const length = Math.min(MAX_FRAME_PAYLOAD, bytes.length - offset);
    const frame = Buffer.allocUnsafe(4 + length);
    frame.writeUIntLE(length, 0, 3);
    frame[3] = next;
    bytes.copy(frame, 4, offset, offset + length);
    frames.push(frame);
    offset += length;
    next = (next + 1) & 0xff;
    if (length < MAX_FRAME_PAYLOAD) break;
  }
  return Buffer.concat(frames);
}

/** The next sequence id after seq, wrapping at 256. */
export function nextSequence(seq: number): number {
  return (seq + 1) & 0xff;
}

/** A decoded length-encoded integer, its size in bytes; value is null for the NULL marker. */
export interface LenencInteger {
  readonly value: number | null;
  readonly size: number;
}

/** Reads a length-encoded integer at offset. */
export function readLenencInt(buffer: Buffer, offset = 0): LenencInteger {
  if (offset < 0 || offset >= buffer.length) throw new ProtocolError("truncated length-encoded integer");
  const first = buffer[offset];
  if (first < 0xfb) return { value: first, size: 1 };
  if (first === 0xfb) return { value: null, size: 1 };
  if (first === 0xfc) {
    if (offset + 3 > buffer.length) throw new ProtocolError("truncated length-encoded integer");
    return { value: buffer.readUInt16LE(offset + 1), size: 3 };
  }
  if (first === 0xfd) {
    if (offset + 4 > buffer.length) throw new ProtocolError("truncated length-encoded integer");
    return { value: buffer.readUIntLE(offset + 1, 3), size: 4 };
  }
  if (first === 0xfe) {
    if (offset + 9 > buffer.length) throw new ProtocolError("truncated length-encoded integer");
    return { value: Number(buffer.readBigUInt64LE(offset + 1)), size: 9 };
  }
  throw new ProtocolError("invalid length-encoded integer marker 0xff");
}

/** Encodes a length-encoded integer. */
export function encodeLenencInt(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0) {
    throw new ProtocolError("length-encoded integer must be a non-negative integer");
  }
  if (value < 0xfb) return Buffer.from([value]);
  if (value < 0x1_0000) {
    const out = Buffer.allocUnsafe(3);
    out[0] = 0xfc;
    out.writeUInt16LE(value, 1);
    return out;
  }
  if (value < 0x100_0000) {
    const out = Buffer.allocUnsafe(4);
    out[0] = 0xfd;
    out.writeUIntLE(value, 1, 3);
    return out;
  }
  const out = Buffer.allocUnsafe(9);
  out[0] = 0xfe;
  out.writeBigUInt64LE(BigInt(value), 1);
  return out;
}

/** A decoded length-encoded byte string; value is null for the NULL marker. */
export interface LenencBytes {
  readonly value: Buffer | null;
  readonly size: number;
}

/** Reads a length-encoded byte string at offset. */
export function readLenencBytes(buffer: Buffer, offset = 0): LenencBytes {
  const length = readLenencInt(buffer, offset);
  if (length.value === null) return { value: null, size: length.size };
  const start = offset + length.size;
  const end = start + length.value;
  if (end > buffer.length) throw new ProtocolError("truncated length-encoded string");
  return { value: buffer.subarray(start, end), size: length.size + length.value };
}

/** Reads a length-encoded string as UTF-8 at offset. */
export function readLenencString(
  buffer: Buffer,
  offset = 0,
): { readonly value: string | null; readonly size: number } {
  const bytes = readLenencBytes(buffer, offset);
  return { value: bytes.value === null ? null : bytes.value.toString("utf8"), size: bytes.size };
}

/** Encodes bytes as a length-encoded string (a NULL cannot be encoded). */
export function encodeLenencBytes(value: Uint8Array): Buffer {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([encodeLenencInt(bytes.length), bytes]);
}

/** Encodes a string as a length-encoded string. */
export function encodeLenencString(value: string): Buffer {
  return encodeLenencBytes(Buffer.from(value, "utf8"));
}

/** Reads a NUL-terminated string at offset, also returning how many bytes it spanned. */
export function readCString(buffer: Buffer, offset: number): { readonly value: string; readonly size: number } {
  const end = buffer.indexOf(0, offset);
  if (end < 0) throw new ProtocolError("unterminated string");
  return { value: buffer.subarray(offset, end).toString("utf8"), size: end - offset + 1 };
}

/** A parsed OK packet (header 0x00, or 0xFE when it replaces an EOF under DEPRECATE_EOF). */
export interface OkPacket {
  readonly affectedRows: number;
  readonly insertId: number;
  readonly status: number;
  readonly warnings: number;
  readonly info: string;
}

/** True for an OK packet header (0x00, or 0xFE in the DEPRECATE_EOF variant). */
export function isOkPayload(payload: Buffer): boolean {
  if (payload.length === 0) return false;
  return payload[0] === 0x00 || (payload[0] === 0xfe && payload.length >= 7);
}

/** Parses an OK packet payload. */
export function parseOk(payload: Buffer): OkPacket {
  if (!isOkPayload(payload)) throw new ProtocolError("not an OK packet");
  let offset = 1;
  const affected = readLenencInt(payload, offset);
  offset += affected.size;
  const insert = readLenencInt(payload, offset);
  offset += insert.size;
  let status = 0;
  let warnings = 0;
  if (offset + 4 <= payload.length) {
    status = payload.readUInt16LE(offset);
    warnings = payload.readUInt16LE(offset + 2);
    offset += 4;
  }
  const info = offset < payload.length ? payload.subarray(offset).toString("utf8") : "";
  return {
    affectedRows: affected.value ?? 0,
    insertId: insert.value ?? 0,
    status: status >>> 0,
    warnings,
    info,
  };
}

/** Builds an OK packet, framed at seq. */
export function buildOk(
  seq: number,
  options: {
    readonly affectedRows?: number;
    readonly insertId?: number;
    readonly status?: number;
    readonly warnings?: number;
    readonly info?: string;
  } = {},
): Buffer {
  const payload = Buffer.concat([
    Buffer.from([0x00]),
    encodeLenencInt(options.affectedRows ?? 0),
    encodeLenencInt(options.insertId ?? 0),
    statusBytes(options.status ?? SERVER_STATUS.AUTOCOMMIT, options.warnings ?? 0),
    Buffer.from(options.info ?? "", "utf8"),
  ]);
  return encodePacket(seq, payload);
}

/** A parsed ERR packet. */
export interface ErrPacket {
  readonly errno: number;
  readonly sqlState: string;
  readonly message: string;
}

/** True for an ERR packet header. */
export function isErrPayload(payload: Buffer): boolean {
  return payload.length > 0 && payload[0] === 0xff;
}

/** Parses an ERR packet payload. */
export function parseErr(payload: Buffer): ErrPacket {
  if (!isErrPayload(payload)) throw new ProtocolError("not an ERR packet");
  if (payload.length < 3) throw new ProtocolError("truncated ERR packet");
  const errno = payload.readUInt16LE(1);
  if (payload.length >= 9 && payload[3] === 0x23) {
    return {
      errno,
      sqlState: payload.subarray(4, 9).toString("latin1"),
      message: payload.subarray(9).toString("utf8"),
    };
  }
  return { errno, sqlState: "HY000", message: payload.subarray(3).toString("utf8") };
}

/** Builds an ERR packet (# + SQL state, then the message), framed at seq. */
export function buildErr(seq: number, errno: number, sqlState: string, message: string): Buffer {
  if (sqlState.length !== 5) throw new ProtocolError("SQL state must be 5 characters");
  const text = Buffer.from(message, "utf8");
  const payload = Buffer.allocUnsafe(9 + text.length);
  payload[0] = 0xff;
  payload.writeUInt16LE(errno, 1);
  payload[3] = 0x23;
  payload.write(sqlState, 4, "latin1");
  text.copy(payload, 9);
  return encodePacket(seq, payload);
}

/** Rebuilds an ERR packet with a new errno, SQL state and message; its length may change. */
export function rewriteErr(packet: Packet, errno: number, sqlState: string, message: string): Buffer {
  return buildErr(packet.seq, errno, sqlState, message);
}

/** True when payload is an EOF packet: header 0xFE and shorter than 9 bytes. */
export function isEofPayload(payload: Buffer): boolean {
  return payload.length > 0 && payload[0] === 0xfe && payload.length < 9;
}

/** A parsed classic EOF packet. */
export interface EofPacket {
  readonly warnings: number;
  readonly status: number;
}

/** Parses a classic EOF packet payload (5 bytes with protocol 4.1). */
export function parseEof(payload: Buffer): EofPacket {
  if (!isEofPayload(payload)) throw new ProtocolError("not an EOF packet");
  if (payload.length < 5) throw new ProtocolError("truncated EOF packet");
  return {
    warnings: payload.readUInt16LE(1),
    status: payload.readUInt16LE(3) >>> 0,
  };
}

/** Builds a classic EOF packet (warnings, then status), framed at seq. */
export function buildEof(seq: number, status: number = SERVER_STATUS.AUTOCOMMIT, warnings: number = 0): Buffer {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt16LE(warnings & 0xffff, 0);
  bytes.writeUInt16LE(status & 0xffff, 2);
  return encodePacket(seq, Buffer.concat([Buffer.from([0xfe]), bytes]));
}

function statusBytes(status: number, warnings: number): Buffer {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt16LE(status & 0xffff, 0);
  bytes.writeUInt16LE(warnings & 0xffff, 2);
  return bytes;
}