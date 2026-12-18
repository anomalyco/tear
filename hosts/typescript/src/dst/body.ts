/**
 * A request body as an `OpenCall.body`, mirroring
 * `crates/tear-protocol/src/wire.rs::decode_open_call_body`: `null` when empty, the parsed JSON
 * value when the content type says JSON and it is JSON the protocol allows, the UTF-8 string when
 * it is valid text, and `{ bytes: "<base64>" }` otherwise.
 *
 * JSON with newlines comes back parsed, so it compacts when written and can never split an NDJSON
 * frame. JSON that parses but the protocol forbids — duplicate object keys, a `__proto__` key,
 * `-0`, a non-finite number, or a lone-surrogate string or key — comes through as its UTF-8 string
 * rather than a value the protocol codec would refuse, so one rule holds for both the Rust and
 * TypeScript hosts.
 */
export function decodeOpenCallBody(contentType: string, bytes: Uint8Array): unknown {
  if (bytes.length === 0) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { bytes: Buffer.from(bytes).toString("base64") };
  }
  if (contentType.toLowerCase().includes("json")) {
    const parsed = parseProtocolJson(text);
    if (parsed !== null) return parsed.value;
  }
  return text;
}

const isWellFormed = (s: string): boolean => (s as string & { isWellFormed(): boolean }).isWellFormed();

/**
 * The parsed value of `text` when it is one JSON value the protocol allows, or `null` when it is
 * not JSON or is forbidden: a duplicate object key anywhere, a `__proto__` key, `-0`/a non-finite
 * number, or a lone-surrogate string or key. Matches `tear-protocol`'s `validate_raw_json`
 * (including `1e999`, which JavaScript parses as `Infinity`).
 */
function parseProtocolJson(text: string): { value: unknown } | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const n = text.length;
  let i = 0;
  const skipWhitespace = (): void => {
    while (i < n && " \t\r\n".includes(text[i]!)) i++;
  };
  const scanString = (): string | null => {
    const start = i;
    i += 1; // the opening quote
    while (i < n) {
      const c = text[i++]!;
      if (c === "\\") i += 1;
      else if (c === '"') break;
    }
    const decoded = JSON.parse(text.slice(start, i)) as string;
    return isWellFormed(decoded) ? decoded : null;
  };
  const scanValue = (): boolean => {
    skipWhitespace();
    const c = text[i];
    if (c === "{") {
      i += 1;
      skipWhitespace();
      const seen = new Set<string>();
      if (text[i] === "}") {
        i += 1;
        return true;
      }
      for (;;) {
        skipWhitespace();
        const key = scanString();
        if (key === null || key === "__proto__" || seen.has(key)) return false;
        seen.add(key);
        skipWhitespace();
        if (text[i] !== ":") return false;
        i += 1;
        if (!scanValue()) return false;
        skipWhitespace();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "}") {
          i += 1;
          return true;
        }
        return false;
      }
    }
    if (c === "[") {
      i += 1;
      skipWhitespace();
      if (text[i] === "]") {
        i += 1;
        return true;
      }
      for (;;) {
        if (!scanValue()) return false;
        skipWhitespace();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "]") {
          i += 1;
          return true;
        }
        return false;
      }
    }
    if (c === '"') {
      return scanString() !== null;
    }
    const start = i;
    while (i < n && !",}] \t\r\n".includes(text[i]!)) i++;
    const token = text.slice(start, i);
    if (token === "true" || token === "false" || token === "null") return true;
    const number = Number(token);
    return Number.isFinite(number) && !Object.is(number, -0);
  };
  const allowed = scanValue();
  skipWhitespace();
  return allowed && i === n ? { value } : null;
}
