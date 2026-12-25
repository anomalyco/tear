import { parseStrictJson } from "../strict-json.ts";

/**
 * A request body as an `OpenCall.body`, mirroring
 * `crates/tear-protocol/src/wire.rs::decode_open_call_body`: `null` when empty, the parsed JSON
 * value when the content type says JSON and it is JSON the protocol allows, the UTF-8 string when
 * it is valid text, and `{ bytes: "<base64>" }` otherwise.
 *
 * JSON with newlines comes back parsed, so it compacts when written and can never split an NDJSON
 * frame. JSON that parses but the protocol forbids (duplicate object keys, a `__proto__` key,
 * `-0`, a non-finite number, or a lone-surrogate string or key) comes through as its UTF-8 string
 * rather than a value the protocol codec would refuse, so one rule holds for both the Rust and
 * TypeScript hosts.
 */
export function decodeOpenCallBody(contentType: string, bytes: Uint8Array): unknown {
  if (bytes.length === 0) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { bytes: Buffer.from(bytes).toString("base64") };
  }
  if (contentType.toLowerCase().includes("json")) {
    try {
      return parseStrictJson(text);
    } catch {
      // Not JSON, or a value the protocol forbids: keep the UTF-8 text instead.
    }
  }
  return text;
}
