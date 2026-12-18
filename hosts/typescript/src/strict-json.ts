/**
 * One strict JSON parser for the host protocol: syntax checked, values built once, and the
 * protocol's forbidden values rejected (duplicate keys, decoded `__proto__` keys, negative zero,
 * non-finite numbers, lone surrogates, and non-canonical integer lexemes at chosen paths).
 *
 * `StrictJsonError.syntax` is true for JSON that does not parse, and false for valid JSON holding
 * a value the protocol refuses (including lone surrogates, which JSON grammar allows as escapes
 * but tear's Unicode text does not).
 */

export class StrictJsonError extends Error {
  readonly syntax: boolean;

  constructor(message: string, syntax: boolean) {
    super(message);
    this.name = "StrictJsonError";
    this.syntax = syntax;
  }
}

export interface StrictJsonOptions {
  /** Maximum nesting depth of objects and arrays, counting the root container as 1. */
  readonly maxDepth?: number;
  /** JSON paths whose number must be a canonical nonnegative integer no larger than the bound. */
  readonly strictIntegers?: ReadonlyMap<string, number>;
}

/** Counts the maximum nesting depth of JSON objects and arrays, ignoring braces in strings. */
export function jsonDepth(text: string): number {
  let inString = false;
  let escaped = false;
  let depth = 0;
  let maxDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) {
      inString = true;
    } else if (c === 0x7b || c === 0x5b) {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    } else if (c === 0x7d || c === 0x5d) {
      depth = depth > 0 ? depth - 1 : 0;
    }
  }
  return maxDepth;
}

const STRICT_NONNEGATIVE_INTEGER = /^(?:0|[1-9][0-9]*)$/;

class StrictJsonParser {
  private readonly text: string;
  private readonly len: number;
  private readonly maxDepth: number;
  private readonly strictIntegers: ReadonlyMap<string, number> | undefined;
  private pos = 0;

  constructor(text: string, options: StrictJsonOptions) {
    this.text = text;
    this.len = text.length;
    this.maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;
    this.strictIntegers = options.strictIntegers;
  }

  private syntax(message: string): never {
    throw new StrictJsonError(message, true);
  }

  private reject(message: string): never {
    throw new StrictJsonError(message, false);
  }

  private invalidUnicode(message: string): never {
    this.reject("invalid JSON string: " + message);
  }

  private skipWhitespace(): void {
    const text = this.text;
    const len = this.len;
    while (this.pos < len) {
      const c = text.charCodeAt(this.pos);
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
      this.pos += 1;
    }
  }

  private hexDigit(c: number): number {
    if (c >= 0x30 && c <= 0x39) return c - 0x30;
    if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
    if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
    return this.syntax("invalid JSON unicode escape");
  }

  private readHex4(): number {
    if (this.pos + 4 > this.len) this.syntax("invalid JSON unicode escape");
    const text = this.text;
    const start = this.pos;
    this.pos += 4;
    return (
      (this.hexDigit(text.charCodeAt(start)) << 12) |
      (this.hexDigit(text.charCodeAt(start + 1)) << 8) |
      (this.hexDigit(text.charCodeAt(start + 2)) << 4) |
      this.hexDigit(text.charCodeAt(start + 3))
    );
  }

  private scanString(): string {
    const text = this.text;
    const len = this.len;
    if (this.pos >= len || text.charCodeAt(this.pos) !== 0x22) {
      this.syntax("expected JSON string");
    }
    this.pos += 1;
    const start = this.pos;
    let escaped = false;
    while (this.pos < len) {
      const c = text.charCodeAt(this.pos);
      if (c === 0x22) {
        const end = this.pos;
        this.pos += 1;
        return escaped ? this.decodeString(start, end) : text.slice(start, end);
      }
      if (c === 0x5c) {
        escaped = true;
        this.pos += 1;
        if (this.pos >= len) this.syntax("unterminated JSON string escape");
        const esc = text.charCodeAt(this.pos);
        this.pos += 1;
        if (esc === 0x22 || esc === 0x5c || esc === 0x2f || esc === 0x62 || esc === 0x66 || esc === 0x6e || esc === 0x72 || esc === 0x74) {
          continue;
        }
        if (esc !== 0x75) this.syntax("invalid JSON string escape");
        const code = this.readHex4();
        if (code >= 0xd800 && code <= 0xdbff) {
          if (this.pos + 1 >= len || text.charCodeAt(this.pos) !== 0x5c || text.charCodeAt(this.pos + 1) !== 0x75) {
            this.invalidUnicode("lone leading surrogate");
          }
          this.pos += 2;
          const low = this.readHex4();
          if (low < 0xdc00 || low > 0xdfff) this.invalidUnicode("invalid trailing surrogate");
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          this.invalidUnicode("lone trailing surrogate");
        }
        continue;
      }
      if (c < 0x20) this.syntax("unescaped control character in JSON string");
      if (c >= 0xd800 && c <= 0xdbff) {
        const next = this.pos + 1 < len ? text.charCodeAt(this.pos + 1) : -1;
        if (next < 0xdc00 || next > 0xdfff) this.invalidUnicode("lone leading surrogate");
        this.pos += 2;
        continue;
      }
      if (c >= 0xdc00 && c <= 0xdfff) this.invalidUnicode("lone trailing surrogate");
      this.pos += 1;
    }
    return this.syntax("unterminated JSON string");
  }

  private decodeString(start: number, end: number): string {
    const text = this.text;
    let out = "";
    let i = start;
    let segmentStart = start;
    while (i < end) {
      if (text.charCodeAt(i) !== 0x5c) {
        i += 1;
        continue;
      }
      if (segmentStart < i) out += text.slice(segmentStart, i);
      const esc = text.charCodeAt(i + 1);
      i += 2;
      if (esc === 0x75) {
        const code =
          (this.hexDigit(text.charCodeAt(i)) << 12) |
          (this.hexDigit(text.charCodeAt(i + 1)) << 8) |
          (this.hexDigit(text.charCodeAt(i + 2)) << 4) |
          this.hexDigit(text.charCodeAt(i + 3));
        out += String.fromCharCode(code);
        i += 4;
      } else if (esc === 0x22) out += '"';
      else if (esc === 0x5c) out += "\\";
      else if (esc === 0x2f) out += "/";
      else if (esc === 0x62) out += "\b";
      else if (esc === 0x66) out += "\f";
      else if (esc === 0x6e) out += "\n";
      else if (esc === 0x72) out += "\r";
      else out += "\t";
      segmentStart = i;
    }
    if (segmentStart < end) out += text.slice(segmentStart, end);
    return out;
  }

  private scanNumber(path: string): number {
    const text = this.text;
    const len = this.len;
    const start = this.pos;
    let negative = false;
    let allZero = true;
    if (text.charCodeAt(this.pos) === 0x2d) {
      negative = true;
      this.pos += 1;
    }
    const first = this.pos < len ? text.charCodeAt(this.pos) : -1;
    if (first === 0x30) {
      this.pos += 1;
      const next = this.pos < len ? text.charCodeAt(this.pos) : -1;
      if (next >= 0x30 && next <= 0x39) this.syntax("leading zero in JSON number");
    } else if (first >= 0x31 && first <= 0x39) {
      allZero = false;
      this.pos += 1;
      while (this.pos < len) {
        const c = text.charCodeAt(this.pos);
        if (c < 0x30 || c > 0x39) break;
        this.pos += 1;
      }
    } else {
      this.syntax("expected digit in JSON number");
    }
    if (this.pos < len && text.charCodeAt(this.pos) === 0x2e) {
      this.pos += 1;
      const fracStart = this.pos;
      while (this.pos < len) {
        const c = text.charCodeAt(this.pos);
        if (c < 0x30 || c > 0x39) break;
        if (c !== 0x30) allZero = false;
        this.pos += 1;
      }
      if (this.pos === fracStart) this.syntax("expected digit after decimal point");
    }
    if (this.pos < len) {
      const exp = text.charCodeAt(this.pos);
      if (exp === 0x65 || exp === 0x45) {
        this.pos += 1;
        if (this.pos < len) {
          const sign = text.charCodeAt(this.pos);
          if (sign === 0x2b || sign === 0x2d) this.pos += 1;
        }
        const expStart = this.pos;
        while (this.pos < len) {
          const c = text.charCodeAt(this.pos);
          if (c < 0x30 || c > 0x39) break;
          this.pos += 1;
        }
        if (this.pos === expStart) this.syntax("expected digit in exponent");
      }
    }
    const raw = text.slice(start, this.pos);
    if (negative && allZero) this.reject(`${path}: negative zero (-0) is not preserved across JSON`);
    const value = Number(raw);
    if (!Number.isFinite(value)) this.reject(`${path}: non-finite number is not valid protocol JSON`);
    if (Object.is(value, -0)) this.reject(`${path}: negative zero (-0) is not preserved across JSON`);
    const max = this.strictIntegers?.get(path);
    if (max !== undefined && (!STRICT_NONNEGATIVE_INTEGER.test(raw) || value > max)) {
      this.reject(`${path}: expected a nonnegative integer number`);
    }
    return value;
  }

  private scanObject(path: string, depth: number): Record<string, unknown> {
    if (depth > this.maxDepth) this.reject(`frame too deep: nesting exceeds limit ${this.maxDepth}`);
    this.pos += 1;
    this.skipWhitespace();
    const out: Record<string, unknown> = {};
    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x7d) {
      this.pos += 1;
      return out;
    }
    const seen = new Set<string>();
    for (;;) {
      this.skipWhitespace();
      const key = this.scanString();
      const keyPath = path + "." + key;
      if (seen.has(key)) this.reject(`${keyPath}: duplicate JSON object key`);
      if (key === "__proto__") this.reject(`${keyPath}: '__proto__' key is forbidden in protocol values`);
      seen.add(key);
      this.skipWhitespace();
      if (this.pos >= this.len || this.text.charCodeAt(this.pos) !== 0x3a) {
        this.syntax("expected ':' in JSON object");
      }
      this.pos += 1;
      out[key] = this.scanValue(keyPath, depth);
      this.skipWhitespace();
      if (this.pos >= this.len) this.syntax("unterminated JSON object");
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x2c) {
        this.pos += 1;
        continue;
      }
      if (c === 0x7d) {
        this.pos += 1;
        return out;
      }
      this.syntax("expected ',' or '}' in JSON object");
    }
  }

  private scanArray(path: string, depth: number): unknown[] {
    if (depth > this.maxDepth) this.reject(`frame too deep: nesting exceeds limit ${this.maxDepth}`);
    this.pos += 1;
    this.skipWhitespace();
    const out: unknown[] = [];
    if (this.pos < this.len && this.text.charCodeAt(this.pos) === 0x5d) {
      this.pos += 1;
      return out;
    }
    let index = 0;
    for (;;) {
      out.push(this.scanValue(path + "[" + index + "]", depth));
      index += 1;
      this.skipWhitespace();
      if (this.pos >= this.len) this.syntax("unterminated JSON array");
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x2c) {
        this.pos += 1;
        continue;
      }
      if (c === 0x5d) {
        this.pos += 1;
        return out;
      }
      this.syntax("expected ',' or ']' in JSON array");
    }
  }

  private scanValue(path: string, depth: number): unknown {
    this.skipWhitespace();
    if (this.pos >= this.len) this.syntax("unexpected end of JSON value");
    const c = this.text.charCodeAt(this.pos);
    if (c === 0x7b) return this.scanObject(path, depth + 1);
    if (c === 0x5b) return this.scanArray(path, depth + 1);
    if (c === 0x22) return this.scanString();
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return this.scanNumber(path);
    if (c === 0x74 && this.text.startsWith("true", this.pos)) {
      this.pos += 4;
      return true;
    }
    if (c === 0x66 && this.text.startsWith("false", this.pos)) {
      this.pos += 5;
      return false;
    }
    if (c === 0x6e && this.text.startsWith("null", this.pos)) {
      this.pos += 4;
      return null;
    }
    this.syntax("invalid JSON value");
  }

  parse(): unknown {
    this.skipWhitespace();
    const value = this.scanValue("$", 0);
    this.skipWhitespace();
    if (this.pos !== this.len) this.syntax("trailing characters after JSON value");
    return value;
  }
}

/** Parses `text` strictly, returning its value or throwing {@link StrictJsonError}. */
export function parseStrictJson(text: string, options: StrictJsonOptions = {}): unknown {
  return new StrictJsonParser(text, options).parse();
}
