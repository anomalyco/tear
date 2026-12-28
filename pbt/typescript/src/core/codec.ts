/**
 * The little-endian message codec shared with `crates/tear-pbt-ffi/src/codec.rs`: `u8`,
 * `u32`, `u64` and `f64`; strings as a `u32` byte length and UTF-8; optional values as a
 * `u8` flag and the value.
 */

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

export class Writer {
  private buf = new Uint8Array(256);
  private view = new DataView(this.buf.buffer);
  length = 0;

  private reserve(n: number): void {
    if (this.length + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.length + n) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  reset(): this {
    this.length = 0;
    return this;
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }

  u8(v: number): this {
    this.reserve(1);
    this.buf[this.length++] = v;
    return this;
  }

  bool(v: boolean): this {
    return this.u8(v ? 1 : 0);
  }

  u32(v: number): this {
    this.reserve(4);
    this.view.setUint32(this.length, v, true);
    this.length += 4;
    return this;
  }

  u64(v: bigint): this {
    this.reserve(8);
    this.view.setBigUint64(this.length, v, true);
    this.length += 8;
    return this;
  }

  f64(v: number): this {
    this.reserve(8);
    this.view.setFloat64(this.length, v, true);
    this.length += 8;
    return this;
  }

  str(s: string): this {
    this.reserve(4 + s.length * 3);
    const { written } = ENCODER.encodeInto(s, this.buf.subarray(this.length + 4));
    this.view.setUint32(this.length, written, true);
    this.length += 4 + written;
    return this;
  }

  /** Binary bytes, length-prefixed like a string (a reader uses `bytes()`). */
  raw(data: Uint8Array): this {
    this.reserve(4 + data.length);
    this.view.setUint32(this.length, data.length, true);
    this.length += 4;
    this.buf.set(data, this.length);
    this.length += data.length;
    return this;
  }

  optStr(s: string | null | undefined): this {
    this.bool(s !== null && s !== undefined);
    if (s !== null && s !== undefined) this.str(s);
    return this;
  }

  optU64(v: bigint | null | undefined): this {
    this.bool(v !== null && v !== undefined);
    if (v !== null && v !== undefined) this.u64(v);
    return this;
  }
}

export class Reader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8(): number {
    return this.bytes[this.pos++]!;
  }

  bool(): boolean {
    return this.u8() !== 0;
  }

  u32(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  u64(): bigint {
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  f64(): number {
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  str(): string {
    const n = this.u32();
    const s = DECODER.decode(this.bytes.subarray(this.pos, this.pos + n));
    this.pos += n;
    return s;
  }

  /** Binary bytes written by `Writer.raw`: a length and that many bytes. */
  rawBytes(): Uint8Array {
    const n = this.u32();
    const out = this.bytes.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  optStr(): string | null {
    return this.bool() ? this.str() : null;
  }

  optU32(): number | null {
    return this.bool() ? this.u32() : null;
  }
}
