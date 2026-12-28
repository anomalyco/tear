import { SpanKind } from "../engine/atom.ts";
import { ChoiceSource, FilterRejectedError } from "../engine/source.ts";
import { type CharsetName, getCharsetDef, rankToCodePoint } from "./char-table.ts";
import { float64ToBits } from "./float64.ts";
import { Gen } from "./gen-core.ts";
import { drawBigIntRange } from "./primitives.ts";

export interface LengthOptions {
  minLength?: number;
  maxLength?: number;
  minLen?: number;
  maxLen?: number;
}

export function resolveBounds(opts: LengthOptions | undefined, defaultMax: number): [number, number] {
  const minLen = opts?.minLength ?? opts?.minLen ?? 0;
  // A minimum above the default cap raises the cap, so { minLength: 40 } needs no maxLength.
  const maxLen = opts?.maxLength ?? opts?.maxLen ?? Math.max(defaultMax, minLen);
  if (!Number.isInteger(minLen) || !Number.isInteger(maxLen) || minLen < 0 || minLen > maxLen) {
    throw new RangeError("Invalid collection length bounds [" + String(minLen) + ", " + String(maxLen) + "]");
  }
  return [minLen, maxLen];
}

/** One draw's ids for the values it compares by reference. They never reach a tape or report. */
export type RefIds = Map<unknown, number>;

/** Throws on anything but an `ArrayBuffer`, whichever realm it is from. */
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")!.get!;

/** A typed array's name, or `undefined` for a `DataView`, whichever realm it is from. */
const typedArrayName = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)!.get!;

/** A literal, `Object.create(null)` or a `node:vm` realm's literal, but not a class instance. */
function isPlainObject(val: object): boolean {
  const proto: unknown = Object.getPrototypeOf(val);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

export function canonicalValueKey(val: unknown, ids: RefIds): string {
  if (val === null) return "null";
  if (val === undefined) return "undefined";
  const t = typeof val;
  if (t === "boolean") return val ? "b:1" : "b:0";
  if (t === "bigint") return "bi:" + (val as bigint).toString();
  if (t === "string") return "s:" + JSON.stringify(val);
  if (t === "number") {
    const n = val as number;
    if (Number.isNaN(n)) return "f:NaN";
    if (n === 0) return "f:0";
    return "f:" + float64ToBits(n).toString(16);
  }
  const key = (v: unknown) => canonicalValueKey(v, ids);
  if (val instanceof Uint8Array) {
    let hex = "u8:";
    for (let i = 0; i < val.length; i++) {
      hex += val[i]!.toString(16).padStart(2, "0");
    }
    return hex;
  }
  if (Array.isArray(val)) {
    return "arr:[" + val.map(key).join(",") + "]";
  }
  if (val instanceof Set) {
    const parts = Array.from(val, key).sort();
    return "set:{" + parts.join(",") + "}";
  }
  if (val instanceof Map) {
    const parts = Array.from(val.entries(), ([k, v]) => key(k) + "=>" + key(v)).sort();
    return "map:{" + parts.join(",") + "}";
  }
  if (val instanceof Date) return "date:" + String(val.getTime());
  if (val instanceof URL) return "url:" + val.href;
  if (val instanceof RegExp) return "re:" + JSON.stringify(val.source) + ":" + val.flags;
  if (val instanceof Error) return "err:" + JSON.stringify(val.name) + ":" + JSON.stringify(val.message);
  if (ArrayBuffer.isView(val)) {
    if (typedArrayName.call(val) === undefined) {
      const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
      return "dv:" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    }
    const name = (val as unknown as { constructor: { name: string } }).constructor.name;
    return "ta:" + name + ":[" + Array.from(val as unknown as ArrayLike<unknown>, key).join(",") + "]";
  }
  if (t === "object" && isPlainObject(val as object)) {
    const rec = val as Record<PropertyKey, unknown>;
    const parts = Object.keys(rec).sort().map((k) => JSON.stringify(k) + ":" + key(rec[k]));
    const symbols = Object.getOwnPropertySymbols(rec).filter((s) => Object.prototype.propertyIsEnumerable.call(rec, s));
    parts.push(...symbols.map((s) => "[" + key(s) + "]:" + key(rec[s])).sort());
    return "obj:{" + parts.join(",") + "}";
  }
  if (t === "object") {
    try {
      // Not `instanceof`, because in Jest a buffer can come from another realm.
      arrayBufferByteLength.call(val);
      return "ab:" + key(new Uint8Array(val as ArrayBuffer));
    } catch {
      // Not an ArrayBuffer, or a detached one.
    }
  }
  if (!ids.has(val)) ids.set(val, ids.size);
  return "ref:" + String(ids.get(val));
}

export function drawCollectionElements<T>(
  src: ChoiceSource,
  minLen: number,
  maxLen: number,
  drawElem: (source: ChoiceSource) => T,
  uniqueKey?: (val: T, ids: RefIds) => string,
): T[] {
  if (!Number.isInteger(minLen) || !Number.isInteger(maxLen) || minLen < 0 || minLen > maxLen) {
    throw new RangeError("Invalid collection bounds [" + String(minLen) + ", " + String(maxLen) + "]");
  }
  const colSpan = src.beginSpan(SpanKind.Collection);
  try {
    let pCont = 0.0;
    let forceExtraOne = false;
    let capLen = maxLen;
    if (src.isExploring && minLen < maxLen) {
      const rng = src.rng!;
      if (src.biasEnabled) {
        const mode = rng.below(16n);
        if (mode === 0n) {
          pCont = 0.0;
        } else if (mode === 1n) {
          forceExtraOne = true;
        } else if (mode === 2n) {
          pCont = 0.95;
          capLen = Math.min(maxLen, minLen + 64);
        } else {
          const avg = Math.min(8, maxLen - minLen);
          pCont = avg / (avg + 1);
        }
      } else {
        const avg = Math.min(8, maxLen - minLen);
        pCont = avg / (avg + 1);
      }
    }

    const items: T[] = [];
    const seen = uniqueKey ? new Set<string>() : null;
    const refIds: RefIds | null = uniqueKey ? new Map() : null;
    let dupStreak = 0;

    while (items.length < maxLen) {
      const labelMark = src.labels.length;
      let val: T;
      if (items.length < minLen) {
        const elemSpan = src.beginSpan(SpanKind.Elem);
        try {
          src.drawAtom(1n, 0n);
          val = drawElem(src);
        } finally {
          src.endSpan(elemSpan);
        }
      } else if (src.isExploring) {
        const rng = src.rng!;
        let cont: bigint;
        if (forceExtraOne) {
          cont = items.length === minLen ? 1n : 0n;
        } else if (items.length >= capLen) {
          cont = 0n;
        } else {
          cont = rng.chance(pCont) ? 1n : 0n;
        }
        if (cont === 0n) {
          src.recordExploredAtom(0n, 2n, 0n);
          break;
        }
        const elemSpan = src.beginSpan(SpanKind.Elem);
        try {
          src.recordExploredAtom(1n, 2n, 0n);
          val = drawElem(src);
        } finally {
          src.endSpan(elemSpan);
        }
      } else {
        const elemStartAtom = src.atomCount;
        const elemSpanIdx = src.spanCount;
        const cont = src.drawAtom(2n, 0n);
        if (cont === 0n) {
          break;
        }
        const elemHandle = src.insertOpenSpanAt(elemSpanIdx, SpanKind.Elem, elemStartAtom);
        try {
          val = drawElem(src);
        } finally {
          src.endSpan(elemHandle);
        }
      }

      if (uniqueKey && seen && refIds) {
        const k = uniqueKey(val, refIds);
        if (seen.has(k)) {
          // A rejected duplicate's labels go with it, as a rejected filter attempt's do.
          src.labels.length = labelMark;
          dupStreak += 1;
          if (dupStreak >= 16) {
            if (items.length < minLen) {
              throw new FilterRejectedError("set/map uniqueness retries exhausted");
            }
            break;
          }
          continue;
        }
        seen.add(k);
        dupStreak = 0;
      }
      items.push(val);
    }

    return items;
  } finally {
    src.endSpan(colSpan);
  }
}

const BYTE_EDGES: readonly bigint[] = [0n, 255n, 1n, 127n, 128n];

export function drawBytes(src: ChoiceSource, minLen = 0, maxLen = 64): Uint8Array {
  const nums = drawCollectionElements(src, minLen, maxLen, (s) =>
    Number(drawBigIntRange(s, 0n, 255n, 0n, BYTE_EDGES)),
  );
  return Uint8Array.from(nums);
}

export function bytes(opts?: LengthOptions): Gen<Uint8Array> {
  const [minLen, maxLen] = resolveBounds(opts, 64);
  return new Gen<Uint8Array>((src) => drawBytes(src, minLen, maxLen));
}

export interface CharOptions {
  charset?: CharsetName;
}

/** Draws one Unicode scalar from `charset` (§4.5), the same draw and shrink target as a string's characters. */
export function drawChar(src: ChoiceSource, charset: CharsetName = "unicode"): string {
  const def = getCharsetDef(charset);
  const sizeBig = BigInt(def.total);
  const edges = def.edgeRanks;

  if (src.isExploring && src.biasEnabled && edges.length > 0) {
    const rng = src.rng!;
    if (rng.below(8n) === 0n) {
      const rk = edges[Number(rng.below(BigInt(edges.length)))]!;
      src.recordExploredAtom(rk, sizeBig, 0n);
      return String.fromCodePoint(rankToCodePoint(charset, Number(rk)));
    }
  }
  const rk = src.drawAtom(sizeBig, 0n);
  return String.fromCodePoint(rankToCodePoint(charset, Number(rk)));
}

export function char(opts?: CharOptions): Gen<string> {
  const charset = opts?.charset ?? "unicode";
  getCharsetDef(charset); // Eagerly validate charset
  return new Gen<string>((src) => drawChar(src, charset));
}

export interface StringOptions extends LengthOptions {
  charset?: CharsetName;
}

export function drawString(
  src: ChoiceSource,
  minLen = 0,
  maxLen = 64,
  charset: CharsetName = "unicode",
): string {
  return drawCollectionElements(src, minLen, maxLen, (s) => drawChar(s, charset)).join("");
}

export function string(opts?: StringOptions): Gen<string> {
  const [minLen, maxLen] = resolveBounds(opts, 64);
  const charset = opts?.charset ?? "unicode";
  getCharsetDef(charset); // Eagerly validate charset
  return new Gen<string>((src) => drawString(src, minLen, maxLen, charset));
}

/** Joins drawn `unit` strings; `minLength` / `maxLength` count units, as `gen.array` counts its elements. */
export function stringOf(unit: Gen<string>, opts?: LengthOptions): Gen<string> {
  const [minLen, maxLen] = resolveBounds(opts, 32);
  return new Gen<string>((src) =>
    drawCollectionElements(src, minLen, maxLen, (s) => unit.draw(s)).join(""),
  );
}

export function array<T>(elem: Gen<T>, opts?: LengthOptions): Gen<T[]> {
  const [minLen, maxLen] = resolveBounds(opts, 32);
  return new Gen<T[]>((src) => drawCollectionElements(src, minLen, maxLen, (s) => elem.draw(s)));
}

export function set<T>(elem: Gen<T>, opts?: LengthOptions): Gen<Set<T>> {
  const [minLen, maxLen] = resolveBounds(opts, 32);
  return new Gen<Set<T>>((src) => {
    const items = drawCollectionElements(src, minLen, maxLen, (s) => elem.draw(s), canonicalValueKey);
    return new Set(items);
  });
}

export interface UniqueArrayOptions<T> extends LengthOptions {
  by?: (val: T) => unknown;
}

/** An ordered array following §4.6 deduplication: later items with an already-seen key are dropped. */
export function uniqueArray<T>(elem: Gen<T>, opts?: UniqueArrayOptions<T>): Gen<T[]> {
  const [minLen, maxLen] = resolveBounds(opts, 32);
  const by = opts?.by;
  const key = (val: T, ids: RefIds) => canonicalValueKey(by ? by(val) : val, ids);
  return new Gen<T[]>((src) => drawCollectionElements(src, minLen, maxLen, (s) => elem.draw(s), key));
}

export function map<K, V>(keyGen: Gen<K>, valGen: Gen<V>, opts?: LengthOptions): Gen<Map<K, V>> {
  const [minLen, maxLen] = resolveBounds(opts, 32);
  return new Gen<Map<K, V>>((src) => {
    const pairs = drawCollectionElements(
      src,
      minLen,
      maxLen,
      (s): [K, V] => [keyGen.draw(s), valGen.draw(s)],
      ([k], ids) => canonicalValueKey(k, ids),
    );
    return new Map(pairs);
  });
}

/** An open-keyed object of drawn `string` keys, deduplicated the same way as `map`. */
export function dictionary<V>(keyGen: Gen<string>, valGen: Gen<V>, opts?: LengthOptions): Gen<Record<string, V>> {
  const [minLen, maxLen] = resolveBounds(opts, 32);
  return new Gen<Record<string, V>>((src) => {
    const pairs = drawCollectionElements(
      src,
      minLen,
      maxLen,
      (s): [string, V] => [keyGen.draw(s), valGen.draw(s)],
      ([k], ids) => canonicalValueKey(k, ids),
    );
    const out: Record<string, V> = {};
    for (const [k, v] of pairs) {
      // defineProperty keeps "__proto__" an ordinary own key instead of replacing the prototype.
      Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    return out;
  });
}
