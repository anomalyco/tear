import type { Body } from "../system/protocol.ts";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/** A message body from bytes: UTF-8 text when it decodes, else base64 `bytes`. */
export function bodyOf(bytes: Uint8Array): Body {
  try {
    return { text: decoder.decode(bytes) };
  } catch {
    return { bytes: Buffer.from(bytes).toString("base64") };
  }
}

/** A message body's bytes. */
export function bytesOf(body: Body): Uint8Array<ArrayBuffer> {
  if ("text" in body) return encoder.encode(body.text) as Uint8Array<ArrayBuffer>;
  return new Uint8Array(Buffer.from(body.bytes, "base64"));
}

/** The bytes of a buffer or a view on one. A detached one has none, as on Bun. */
export function bufferBytes(data: ArrayBufferLike | ArrayBufferView): Uint8Array {
  const view = ArrayBuffer.isView(data);
  if ((view ? data.buffer : data).byteLength === 0) return new Uint8Array(0);
  return view ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Statuses whose responses have no body. */
export const NULL_BODY = new Set([101, 103, 204, 205, 304]);
