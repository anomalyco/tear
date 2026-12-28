import { raw, stashInternal } from "./raw.ts";
import { syncBuiltinESMExports } from "./runtime-state.ts";
import { isRing1Active } from "./tear-shm.ts";
import type { EscapeKind, TimeHandler } from "./hooks.ts";

type AnyFn = (...args: unknown[]) => unknown;

interface CapturedIntlApi {
  readonly ctor: Function;
  readonly proto: object;
  readonly statics: Record<string, PropertyDescriptor>;
  readonly descriptors: Record<string, PropertyDescriptor>;
}

interface CapturedTemporalCtor {
  readonly ctor: Function;
  readonly proto: object;
  readonly statics: Record<string, PropertyDescriptor>;
}

interface CapturedTemporal {
  readonly object: Record<string, unknown>;
  readonly ctors: Record<string, CapturedTemporalCtor>;
  readonly now?: { readonly object: object; readonly descriptors: Record<string, PropertyDescriptor> };
}

interface TemporalBrandGetters {
  instantEpoch?: (this: unknown) => unknown;
  zdtEpoch?: (this: unknown) => unknown;
  zdtZoneId?: (this: unknown) => unknown;
  plainDateCalendar?: (this: unknown) => unknown;
  plainDateTimeCalendar?: (this: unknown) => unknown;
  plainTimeHour?: (this: unknown) => unknown;
  zdtCalendar?: (this: unknown) => unknown;
  plainYearMonthCalendar?: (this: unknown) => unknown;
  plainMonthDayCalendar?: (this: unknown) => unknown;
  durationYears?: (this: unknown) => unknown;
}

function captureIntlWatchIntrinsics() {
  const rawReflectApply = Reflect.apply;
  const rawReflectConstruct = Reflect.construct;
  const rawReflectSet = Reflect.set;
  const rawReflectDefineProperty = Reflect.defineProperty;
  const rawReflectDeleteProperty = Reflect.deleteProperty;
  const rawObjectSetPrototypeOf = Object.setPrototypeOf;
  const rawObjectCreate = Object.create;
  const rawObjectGetPrototypeOf = Object.getPrototypeOf;
  const rawObjectPrototype = Object.prototype;
  const rawWeakMap = WeakMap;
  const rawWeakMapGet = rawWeakMap.prototype.get;
  const rawWeakMapSet = rawWeakMap.prototype.set;
  const rawWeakMapDelete = rawWeakMap.prototype.delete;
  const rawObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const rawObjectGetOwnPropertyNames = Object.getOwnPropertyNames;
  const rawObjectDefineProperty = Object.defineProperty;
  const rawObjectKeys = Object.keys;
  const rawArrayIsArray = Array.isArray;
  const rawProcessEnv = process.env;
  const rawProxy = Proxy;
  const rawBigInt = BigInt;
  const rawBoolean = Boolean;
  const rawNumberIsFinite = Number.isFinite;
  const rawMathFloor = Math.floor;
  const rawMathMin = Math.min;
  const rawStringToLowerCase = String.prototype.toLowerCase;
  const rawSymbolToPrimitive = Symbol.toPrimitive;
  const rawProcess = process;
  const rawPlatform = process.platform;
  const rawDate = raw.Date;
  const rawDatePrototype = rawDate.prototype;
  const rawDateUTC = rawDate.UTC.bind(rawDate);
  rawObjectDefineProperty(rawDateUTC, "name", { value: "UTC", configurable: true });
  const rawDateParse = rawDate.parse.bind(rawDate);
  const rawDateProtoMethods = rawObjectCreate(null) as Record<string, AnyFn>;
  for (const name of rawObjectGetOwnPropertyNames(rawDatePrototype)) {
    const desc = rawObjectGetOwnPropertyDescriptor(rawDatePrototype, name);
    if (desc !== undefined && typeof desc.value === "function") rawDateProtoMethods[name] = desc.value;
  }
  const rawDateGetTime = rawDateProtoMethods["getTime"]!;
  const isWin32 = rawPlatform === "win32";

  const ownDescriptors = (
    target: object,
    skip: readonly string[] = [],
  ): Record<string, PropertyDescriptor> => {
    const out = rawObjectCreate(null) as Record<string, PropertyDescriptor>;
    for (const name of rawObjectGetOwnPropertyNames(target)) {
      if (skip.includes(name)) continue;
      const desc = rawObjectGetOwnPropertyDescriptor(target, name);
      if (desc !== undefined) out[name] = desc;
    }
    return out;
  };

  const rawIntlObject = typeof Intl !== "undefined" ? (Intl as unknown as Record<string, unknown>) : undefined;
  const rawIntlApis = rawObjectCreate(null) as Record<string, CapturedIntlApi>;
  const rawIntlProtoDescriptors = new rawWeakMap<object, Record<string, PropertyDescriptor>>();
  if (rawIntlObject !== undefined) {
    for (const name of ["DateTimeFormat", "RelativeTimeFormat", "DisplayNames", "DurationFormat"]) {
      const ctor = rawIntlObject[name];
      if (typeof ctor !== "function") continue;
      const proto = (ctor as unknown as { prototype?: object }).prototype;
      if (proto === undefined) continue;
      const descriptors = ownDescriptors(proto, ["constructor"]);
      rawIntlApis[name] = {
        ctor: ctor as Function,
        proto,
        statics: ownDescriptors(ctor as object, ["length", "name", "prototype"]),
        descriptors,
      };
      rawIntlProtoDescriptors.set(proto, descriptors);
    }
  }

  const rawTemporalMemberDescriptors = new rawWeakMap<object, Record<string, PropertyDescriptor>>();
  const rawTemporal: CapturedTemporal | undefined = (() => {
    const object = (globalThis as { Temporal?: unknown }).Temporal;
    if (typeof object !== "object" || object === null) return undefined;
    const obj = object as Record<string, unknown>;
    const ctors = rawObjectCreate(null) as CapturedTemporal["ctors"];
    for (const name of ["Instant", "PlainDateTime", "PlainDate", "PlainTime", "PlainYearMonth", "PlainMonthDay", "ZonedDateTime", "Duration"]) {
      const ctor = obj[name];
      if (typeof ctor !== "function") continue;
      const proto = (ctor as unknown as { prototype?: object }).prototype;
      if (proto === undefined) continue;
      const descriptors = ownDescriptors(proto, ["constructor"]);
      const statics = ownDescriptors(ctor as object, ["length", "name", "prototype"]);
      ctors[name] = { ctor: ctor as Function, proto, statics };
      rawTemporalMemberDescriptors.set(proto, descriptors);
      rawTemporalMemberDescriptors.set(ctor as object, statics);
    }
    const now = obj["Now"];
    const nowCapture =
      typeof now === "object" && now !== null
        ? { object: now, descriptors: ownDescriptors(now) }
        : undefined;
    if (nowCapture !== undefined) rawTemporalMemberDescriptors.set(nowCapture.object, nowCapture.descriptors);
    return { object: obj, ctors, now: nowCapture };
  })();

  const captureTemporalBrand = (
    Temporal: Record<string, { prototype?: object }> | undefined,
  ): TemporalBrandGetters => {
    const getter = (ctorName: string, prop: string) => {
      const proto = Temporal?.[ctorName]?.prototype;
      if (proto === undefined) return undefined;
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      const fn = desc?.get;
      return typeof fn === "function" ? (fn as (this: unknown) => unknown) : undefined;
    };
    const out = rawObjectCreate(null) as TemporalBrandGetters;
    try {
      out.instantEpoch = getter("Instant", "epochNanoseconds");
      out.zdtEpoch = getter("ZonedDateTime", "epochNanoseconds");
      out.zdtZoneId = getter("ZonedDateTime", "timeZoneId");
      out.plainDateCalendar = getter("PlainDate", "calendarId");
      out.plainDateTimeCalendar = getter("PlainDateTime", "calendarId");
      out.plainTimeHour = getter("PlainTime", "hour");
      out.zdtCalendar = getter("ZonedDateTime", "calendarId");
      out.plainYearMonthCalendar = getter("PlainYearMonth", "calendarId");
      out.plainMonthDayCalendar = getter("PlainMonthDay", "calendarId");
      out.durationYears = getter("Duration", "years");
    } catch {
      // Keep whatever was captured before the failure.
    }
    return out;
  };
  const rawTemporalBrand = captureTemporalBrand(
    (globalThis as { Temporal?: Record<string, { prototype?: object }> }).Temporal,
  );
  const rawTemporalBrandByProto = new rawWeakMap<object, (this: unknown) => unknown>();
  for (const [ctorName, getter] of [
    ["Instant", rawTemporalBrand.instantEpoch],
    ["ZonedDateTime", rawTemporalBrand.zdtEpoch],
    ["PlainDate", rawTemporalBrand.plainDateCalendar],
    ["PlainDateTime", rawTemporalBrand.plainDateTimeCalendar],
    ["PlainTime", rawTemporalBrand.plainTimeHour],
    ["PlainYearMonth", rawTemporalBrand.plainYearMonthCalendar],
    ["PlainMonthDay", rawTemporalBrand.plainMonthDayCalendar],
    ["Duration", rawTemporalBrand.durationYears],
  ] as const) {
    const proto = rawTemporal?.ctors[ctorName]?.proto;
    if (proto !== undefined && getter !== undefined) {
      rawReflectApply(rawWeakMapSet, rawTemporalBrandByProto, [proto, getter]);
    }
  }

  const rawIntlLocaleToString = (() => {
    try {
      const locale = (Intl as unknown as { Locale?: { prototype?: object } }).Locale;
      const proto = locale?.prototype;
      if (proto === undefined) return undefined;
      const desc = Object.getOwnPropertyDescriptor(proto, "toString");
      const fn = desc?.get ?? desc?.value;
      return typeof fn === "function" ? (fn as (this: unknown) => unknown) : undefined;
    } catch {
      return undefined;
    }
  })();

  return {
    rawReflectApply,
    rawReflectConstruct,
    rawReflectSet,
    rawReflectDefineProperty,
    rawReflectDeleteProperty,
    rawObjectSetPrototypeOf,
    rawObjectCreate,
    rawObjectGetPrototypeOf,
    rawObjectPrototype,
    rawWeakMap,
    rawWeakMapGet,
    rawWeakMapSet,
    rawWeakMapDelete,
    rawObjectGetOwnPropertyDescriptor,
    rawObjectGetOwnPropertyNames,
    rawObjectDefineProperty,
    rawObjectKeys,
    rawArrayIsArray,
    rawProcessEnv,
    rawProxy,
    rawBigInt,
    rawBoolean,
    rawNumberIsFinite,
    rawMathFloor,
    rawMathMin,
    rawStringToLowerCase,
    rawSymbolToPrimitive,
    rawProcess,
    rawPlatform,
    rawDate,
    rawDatePrototype,
    rawDateUTC,
    rawDateParse,
    rawDateProtoMethods,
    rawDateGetTime,
    isWin32,
    rawIntlObject,
    rawIntlApis,
    rawIntlProtoDescriptors,
    rawTemporalMemberDescriptors,
    rawTemporal,
    rawTemporalBrand,
    rawTemporalBrandByProto,
    rawIntlLocaleToString,
  };
}

const captured = stashInternal("system/intl-watch", captureIntlWatchIntrinsics);
const {
  rawReflectApply,
  rawReflectConstruct,
  rawReflectSet,
  rawReflectDefineProperty,
  rawReflectDeleteProperty,
  rawObjectSetPrototypeOf,
  rawObjectCreate,
  rawObjectGetPrototypeOf,
  rawObjectPrototype,
  rawWeakMap,
  rawWeakMapGet,
  rawWeakMapSet,
  rawWeakMapDelete,
  rawObjectGetOwnPropertyDescriptor,
  rawObjectGetOwnPropertyNames,
  rawObjectDefineProperty,
  rawObjectKeys,
  rawArrayIsArray,
  rawProcessEnv,
  rawProxy,
  rawBigInt,
  rawBoolean,
  rawNumberIsFinite,
  rawMathFloor,
  rawMathMin,
  rawStringToLowerCase,
  rawSymbolToPrimitive,
  rawProcess,
  rawPlatform,
  rawDate,
  rawDatePrototype,
  rawDateUTC,
  rawDateParse,
  rawDateProtoMethods,
  rawDateGetTime,
  isWin32,
  rawIntlObject,
  rawIntlApis,
  rawIntlProtoDescriptors,
  rawTemporalMemberDescriptors,
  rawTemporal,
  rawTemporalBrand,
  rawTemporalBrandByProto,
  rawIntlLocaleToString,
} = captured;

export { rawReflectApply, rawWeakMapDelete, rawWeakMapGet, rawWeakMapSet };

const newArgList = (): unknown[] => {
  const out = rawObjectCreate(null) as Record<string, unknown> & { length: number };
  rawReflectDefineProperty(out, "length", { value: 0, writable: true, enumerable: false, configurable: true });
  return out as unknown as unknown[];
};
const argListPush = (list: unknown[], value: unknown): void => {
  const out = list as unknown as Record<string, unknown> & { length: number };
  const index = out.length;
  rawReflectDefineProperty(out, index, { value, writable: true, enumerable: true, configurable: true });
  rawReflectDefineProperty(out, "length", { value: index + 1, writable: true, enumerable: false, configurable: true });
};
const arraySlice = <T>(arr: T[]): T[] => {
  const out = newArgList();
  const len = arr.length;
  for (let i = 0; i < len; i++) rawReflectDefineProperty(out, i, { value: arr[i], writable: true, enumerable: true, configurable: true });
  rawReflectDefineProperty(out, "length", { value: len, writable: true, enumerable: false, configurable: true });
  return out as T[];
};
const objectKeys = (obj: object): string[] => rawReflectApply(rawObjectKeys, undefined, [obj]) as string[];
const isArray = (value: unknown): value is unknown[] => rawReflectApply(rawArrayIsArray, undefined, [value]) as boolean;
const rawApply = (fn: AnyFn, thisArg: unknown, args: unknown[]) => rawReflectApply(fn, thisArg, args);
const setFnMeta = (fn: AnyFn, name: string, length: number) => {
  rawReflectDefineProperty(fn, "name", { value: name, configurable: true });
  rawReflectDefineProperty(fn, "length", { value: length, configurable: true });
};

/** Abstract ToString without `String`'s Symbol exception, so symbols throw as the spec does. */
function toStr(value: unknown): string {
  return `${value as string}`;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

function temporalStringField(value: unknown, name: string): string {
  if (typeof value === "string") return value;
  if (!isObjectLike(value)) throw new TypeError(`${name} must be a string`);
  const exotic = (value as Record<PropertyKey, unknown>)[rawSymbolToPrimitive];
  let primitive: unknown;
  if (exotic !== undefined && exotic !== null) {
    if (typeof exotic !== "function") throw new TypeError("Symbol.toPrimitive is not a function");
    primitive = rawReflectApply(exotic, value, ["string"]);
  } else {
    let gotPrimitive = false;
    const toString = (value as Record<string, unknown>)["toString"];
    if (typeof toString === "function") {
      primitive = rawReflectApply(toString, value, []);
      gotPrimitive = true;
    }
    if (!gotPrimitive || isObjectLike(primitive)) {
      const valueOf = (value as Record<string, unknown>)["valueOf"];
      if (typeof valueOf === "function") {
        primitive = rawReflectApply(valueOf, value, []);
        gotPrimitive = true;
      }
    }
    if (!gotPrimitive || isObjectLike(primitive)) throw new TypeError("Cannot convert object to primitive value");
  }
  if (typeof primitive === "string") return primitive;
  throw new TypeError(`${name} must be a string`);
}

function temporalUnitOption(value: unknown, allowAuto: boolean): string {
  const unit = toStr(value);
  if (allowAuto && unit === "auto") return unit;
  switch (unit) {
    case "year":
    case "years":
    case "month":
    case "months":
    case "week":
    case "weeks":
    case "day":
    case "days":
    case "hour":
    case "hours":
    case "minute":
    case "minutes":
    case "second":
    case "seconds":
    case "millisecond":
    case "milliseconds":
    case "microsecond":
    case "microseconds":
    case "nanosecond":
    case "nanoseconds":
      return unit;
    default:
      throw new RangeError("invalid Temporal unit");
  }
}

function temporalRoundingModeOption(value: unknown): string {
  const mode = toStr(value);
  switch (mode) {
    case "ceil":
    case "floor":
    case "expand":
    case "trunc":
    case "halfCeil":
    case "halfFloor":
    case "halfExpand":
    case "halfTrunc":
    case "halfEven":
      return mode;
    default:
      throw new RangeError("invalid roundingMode");
  }
}

function temporalRoundingIncrementOption(value: unknown): number {
  const increment = +(value as number);
  if (!rawNumberIsFinite(increment)) throw new RangeError("roundingIncrement must be finite");
  const truncated = increment < 0 ? -rawMathFloor(-increment) : rawMathFloor(increment);
  if (truncated < 1 || truncated > 1000000000) {
    throw new RangeError("roundingIncrement must be in the range 1 to 1e9");
  }
  return increment;
}

function hasTemporalBrand(value: unknown, getter: ((this: unknown) => unknown) | undefined): boolean {
  if (getter === undefined || !isObjectLike(value)) return false;
  try {
    rawReflectApply(getter, value, []);
    return true;
  } catch {
    return false;
  }
}

/** Whether `calendarOf`, a type's native `calendarId` getter, says `value` is ISO; `false` if it refuses `value`. */
function isIsoCalendar(value: unknown, calendarOf: ((this: unknown) => unknown) | undefined): boolean {
  if (calendarOf === undefined) return false;
  try {
    return rawReflectApply(calendarOf, value, []) === "iso8601";
  } catch {
    return false;
  }
}

function temporalZoneIdOf(value: unknown): string | undefined {
  const getter = rawTemporalBrand.zdtZoneId;
  if (getter === undefined || !isObjectLike(value)) return undefined;
  try {
    const zone = rawReflectApply(getter, value, []);
    return typeof zone === "string" ? zone : undefined;
  } catch {
    return undefined;
  }
}

function temporalTimeZoneOption(value: unknown): string {
  if (typeof value === "string") return value;
  if (hasTemporalBrand(value, rawTemporalBrand.zdtEpoch)) {
    return temporalZoneIdOf(value) ?? toStr(value);
  }
  throw new TypeError("Time zone must be a string or ZonedDateTime");
}

function isBrandedPlainTime(value: unknown): boolean {
  return hasTemporalBrand(value, rawTemporalBrand.plainTimeHour);
}

function isBrandedDuration(value: unknown): boolean {
  return hasTemporalBrand(value, rawTemporalBrand.durationYears);
}

function isTimeCarryingTemporal(value: unknown): boolean {
  return (
    hasTemporalBrand(value, rawTemporalBrand.plainTimeHour) ||
    hasTemporalBrand(value, rawTemporalBrand.plainDateTimeCalendar) ||
    hasTemporalBrand(value, rawTemporalBrand.zdtEpoch)
  );
}


function strictCalendarValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (isObjectLike(value)) {
    const getters = [
      rawTemporalBrand.plainDateCalendar,
      rawTemporalBrand.plainDateTimeCalendar,
      rawTemporalBrand.zdtCalendar,
      rawTemporalBrand.plainYearMonthCalendar,
      rawTemporalBrand.plainMonthDayCalendar,
    ];
    for (let i = 0; i < getters.length; i++) {
      const getter = getters[i];
      if (getter === undefined) continue;
      try {
        const calendar = rawReflectApply(getter, value, []);
        if (typeof calendar === "string") return calendar;
      } catch {
        // Not this Temporal type.
      }
    }
  }
  throw new TypeError("calendar must be a string or Temporal object");
}

function dateCtorArg(value: unknown): unknown {
  if (!isObjectLike(value)) return value;
  try {
    return rawReflectApply(rawDateGetTime, value, []);
  } catch {
    // Not a real Date (an object inheriting Date.prototype), so use ToPrimitive below.
  }
  const exotic = (value as Record<PropertyKey, unknown>)[rawSymbolToPrimitive];
  if (exotic !== undefined && exotic !== null) {
    if (typeof exotic !== "function") throw new TypeError("Symbol.toPrimitive is not a function");
    const result = rawReflectApply(exotic, value, ["default"]);
    if (isObjectLike(result)) throw new TypeError("Cannot convert object to primitive value");
    return result;
  }
  const valueOf = value.valueOf;
  if (typeof valueOf === "function") {
    const result = rawReflectApply(valueOf, value, []);
    if (!isObjectLike(result)) return result;
  }
  const toString = value.toString;
  if (typeof toString === "function") {
    const result = rawReflectApply(toString, value, []);
    if (!isObjectLike(result)) return result;
  }
  throw new TypeError("Cannot convert object to primitive value");
}

type OptionKind = "string" | "number" | "boolean" | "stringOrNumber" | "timeZoneLike";

function snapshotIntlOptions(
  opt: unknown,
  spec: Record<string, OptionKind>,
  boxPrimitive = false,
): unknown {
  if (opt === undefined) return undefined;
  if (!isObjectLike(opt) && (!boxPrimitive || opt === null)) return opt;
  const source = opt as Record<string, unknown>;
  const copy = rawObjectCreate(null) as Record<string, unknown>;
  const keys = objectKeys(spec);
  for (let ki = 0; ki < keys.length; ki++) {
    const k = keys[ki]!;
    const v = source[k];
    if (v === undefined) continue;
    const kind = spec[k];
    copy[k] =
      kind === "string"
        ? toStr(v)
        : kind === "timeZoneLike"
          ? temporalTimeZoneOption(v)
          : kind === "number"
            ? +(v as number)
            : kind === "stringOrNumber"
              ? typeof v === "number"
                ? v
                : toStr(v)
              : rawBoolean(v);
  }
  return copy;
}

function snapshotLocales(locales: unknown): unknown {
  if (locales === undefined || typeof locales === "string") return locales;
  if (locales === null) return null;
  if (!isObjectLike(locales)) return [];
  if (rawIntlLocaleToString !== undefined) {
    try {
      const tag = rawReflectApply(rawIntlLocaleToString, locales, []);
      if (typeof tag === "string") return tag;
    } catch {
      // Not an Intl.Locale.
    }
  }
  const element = (v: unknown): string => {
    if (typeof v === "string" || isObjectLike(v)) {
      if (isObjectLike(v) && rawIntlLocaleToString !== undefined) {
        try {
          const tag = rawReflectApply(rawIntlLocaleToString, v, []);
          if (typeof tag === "string") return tag;
        } catch {
          // Not an Intl.Locale.
        }
      }
      return toStr(v);
    }
    throw new TypeError("Locale must be a string or an object");
  };
  const out: string[] = newArgList() as string[];
  if (isArray(locales)) {
    const len = locales.length;
    for (let i = 0; i < len; i++) if (i in locales) argListPush(out, element(locales[i]));
    return out;
  }
  const rawLen = locales["length"];
  let len = 0;
  if (rawLen !== undefined && rawLen !== null) {
    const n = +rawLen;
    if (rawNumberIsFinite(n) && n > 0) len = rawMathMin(rawMathFloor(n), 2 ** 32 - 1);
  }
  for (let i = 0; i < len; i++) if (i in locales) argListPush(out, element(locales[i]));
  return out;
}

/** Snapshots user-supplied Intl locales/options before entering withAuthorizedNative so sneaky getters cannot hide native calls. */
function snapshotIntlArgs(args: unknown[]): unknown[] {
  const out: unknown[] = newArgList();
  if (args.length >= 1) argListPush(out, snapshotLocales(args[0]));
  if (args.length >= 2) argListPush(out, snapshotIntlOptions(args[1], DTF_OPTIONS, true));
  return out;
}

function snapshotIntlCtorArgs(
  args: unknown[],
  spec: Record<string, OptionKind>,
  boxPrimitive = false,
): unknown[] {
  const out: unknown[] = newArgList();
  if (args.length >= 1) argListPush(out, snapshotLocales(args[0]));
  if (args.length >= 2) argListPush(out, snapshotIntlOptions(args[1], spec, boxPrimitive));
  return out;
}

function snapshotDisplayNamesCtorArgs(args: unknown[]): unknown[] {
  const out: unknown[] = newArgList();
  if (args.length >= 1) argListPush(out, snapshotLocales(args[0]));
  if (args.length >= 2) {
    const opt = args[1];
    if (!isObjectLike(opt)) {
      argListPush(out, opt);
    } else {
      const copy = rawObjectCreate(null) as Record<string, unknown>;
      const read = (key: string) => {
        const value = opt[key];
        if (value !== undefined) copy[key] = toStr(value);
      };
      read("localeMatcher");
      read("style");
      read("type");
      if (copy["type"] !== undefined) {
        read("fallback");
        read("languageDisplay");
      }
      argListPush(out, copy);
    }
  }
  return out;
}

const DTF_OPTIONS: Record<string, OptionKind> = {
  localeMatcher: "string",
  calendar: "string",
  numberingSystem: "string",
  hour12: "boolean",
  hourCycle: "string",
  timeZone: "string",
  weekday: "string",
  era: "string",
  year: "string",
  month: "string",
  day: "string",
  dayPeriod: "string",
  hour: "string",
  minute: "string",
  second: "string",
  fractionalSecondDigits: "number",
  timeZoneName: "string",
  formatMatcher: "string",
  dateStyle: "string",
  timeStyle: "string",
};
const RTF_OPTIONS: Record<string, OptionKind> = {
  localeMatcher: "string",
  numberingSystem: "string",
  style: "string",
  numeric: "string",
};
const DF_OPTIONS: Record<string, OptionKind> = {
  localeMatcher: "string",
  numberingSystem: "string",
  style: "string",
  years: "string",
  yearsDisplay: "string",
  months: "string",
  monthsDisplay: "string",
  weeks: "string",
  weeksDisplay: "string",
  days: "string",
  daysDisplay: "string",
  hours: "string",
  hoursDisplay: "string",
  minutes: "string",
  minutesDisplay: "string",
  seconds: "string",
  secondsDisplay: "string",
  milliseconds: "string",
  millisecondsDisplay: "string",
  microseconds: "string",
  microsecondsDisplay: "string",
  nanoseconds: "string",
  nanosecondsDisplay: "string",
  fractionalDigits: "number",
};
const ZONED_OPTIONS: Record<string, OptionKind> = {
  disambiguation: "string",
  offset: "string",
  overflow: "string",
};
const ZDT_TOSTRING_OPTIONS: Record<string, OptionKind> = {
  calendarName: "string",
  fractionalSecondDigits: "stringOrNumber",
  offset: "string",
  roundingMode: "string",
  smallestUnit: "string",
  timeZoneName: "string",
};
const TRANSITION_OPTIONS: Record<string, OptionKind> = {
  direction: "string",
};
const INSTANT_TOSTRING_OPTIONS: Record<string, OptionKind> = {
  fractionalSecondDigits: "stringOrNumber",
  roundingMode: "string",
  smallestUnit: "string",
  timeZone: "timeZoneLike",
};

function snapshotDurationLike(
  value: unknown,
  validateField?: (field: string, value: number) => void,
): unknown {
  if (!isObjectLike(value)) return value;
  if (isBrandedDuration(value)) return value;
  const copy = rawObjectCreate(null) as Record<string, unknown>;
  const keys = [
    "days",
    "hours",
    "microseconds",
    "milliseconds",
    "minutes",
    "months",
    "nanoseconds",
    "seconds",
    "weeks",
    "years",
  ];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const v = value[k];
    if (v !== undefined) {
      const n = typeof v === "number" ? v : +(v as number);
      if (validateField !== undefined) validateField(k, n);
      copy[k] = n;
    }
  }
  return copy;
}

const TEMPORAL_BAG_FIELDS = [
  "calendar",
  "day",
  "era",
  "eraYear",
  "hour",
  "microsecond",
  "millisecond",
  "minute",
  "month",
  "monthCode",
  "nanosecond",
  "offset",
  "second",
  "timeZone",
  "year",
] as const;

const ZDT_WITH_FIELDS = [
  "calendar",
  "timeZone",
  "day",
  "era",
  "eraYear",
  "hour",
  "microsecond",
  "millisecond",
  "minute",
  "month",
  "monthCode",
  "nanosecond",
  "offset",
  "second",
  "year",
] as const;

function snapshotPlainTimeValue(value: unknown): unknown {
  if (typeof value === "string" || value === undefined) return value;
  if (!isObjectLike(value)) return value;
  if (isTimeCarryingTemporal(value)) return value;
  const bag = rawObjectCreate(null) as Record<string, unknown>;
  const timeFields = ["hour", "microsecond", "millisecond", "minute", "nanosecond", "second"];
  for (let ti = 0; ti < timeFields.length; ti++) {
    const f = timeFields[ti]!;
    const fv = value[f];
    if (fv !== undefined) bag[f] = +(fv as number);
  }
  return bag;
}

function snapshotTemporalLike(
  value: unknown,
  isZonedDateTime?: (value: unknown) => boolean,
  fields: readonly string[] = TEMPORAL_BAG_FIELDS,
  effectiveCalendar?: string,
  validateField?: (field: string, value: unknown) => unknown,
): unknown {
  if (!isObjectLike(value)) return value;
  if (isZonedDateTime !== undefined && isZonedDateTime(value)) return value;
  const copy = rawObjectCreate(null) as Record<string, unknown>;
  let resolvedCalendar: string | undefined;
  for (let fi = 0; fi < fields.length; fi++) {
    const k = fields[fi]!;
    if (k === "era" || k === "eraYear") {
      const calendar = resolvedCalendar ?? effectiveCalendar;
      const normalized =
        calendar === undefined
          ? undefined
          : (rawReflectApply(rawStringToLowerCase, calendar, []) as string);
      if (normalized === undefined || normalized === "iso8601") continue;
    }
    const v = value[k];
    if (v === undefined) continue;
    if (k === "timeZone") {
      copy[k] = temporalTimeZoneOption(v);
    } else if (k === "plainTime") {
      copy[k] = snapshotPlainTimeValue(v);
    } else if (k === "calendar") {
      resolvedCalendar = strictCalendarValue(v);
      copy[k] = resolvedCalendar;
    } else if (k === "offset" || k === "monthCode") {
      copy[k] = temporalStringField(v, k);
    } else if (k === "era") {
      copy[k] = toStr(v);
    } else if (k === "epochNanoseconds") {
      copy[k] = typeof v === "bigint" ? v : rawBigInt(v as never);
    } else {
      copy[k] = +(v as number);
    }
    if (validateField !== undefined) {
      const validated = validateField(k, copy[k]);
      if (k === "calendar" && typeof validated === "string") resolvedCalendar = validated;
    }
  }
  return copy;
}


interface WatchSaved {
  readonly target: object;
  readonly key: PropertyKey;
  readonly descriptor: PropertyDescriptor | undefined;
}

interface IntlWatchContext {
  readonly saved: WatchSaved[];
  readonly set: (target: object, key: PropertyKey, value: unknown) => void;
  readonly replaceGetter: (
    saved: WatchSaved[],
    target: object,
    key: PropertyKey,
    get: () => unknown,
  ) => void;
  readonly h: () => TimeHandler | null;
  readonly watched: (h: TimeHandler | null, kind: EscapeKind, api: string) => void;
  readonly withAuthorizedNative: <T>(opts: { clock?: boolean; rand?: boolean }, fn: () => T) => T;
  readonly msOf: (ns: bigint) => number;
}

export function installIntlWatchHooks(ctx: IntlWatchContext): void {
  const { saved, set, replaceGetter, h, watched, withAuthorizedNative, msOf } = ctx;
  const g = globalThis as unknown as Record<string, unknown>;
  const durationCtorInfo = rawTemporal?.ctors["Duration"];
  const rawDurationCtor = durationCtorInfo?.ctor;
  const rawDurationFrom = durationCtorInfo?.statics["from"]?.value;
  const rawDurationCompare = durationCtorInfo?.statics["compare"]?.value;
  const rawInstantCtor = rawTemporal?.ctors["Instant"]?.ctor;
  const rawInstantFrom = rawTemporal?.ctors["Instant"]?.statics["from"]?.value;
  const rawPlainDateCtor = rawTemporal?.ctors["PlainDate"]?.ctor;
  const rawPlainDateProto = rawTemporal?.ctors["PlainDate"]?.proto;
  const rawWithCalendar =
    rawPlainDateProto === undefined
      ? undefined
      : (rawReflectApply(rawWeakMapGet, rawTemporalMemberDescriptors, [rawPlainDateProto]) as
          | Record<string, PropertyDescriptor>
          | undefined)?.["withCalendar"]?.value;
  let rawDurationZero: unknown;
  if (rawDurationCtor !== undefined) {
    try {
      rawDurationZero = rawReflectConstruct(rawDurationCtor, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    } catch {
      rawDurationZero = undefined;
    }
  }
  let rawPlainDateBase: unknown;
  if (rawPlainDateCtor !== undefined) {
    try {
      rawPlainDateBase = rawReflectConstruct(rawPlainDateCtor, [2020, 1, 1]);
    } catch {
      rawPlainDateBase = undefined;
    }
  }
  const validateDurationField = (field: string, value: number): void => {
    if (!rawNumberIsFinite(value) || rawMathFloor(value) !== value) {
      throw new RangeError(`${field} must be a finite integer`);
    }
  };
  const validateDurationArgument = (value: unknown): void => {
    if (isBrandedDuration(value)) return;
    if (typeof rawDurationFrom !== "function" || rawDurationCtor === undefined) return;
    withAuthorizedNative({ clock: true }, () => {
      rawReflectApply(rawDurationFrom as AnyFn, rawDurationCtor, [value]);
    });
  };
  // --- Time: Date, performance, hrtime.
  // When Ring 1 (TEAR_SHM_PATH) is active, Ring 1 owns ambient clock physics natively; in patch
  // mode these pass straight through to native C/VDSO hooks. Thin watch traps stay for pure effect()
  // stack traces, and in-process fallback remains for standalone unit tests without Ring 1.
  const RawDate = rawDate;
  raw.warmDate();
  // On Windows, V8's Time::Now() caches GetSystemTimeAsFileTime() for 60s of QPC time,
  // so mid-test wall-clock epoch jumps (e.g. dst.configure({ epochMs })) without a QPC jump
  // return stale wall time from RawDate/raw.dateNow()/Intl; read c.nowNs() directly on win32.
  const useNativeDate = () => isRing1Active() && rawPlatform !== "win32";
  const TearDate = function Date(this: unknown, ...args: unknown[]): unknown {
    const c = h();
    if (new.target === undefined) {
      if (c === null) return RawDate();
      watched(c, "unhooked-time", "Date()");
      if (useNativeDate()) return RawDate();
      return rawReflectConstruct(RawDate, [msOf(c.nowNs())]).toString();
    }
    let safeArgs = args;
    let noArgVirtual = false;
    if (args.length === 0 && c !== null) {
      watched(c, "unhooked-time", "new Date()");
      noArgVirtual = true;
      safeArgs = useNativeDate() ? [] : [msOf(c.nowNs())];
    } else if (args.length === 1) {
      safeArgs = [dateCtorArg(args[0])];
    } else if (args.length > 1) {
      safeArgs = newArgList();
      const count = rawMathMin(args.length, 7);
      for (let i = 0; i < count; i++) argListPush(safeArgs, +(args[i] as number));
    }
    const thisProto = rawObjectGetPrototypeOf(this as object);
    const proto = thisProto === rawObjectPrototype ? rawDatePrototype : thisProto;
    const instance = noArgVirtual
      ? rawReflectConstruct(RawDate, safeArgs)
      : withAuthorizedNative({ clock: true }, () => rawReflectConstruct(RawDate, safeArgs));
    if (proto !== rawDatePrototype && (typeof proto === "object" || typeof proto === "function")) {
      rawObjectSetPrototypeOf(instance as object, proto as object);
    }
    return instance;
  } as unknown as DateConstructor;
  // Do NOT setPrototypeOf(Date, RawDate) and replace Date.prototype.constructor so
  // Object.getPrototypeOf(Date) and Date.prototype.constructor cannot bypass virtual time or watch.
  rawObjectDefineProperty(TearDate, "prototype", { value: rawDatePrototype, writable: false });
  rawObjectDefineProperty(TearDate, "name", { value: "Date" });
  rawObjectDefineProperty(TearDate, "length", { value: 7, configurable: true });
  rawObjectDefineProperty(TearDate, "now", {
    value: function now(): number {
      const c = h();
      if (c === null) return raw.dateNow();
      watched(c, "unhooked-time", "Date.now()");
      if (useNativeDate()) return raw.dateNow();
      return msOf(c.nowNs());
    },
    writable: true,
    configurable: true,
  });
  rawObjectDefineProperty(TearDate, "UTC", { value: rawDateUTC, writable: true, configurable: true });
  const tearDateParse = function parse(this: unknown, ...args: unknown[]) {
    const s = args.length === 0 ? undefined : toStr(args[0]);
    return withAuthorizedNative({ clock: true }, () => rawReflectApply(rawDateParse as AnyFn, RawDate, [s]));
  };
  setFnMeta(tearDateParse as AnyFn, "parse", 1);
  rawObjectDefineProperty(TearDate, "parse", {
    value: tearDateParse,
    writable: true,
    configurable: true,
  });
  set(rawDatePrototype, "constructor", TearDate);
  set(globalThis, "Date", TearDate);

  const rawDateProto = rawDatePrototype as unknown as Record<string, unknown>;
  const dateSetterCounts: Record<string, number> = {
    setHours: 4,
    setMinutes: 3,
    setSeconds: 2,
    setMilliseconds: 1,
    setFullYear: 3,
    setMonth: 2,
    setDate: 1,
    setYear: 1,
  };
  const dateMethods = [
    "getHours",
    "getMinutes",
    "getSeconds",
    "getMilliseconds",
    "getTimezoneOffset",
    "getFullYear",
    "getMonth",
    "getDate",
    "getDay",
    "setHours",
    "setMinutes",
    "setSeconds",
    "setMilliseconds",
    "setFullYear",
    "setMonth",
    "setDate",
    "toString",
    "toDateString",
    "toTimeString",
  ] as const;
  for (let mi = 0; mi < dateMethods.length; mi++) {
    const method = dateMethods[mi]!;
    const orig = rawDateProtoMethods[method];
    if (typeof orig !== "function") continue;
    const setterCount = dateSetterCounts[method];
    const wrapped = function (this: Date, ...args: unknown[]) {
      let safeArgs = args;
      if (setterCount !== undefined) {
        rawApply(rawDateGetTime, this, []);
        safeArgs = arraySlice(args);
        const count = rawMathMin(args.length, setterCount);
        for (let i = 0; i < count; i++) safeArgs[i] = +(args[i] as number);
      }
      return withAuthorizedNative({ clock: true }, () => rawApply(orig as AnyFn, this, safeArgs));
    };
    setFnMeta(wrapped as AnyFn, method, (orig as AnyFn).length);
    set(rawDateProto, method, wrapped);
  }
  const legacyDateMethods = ["getYear", "setYear"] as const;
  for (let mi = 0; mi < legacyDateMethods.length; mi++) {
    const method = legacyDateMethods[mi]!;
    const orig = rawDateProtoMethods[method];
    if (typeof orig !== "function") continue;
    const setterCount = dateSetterCounts[method];
    const wrapped = function (this: Date, ...args: unknown[]) {
      let safeArgs = args;
      if (setterCount !== undefined) {
        rawApply(rawDateGetTime, this, []);
        safeArgs = arraySlice(args);
        const count = rawMathMin(args.length, setterCount);
        for (let i = 0; i < count; i++) safeArgs[i] = +(args[i] as number);
      }
      return withAuthorizedNative({ clock: true }, () => rawApply(orig as AnyFn, this, safeArgs));
    };
    setFnMeta(wrapped as AnyFn, method, (orig as unknown as AnyFn).length);
    set(rawDateProto, method, wrapped);
  }
  const localeDateMethods = ["toLocaleString", "toLocaleDateString", "toLocaleTimeString"] as const;
  for (let mi = 0; mi < localeDateMethods.length; mi++) {
    const localeMethod = localeDateMethods[mi]!;
    const origLocale = rawDateProtoMethods[localeMethod];
    if (typeof origLocale !== "function") continue;
    const wrapped = function (this: Date, ...args: unknown[]) {
      rawApply(rawDateGetTime, this, []);
      const safeArgs = snapshotIntlArgs(args);
      return withAuthorizedNative({ clock: true }, () => rawApply(origLocale as AnyFn, this, safeArgs));
    };
    setFnMeta(wrapped as AnyFn, localeMethod, (origLocale as AnyFn).length);
    set(rawDateProto, localeMethod, wrapped);
  }

  // Watch-only traps for Intl.DateTimeFormat no-arg format() / formatToParts() and Temporal.Now (T10, T11, T81),
  // plus Cluster #9 authorization of internal ICU CLOCK_REALTIME reads on construction and explicit-date formatting.
  // Coerce user date/options arguments BEFORE entering withAuthorizedNative so valueOf()/getters cannot sneak native calls.
  if (rawIntlObject !== undefined && g["Intl"] !== rawIntlObject) set(g, "Intl", rawIntlObject);
  const dtfCap = rawIntlApis["DateTimeFormat"];
  if (dtfCap !== undefined) {
    const RawDTF = dtfCap.ctor as unknown as typeof Intl.DateTimeFormat;
    const rawDtfBrandCheck = dtfCap.descriptors["format"]?.get ?? dtfCap.descriptors["resolvedOptions"]?.value;
    const checkDtfReceiver = (receiver: unknown): void => {
      if (typeof rawDtfBrandCheck === "function") rawReflectApply(rawDtfBrandCheck as AnyFn, receiver, []);
    };
    const coerceDateArg = (date: Date | number): number => +(date as unknown as number);
    const TearDTF = function DateTimeFormat(this: unknown, ...args: unknown[]): Intl.DateTimeFormat {
      const safeArgs = snapshotIntlArgs(args);
      const target = new.target;
      if (target === undefined) {
        return withAuthorizedNative({ clock: true }, () => rawReflectApply(RawDTF as unknown as AnyFn, undefined, safeArgs)) as Intl.DateTimeFormat;
      }
      const thisProto = rawObjectGetPrototypeOf(this as object);
      const proto = thisProto === rawObjectPrototype ? rawDtfProto : thisProto;
      const instance = withAuthorizedNative({ clock: true }, () => rawReflectConstruct(RawDTF as unknown as AnyFn, safeArgs));
      if (target !== TearDTF && (typeof proto === "object" || typeof proto === "function")) {
        rawObjectSetPrototypeOf(instance as object, proto as object);
      }
      return instance as Intl.DateTimeFormat;
    } as unknown as typeof Intl.DateTimeFormat;
    setFnMeta(TearDTF as unknown as AnyFn, "DateTimeFormat", (RawDTF as unknown as AnyFn).length);
    const dtfStatics = objectKeys(dtfCap.statics);
    for (let si = 0; si < dtfStatics.length; si++) {
      const key = dtfStatics[si]!;
      rawObjectDefineProperty(TearDTF as object, key, dtfCap.statics[key]!);
    }
    const rawDtfProto = dtfCap.proto;
    rawObjectDefineProperty(TearDTF, "prototype", { value: rawDtfProto, writable: false });
    set(rawDtfProto, "constructor", TearDTF);
    set(rawIntlObject!, "DateTimeFormat", TearDTF);
    const intlFormatDesc = dtfCap.descriptors["format"];
    if (intlFormatDesc?.get !== undefined) {
      const rawFormatGetter = intlFormatDesc.get;
      const formatCache = new rawWeakMap<object, (date?: Date | number) => string>();
      const formatGetter = function (this: Intl.DateTimeFormat) {
        const cached = rawReflectApply(rawWeakMapGet, formatCache, [this]) as
          | ((date?: Date | number) => string)
          | undefined;
        if (cached !== undefined) return cached;
        const bound = rawReflectApply(rawFormatGetter, this, []) as (date?: Date | number) => string;
        const format = (date?: Date | number): string => {
          if (date === undefined) {
            const c = h();
            watched(c, "unhooked-time", "Intl.DateTimeFormat.format()");
            if (c !== null && !useNativeDate()) {
              return withAuthorizedNative({ clock: true }, () => rawReflectApply(bound, undefined, [msOf(c.nowNs())]));
            }
            return rawReflectApply(bound, undefined, [undefined]);
          }
          const coerced = coerceDateArg(date);
          return withAuthorizedNative({ clock: true }, () => rawReflectApply(bound, undefined, [coerced]));
        };
        rawObjectDefineProperty(format, "name", { value: "", configurable: true });
        rawReflectApply(rawWeakMapSet, formatCache, [this, format]);
        return format;
      };
      setFnMeta(formatGetter as unknown as AnyFn, "get format", 0);
      replaceGetter(saved, rawDtfProto, "format", formatGetter);
    }
    const rawFormatToParts = dtfCap.descriptors["formatToParts"]?.value;
    if (typeof rawFormatToParts === "function") {
      set(rawDtfProto, "formatToParts", function formatToParts(this: Intl.DateTimeFormat, date?: Date | number) {
        checkDtfReceiver(this);
        if (date === undefined) {
          const c = h();
          watched(c, "unhooked-time", "Intl.DateTimeFormat.formatToParts()");
          if (c !== null && !useNativeDate()) {
            return withAuthorizedNative({ clock: true }, () =>
              rawReflectApply(rawFormatToParts as AnyFn, this, [msOf(c.nowNs())]),
            );
          }
          return rawReflectApply(rawFormatToParts as AnyFn, this, [undefined]);
        }
        const coerced = coerceDateArg(date);
        return withAuthorizedNative({ clock: true }, () => rawReflectApply(rawFormatToParts as AnyFn, this, [coerced]));
      });
    }
    const rawFormatRange = dtfCap.descriptors["formatRange"]?.value;
    if (typeof rawFormatRange === "function") {
      set(rawDtfProto, "formatRange", function formatRange(this: Intl.DateTimeFormat, start: Date | number, end: Date | number) {
        checkDtfReceiver(this);
        if (start === undefined || end === undefined) {
          return rawReflectApply(rawFormatRange as AnyFn, this, [start, end]);
        }
        const s = coerceDateArg(start);
        const e = coerceDateArg(end);
        return withAuthorizedNative({ clock: true }, () => rawReflectApply(rawFormatRange as AnyFn, this, [s, e]));
      });
    }
    const rawFormatRangeToParts = dtfCap.descriptors["formatRangeToParts"]?.value;
    if (typeof rawFormatRangeToParts === "function") {
      set(rawDtfProto, "formatRangeToParts", function formatRangeToParts(this: Intl.DateTimeFormat, start: Date | number, end: Date | number) {
        checkDtfReceiver(this);
        if (start === undefined || end === undefined) {
          return rawReflectApply(rawFormatRangeToParts as AnyFn, this, [start, end]);
        }
        const s = coerceDateArg(start);
        const e = coerceDateArg(end);
        return withAuthorizedNative({ clock: true }, () => rawReflectApply(rawFormatRangeToParts as AnyFn, this, [s, e]));
      });
    }
  }
  const wrapIntlConstructor = (
    name: string,
    snapshot: (args: unknown[]) => unknown[],
    requiresNew: boolean,
  ): CapturedIntlApi | null => {
    const cap = rawIntlApis[name];
    if (rawIntlObject === undefined || cap === undefined) return null;
    const rawCtor = cap.ctor as AnyFn;
    const Tear = function (this: unknown, ...args: unknown[]) {
      const target = new.target;
      if (target === undefined) {
        if (requiresNew) return rawReflectApply(rawCtor, undefined, []);
        const safeArgs = snapshot(args);
        return withAuthorizedNative({ clock: true }, () => rawReflectApply(rawCtor, undefined, safeArgs));
      }
      const safeArgs = snapshot(args);
      const thisProto = rawObjectGetPrototypeOf(this as object);
      const proto = thisProto === rawObjectPrototype ? cap.proto : thisProto;
      const instance = withAuthorizedNative({ clock: true }, () => rawReflectConstruct(rawCtor, safeArgs));
      if (target !== Tear && (typeof proto === "object" || typeof proto === "function")) {
        rawObjectSetPrototypeOf(instance as object, proto as object);
      }
      return instance;
    } as unknown as AnyFn;
    setFnMeta(Tear, name, rawCtor.length);
    const statics = objectKeys(cap.statics);
    for (let si = 0; si < statics.length; si++) {
      const key = statics[si]!;
      rawObjectDefineProperty(Tear, key, cap.statics[key]!);
    }
    const rawProto = cap.proto;
    rawObjectDefineProperty(Tear, "prototype", { value: rawProto, writable: false });
    set(rawProto, "constructor", Tear);
    set(rawIntlObject, name, Tear);
    return cap;
  };
  const wrapIntlMethod = (proto: object, name: string, coerce: (args: unknown[]) => unknown[]) => {
    const protoDescs = rawReflectApply(rawWeakMapGet, rawIntlProtoDescriptors, [proto]) as
      | Record<string, PropertyDescriptor>
      | undefined;
    const desc = protoDescs?.[name];
    if (desc === undefined) return;
    if (desc.get !== undefined) {
      const rawGetter = desc.get;
      const getterCache = new rawWeakMap<object, AnyFn>();
      const getterFn = function (this: unknown) {
        const cached = rawReflectApply(rawWeakMapGet, getterCache, [this]) as AnyFn | undefined;
        if (cached !== undefined) return cached;
        const bound = rawReflectApply(rawGetter, this, []) as AnyFn;
        const wrapped = function (this: unknown, ...args: unknown[]) {
          const safeArgs = coerce(args);
          return withAuthorizedNative({ clock: true }, () => rawReflectApply(bound, undefined, safeArgs));
        };
        setFnMeta(wrapped as AnyFn, name, (bound as AnyFn).length);
        rawReflectApply(rawWeakMapSet, getterCache, [this, wrapped]);
        return wrapped;
      };
      setFnMeta(getterFn as unknown as AnyFn, `get ${name}`, 0);
      replaceGetter(saved, proto, name, getterFn);
      return;
    }
    const raw = desc.value;
    if (typeof raw !== "function") return;
    const brandCheck = protoDescs?.["resolvedOptions"]?.value;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      if (typeof brandCheck === "function") rawReflectApply(brandCheck as AnyFn, this, []);
      const safeArgs = coerce(args);
      return withAuthorizedNative({ clock: true }, () => rawReflectApply(raw as AnyFn, this, safeArgs));
    };
    setFnMeta(wrapped as AnyFn, name, (raw as AnyFn).length);
    set(proto, name, wrapped);
  };
  const RawRTF = wrapIntlConstructor("RelativeTimeFormat", (args) => snapshotIntlCtorArgs(args, RTF_OPTIONS, true), true);
  if (RawRTF !== null) {
    const coerce = (args: unknown[]) => [+(args[0] as number), toStr(args[1])];
    wrapIntlMethod(RawRTF.proto, "format", coerce);
    wrapIntlMethod(RawRTF.proto, "formatToParts", coerce);
  }
  const RawDN = wrapIntlConstructor("DisplayNames", snapshotDisplayNamesCtorArgs, true);
  if (RawDN !== null) {
    wrapIntlMethod(RawDN.proto, "of", (args) => [toStr(args[0])]);
  }
  const RawDF = wrapIntlConstructor("DurationFormat", (args) => snapshotIntlCtorArgs(args, DF_OPTIONS), true);
  if (RawDF !== null) {
    const snapshotDuration = (args: unknown[]) => [snapshotDurationLike(args[0], validateDurationField)];
    wrapIntlMethod(RawDF.proto, "format", snapshotDuration);
    wrapIntlMethod(RawDF.proto, "formatToParts", snapshotDuration);
  }
  if (rawTemporal !== undefined && g["Temporal"] !== rawTemporal.object) set(g, "Temporal", rawTemporal.object);
  const temporalObj = rawTemporal?.object as
    | {
        Now?: Record<string, unknown>;
        Instant?: {
          fromEpochNanoseconds?: (ns: bigint) => {
            toZonedDateTimeISO: (tz: unknown) => {
              toPlainDateTime: () => unknown;
              toPlainDate: () => unknown;
              toPlainTime: () => unknown;
            };
          };
        };
      }
    | undefined;
  if (rawTemporal !== undefined && temporalObj !== undefined) {
    const ctorNames = objectKeys(rawTemporal.ctors);
    for (let ci = 0; ci < ctorNames.length; ci++) {
      const name = ctorNames[ci]!;
      const ctor = rawTemporal.ctors[name]!.ctor;
      if ((temporalObj as unknown as Record<string, unknown>)[name] !== ctor) {
        set(temporalObj as unknown as object, name, ctor);
      }
    }
  }
  const temporalNow = rawTemporal?.now?.object as Record<string, unknown> | undefined;
  const temporalNowDescriptors = rawTemporal?.now?.descriptors;
  if (temporalObj !== undefined && temporalNow !== undefined && temporalObj["Now"] !== temporalNow) {
    set(temporalObj as unknown as object, "Now", temporalNow);
  }
  if (temporalNow !== undefined && temporalNowDescriptors !== undefined) {
    const origTzId = temporalNowDescriptors["timeZoneId"]?.value;
    if (typeof origTzId === "function") {
      const wrappedTzId = function (this: unknown) {
        const c = h();
        if (c !== null && c.mode === "patch") return "UTC";
        return rawReflectApply(origTzId as AnyFn, temporalNow, []);
      };
      setFnMeta(wrappedTzId as AnyFn, "timeZoneId", (origTzId as AnyFn).length);
      set(temporalNow, "timeZoneId", wrappedTzId);
    }
    const nowKeys = ["instant", "zonedDateTimeISO", "plainDateTimeISO", "plainDateISO", "plainTimeISO"] as const;
    for (let ni = 0; ni < nowKeys.length; ni++) {
      const key = nowKeys[ni]!;
      const orig = temporalNowDescriptors[key]?.value;
      if (typeof orig !== "function") continue;
      const wrappedNow = function (this: unknown, ...args: unknown[]) {
        const c = h();
        watched(c, "unhooked-time", `Temporal.Now.${key}()`);
        const instantCtor = rawTemporal?.ctors["Instant"];
        const fromEpoch = instantCtor?.statics["fromEpochNanoseconds"]?.value;
        if (c !== null && c.mode === "patch" && typeof fromEpoch === "function") {
          const inst = rawReflectApply(fromEpoch as AnyFn, instantCtor!.ctor, [c.nowNs()]) as {
            toZonedDateTimeISO: (tz: unknown) => {
              toPlainDateTime: () => unknown;
              toPlainDate: () => unknown;
              toPlainTime: () => unknown;
            };
          };
          if (key === "instant") return inst;
          const tz = args[0] !== undefined ? args[0] : "UTC";
          const zdt = inst.toZonedDateTimeISO(tz);
          if (key === "zonedDateTimeISO") return zdt;
          if (key === "plainDateTimeISO") return zdt.toPlainDateTime();
          if (key === "plainDateISO") return zdt.toPlainDate();
          return zdt.toPlainTime();
        }
        return rawReflectApply(orig as AnyFn, temporalNow, args);
      };
      setFnMeta(wrappedNow as AnyFn, key, (orig as AnyFn).length);
      set(temporalNow, key, wrappedNow);
    }
  }
  const temporalProto = (ctorName: string) =>
    rawTemporal?.ctors[ctorName]?.proto as Record<string, unknown> | undefined;
  const wrapTemporalMethod = (
    holder: Record<string, unknown> | undefined,
    methodName: string,
    snapshot: (args: unknown[], receiver?: unknown) => unknown[],
  ) => {
    if (holder === undefined) return;
    const holderDescs = rawReflectApply(rawWeakMapGet, rawTemporalMemberDescriptors, [holder]) as
      | Record<string, PropertyDescriptor>
      | undefined;
    const raw = holderDescs?.[methodName]?.value;
    if (typeof raw !== "function") return;
    const brandGetter = rawReflectApply(rawWeakMapGet, rawTemporalBrandByProto, [holder]) as
      | ((this: unknown) => unknown)
      | undefined;
    const wrapped = {
      [methodName](this: unknown, ...args: unknown[]) {
        if (brandGetter !== undefined) rawReflectApply(brandGetter, this, []);
        const safeArgs = snapshot(args, this);
        return withAuthorizedNative({ clock: true }, () => rawApply(raw as AnyFn, this, safeArgs));
      },
    }[methodName] as AnyFn;
    setFnMeta(wrapped, methodName, (raw as AnyFn).length);
    set(holder, methodName, wrapped);
  };
  const wrapTemporalGetters = (proto: Record<string, unknown> | undefined) => {
    if (proto === undefined) return;
    const descriptors = rawReflectApply(rawWeakMapGet, rawTemporalMemberDescriptors, [proto]) as
      | Record<string, PropertyDescriptor>
      | undefined;
    if (descriptors === undefined) return;
    // A ZonedDateTime's fields need ICU for its zone. On the Plain* types only non-ISO date fields do, so
    // the rest skip authorization, whose two counter reads dominate a loop over dates. If one of them
    // ever read the clock, the watch would fail the turn.
    const calendarOf = descriptors["timeZoneId"] === undefined ? descriptors["calendarId"]?.get : undefined;
    const timeFields =
      calendarOf === undefined
        ? undefined
        : (rawReflectApply(rawWeakMapGet, rawTemporalMemberDescriptors, [temporalProto("PlainTime")]) as
            | Record<string, PropertyDescriptor>
            | undefined);
    const names = objectKeys(descriptors);
    for (let ni = 0; ni < names.length; ni++) {
      const name = names[ni]!;
      const rawGetter = descriptors[name]?.get;
      if (rawGetter === undefined || rawGetter === calendarOf || timeFields?.[name] !== undefined) continue;
      const wrappedGetter = function (this: unknown) {
        if (h()?.mode !== "watch" || isIsoCalendar(this, calendarOf)) return rawReflectApply(rawGetter, this, []);
        return withAuthorizedNative({ clock: true }, () => rawReflectApply(rawGetter, this, []));
      };
      setFnMeta(wrappedGetter as AnyFn, `get ${name}`, 0);
      replaceGetter(saved, proto, name, wrappedGetter);
    }
  };
  const ZonedDateTime = rawTemporal?.ctors["ZonedDateTime"]?.ctor as
    | (Record<string, unknown> & { prototype?: Record<string, unknown> })
    | undefined;
  const isZonedDateTime = (value: unknown): boolean => hasTemporalBrand(value, rawTemporalBrand.zdtEpoch);
  const isPlainDate = (value: unknown): boolean => hasTemporalBrand(value, rawTemporalBrand.plainDateCalendar);
  const isPlainDateTime = (value: unknown): boolean => hasTemporalBrand(value, rawTemporalBrand.plainDateTimeCalendar);
  const isPlainYearMonth = (value: unknown): boolean => hasTemporalBrand(value, rawTemporalBrand.plainYearMonthCalendar);
  const isPlainMonthDay = (value: unknown): boolean => hasTemporalBrand(value, rawTemporalBrand.plainMonthDayCalendar);
  const snapshotKnownOptionsArg = (spec: Record<string, OptionKind>) => (args: unknown[]) =>
    args.length === 0 ? [] : [snapshotIntlOptions(args[0], spec)];
  const snapshotSingleTimeZone = (args: unknown[]) => {
    if (args.length === 0) return [];
    const value = args[0];
    if (typeof value === "string" || isZonedDateTime(value)) return [value];
    throw new TypeError("time zone must be a string or ZonedDateTime");
  };
  const snapshotTimeZoneWithOptions = (
    args: unknown[],
    optionsSpec: Record<string, OptionKind>,
  ) => {
    const out = newArgList();
    if (args.length >= 1) {
      const value = args[0];
      if (typeof value === "string" || isZonedDateTime(value)) argListPush(out, value);
      else throw new TypeError("time zone must be a string or ZonedDateTime");
    }
    if (args.length >= 2) argListPush(out, snapshotIntlOptions(args[1], optionsSpec));
    return out;
  };
  const snapshotSingleItem = (args: unknown[]) =>
    args.length === 0 ? [] : [snapshotTemporalLike(args[0], isZonedDateTime)];
  const snapshotTemporalItem = (args: unknown[], optionsSpec: Record<string, OptionKind>) => {
    const out = arraySlice(args);
    if (args.length >= 1) out[0] = snapshotTemporalLike(args[0], isZonedDateTime);
    if (args.length >= 2) out[1] = snapshotIntlOptions(args[1], optionsSpec);
    return out;
  };
  const snapshotDurationArg = (args: unknown[]) => {
    const out = arraySlice(args);
    if (args.length >= 1) out[0] = snapshotDurationLike(args[0]);
    return out;
  };
  const snapshotDurationWithOptions = (args: unknown[], spec: Record<string, OptionKind>) => {
    const out = snapshotDurationArg(args);
    if (args.length >= 2) out[1] = snapshotIntlOptions(args[1], spec);
    return out;
  };
  const snapshotSinglePlainTime = (args: unknown[]) =>
    args.length === 0 ? [] : [snapshotPlainTimeValue(args[0])];
  const snapshotWithFields = (args: unknown[], receiver?: unknown) => {
    const first = args[0];
    const branded =
      first !== undefined &&
      isObjectLike(first) &&
      (isZonedDateTime(first) ||
        isPlainDate(first) ||
        isPlainDateTime(first) ||
        isBrandedPlainTime(first) ||
        isPlainYearMonth(first) ||
        isPlainMonthDay(first));
    let receiverCalendar: string | undefined;
    if (receiver !== undefined && rawTemporalBrand.zdtCalendar !== undefined) {
      try {
        const calendar = rawReflectApply(rawTemporalBrand.zdtCalendar, receiver, []);
        if (typeof calendar === "string") receiverCalendar = calendar;
      } catch {
        // Not a ZonedDateTime receiver; brand check already ran.
      }
    }
    const out = branded
      ? first
      : snapshotTemporalLike(first, isZonedDateTime, ZDT_WITH_FIELDS, receiverCalendar);
    const result: unknown[] = newArgList();
    argListPush(result, out);
    if (args.length >= 2) argListPush(result, snapshotIntlOptions(args[1], ZONED_OPTIONS));
    return result;
  };
  const snapshotUntilOptions = {
    largestUnit: "string",
    roundingIncrement: "number",
    roundingMode: "string",
    smallestUnit: "string",
  } as Record<string, OptionKind>;
  const snapshotRoundOptions = { roundingIncrement: "number", roundingMode: "string", smallestUnit: "string" } as Record<string, OptionKind>;
  const validateTimeZoneIdentifier = (zone: string): void => {
    const instantCtor = rawTemporal?.ctors["Instant"];
    const fromEpoch = instantCtor?.statics["fromEpochNanoseconds"]?.value;
    const instantProto = instantCtor?.proto;
    const descriptors =
      instantProto === undefined
        ? undefined
        : (rawReflectApply(rawWeakMapGet, rawTemporalMemberDescriptors, [instantProto]) as
            | Record<string, PropertyDescriptor>
            | undefined);
    const toZonedDateTimeISO = descriptors?.["toZonedDateTimeISO"]?.value;
    if (typeof fromEpoch !== "function" || typeof toZonedDateTimeISO !== "function" || instantCtor === undefined) return;
    withAuthorizedNative({ clock: true }, () => {
      const instant = rawReflectApply(fromEpoch as AnyFn, instantCtor.ctor, [0n]);
      rawReflectApply(toZonedDateTimeISO as AnyFn, instant, [zone]);
    });
  };
  const validateRelativeToField = (field: string, value: unknown): unknown => {
    if (field === "calendar") {
      if (typeof rawWithCalendar === "function" && rawPlainDateBase !== undefined) {
        const canonical = withAuthorizedNative({ clock: true }, () => {
          const date = rawReflectApply(rawWithCalendar as AnyFn, rawPlainDateBase, [value]) as object;
          const getter = rawTemporalBrand.plainDateCalendar;
          return getter === undefined ? undefined : rawReflectApply(getter, date, []);
        });
        if (typeof canonical === "string") return canonical;
      }
      return;
    }
    if (field === "timeZone") {
      validateTimeZoneIdentifier(value as string);
      return;
    }
    if (field === "offset") {
      const offset = value as string;
      const sign = offset[0];
      let hasBracket = false;
      for (let i = 0; i < offset.length; i++) {
        if (offset[i] === "[") {
          hasBracket = true;
          break;
        }
      }
      if ((sign !== "+" && sign !== "-") || hasBracket) throw new RangeError("invalid UTC offset");
      if (typeof rawInstantFrom === "function" && rawInstantCtor !== undefined) {
        withAuthorizedNative({ clock: true }, () => {
          rawReflectApply(rawInstantFrom as AnyFn, rawInstantCtor, [`2020-01-01T00:00:00${offset}`]);
        });
      }
      return;
    }
    if (field === "monthCode") {
      const code = value as string;
      const len = code.length;
      const d1 = code[1];
      const d2 = code[2];
      const hasLeapSuffix = len === 4 && code[3] === "L";
      if (
        code[0] !== "M" ||
        (len !== 3 && !hasLeapSuffix) ||
        d1 === undefined ||
        d2 === undefined ||
        d1 < "0" ||
        d1 > "9" ||
        d2 < "0" ||
        d2 > "9" ||
        (len === 3 && d1 === "0" && d2 === "0")
      ) {
        throw new RangeError("Invalid monthCode");
      }
      return;
    }
    if (
      field === "day" ||
      field === "month" ||
      field === "hour" ||
      field === "microsecond" ||
      field === "millisecond" ||
      field === "minute" ||
      field === "nanosecond" ||
      field === "second" ||
      field === "year" ||
      field === "eraYear"
    ) {
      const n = value as number;
      if (!rawNumberIsFinite(n)) throw new RangeError(`${field} must be a finite integer`);
      if (field === "day" || field === "month") {
        const truncated = n < 0 ? -rawMathFloor(-n) : rawMathFloor(n);
        if (truncated < 1) throw new RangeError(`${field} must be a positive finite integer`);
      }
    }
  };
  const snapshotRelativeTo = (value: unknown): unknown => {
    if (typeof value === "string" || value === undefined || !isObjectLike(value)) return value;
    if (isZonedDateTime(value) || isPlainDate(value) || isPlainDateTime(value)) return value;
    return snapshotTemporalLike(value, isZonedDateTime, TEMPORAL_BAG_FIELDS, undefined, validateRelativeToField);
  };
  const snapshotRelativeToOptions = (opt: unknown): unknown => {
    if (opt === undefined || !isObjectLike(opt)) return opt;
    const copy = rawObjectCreate(null) as Record<string, unknown>;
    const relativeTo = opt["relativeTo"];
    if (relativeTo !== undefined) copy["relativeTo"] = snapshotRelativeTo(relativeTo);
    return copy;
  };
  const validateRelativeTo = (value: unknown): void => {
    if (
      value === undefined ||
      typeof rawDurationCompare !== "function" ||
      rawDurationCtor === undefined ||
      rawDurationZero === undefined
    ) {
      return;
    }
    const options = rawObjectCreate(null) as Record<string, unknown>;
    options["relativeTo"] = value;
    withAuthorizedNative({ clock: true }, () => {
      rawReflectApply(rawDurationCompare as AnyFn, rawDurationCtor, [rawDurationZero, rawDurationZero, options]);
    });
  };
  const snapshotTotalOptions = (args: unknown[]) => {
    if (args.length === 0) return [];
    const opt = args[0];
    if (opt === undefined) return [undefined];
    if (!isObjectLike(opt)) return [opt];
    const copy = rawObjectCreate(null) as Record<string, unknown>;
    const relativeTo = opt["relativeTo"];
    if (relativeTo !== undefined) {
      const relative = snapshotRelativeTo(relativeTo);
      validateRelativeTo(relative);
      copy["relativeTo"] = relative;
    }
    const unit = opt["unit"];
    if (unit !== undefined) copy["unit"] = toStr(unit);
    return [copy];
  };
  const snapshotDurationRoundOptions = (args: unknown[]) => {
    if (args.length === 0) return [];
    const opt = args[0];
    if (opt === undefined || !isObjectLike(opt)) return [opt];
    const copy = rawObjectCreate(null) as Record<string, unknown>;
    const keys = ["largestUnit", "relativeTo", "roundingIncrement", "roundingMode", "smallestUnit"] as const;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const value = opt[key];
      if (value === undefined) continue;
      if (key === "largestUnit") copy[key] = temporalUnitOption(value, true);
      else if (key === "relativeTo") {
        const relativeTo = snapshotRelativeTo(value);
        validateRelativeTo(relativeTo);
        copy[key] = relativeTo;
      } else if (key === "roundingIncrement") copy[key] = temporalRoundingIncrementOption(value);
      else if (key === "roundingMode") copy[key] = temporalRoundingModeOption(value);
      else copy[key] = temporalUnitOption(value, false);
    }
    return [copy];
  };
  const snapshotDurationCompare = (args: unknown[]) => {
    const out = newArgList();
    if (args.length >= 1) {
      const first = snapshotDurationLike(args[0], validateDurationField);
      validateDurationArgument(first);
      argListPush(out, first);
    }
    if (args.length >= 2) {
      const second = snapshotDurationLike(args[1], validateDurationField);
      validateDurationArgument(second);
      argListPush(out, second);
    }
    if (args.length >= 3) argListPush(out, snapshotRelativeToOptions(args[2]));
    return out;
  };
  const snapshotPlainDateZoned = (args: unknown[]) => {
    if (args.length === 0) return [];
    const first = args[0];
    const out = newArgList();
    if (isZonedDateTime(first)) {
      const ownZone = (first as Record<string, unknown>)["timeZone"];
      if (ownZone === undefined) {
        argListPush(out, temporalZoneIdOf(first) ?? toStr(first));
      } else {
        const zone = temporalTimeZoneOption(ownZone);
        validateTimeZoneIdentifier(zone);
        const bag = rawObjectCreate(null) as Record<string, unknown>;
        bag["timeZone"] = zone;
        const plainTime = (first as Record<string, unknown>)["plainTime"];
        if (plainTime !== undefined) bag["plainTime"] = snapshotPlainTimeValue(plainTime);
        argListPush(out, bag);
      }
    } else if (isObjectLike(first)) {
      const ownZone = (first as Record<string, unknown>)["timeZone"];
      if (ownZone === undefined) throw new TypeError("time zone is required");
      const zone = temporalTimeZoneOption(ownZone);
      validateTimeZoneIdentifier(zone);
      const bag = rawObjectCreate(null) as Record<string, unknown>;
      bag["timeZone"] = zone;
      const plainTime = (first as Record<string, unknown>)["plainTime"];
      if (plainTime !== undefined) bag["plainTime"] = snapshotPlainTimeValue(plainTime);
      argListPush(out, bag);
    } else {
      argListPush(out, first);
    }
    return out;
  };
  const overflowOption = { overflow: "string" } as Record<string, OptionKind>;
  wrapTemporalMethod(temporalProto("Instant"), "toZonedDateTimeISO", snapshotSingleTimeZone);
  wrapTemporalMethod(temporalProto("PlainDateTime"), "toZonedDateTime", (args) =>
    snapshotTimeZoneWithOptions(args, { disambiguation: "string" }),
  );
  wrapTemporalMethod(temporalProto("PlainDate"), "toZonedDateTime", snapshotPlainDateZoned);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "toString", snapshotKnownOptionsArg(ZDT_TOSTRING_OPTIONS));
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "toJSON", () => []);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "toLocaleString", snapshotIntlArgs);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "withTimeZone", snapshotSingleTimeZone);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "withPlainTime", snapshotSinglePlainTime);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "add", (args) => snapshotDurationWithOptions(args, overflowOption));
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "subtract", (args) => snapshotDurationWithOptions(args, overflowOption));
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "until", (args) => snapshotTemporalItem(args, snapshotUntilOptions));
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "since", (args) => snapshotTemporalItem(args, snapshotUntilOptions));
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "equals", snapshotSingleItem);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "round", snapshotKnownOptionsArg(snapshotRoundOptions));
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "startOfDay", () => []);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "toPlainDateTime", () => []);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "toPlainDate", () => []);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "toPlainTime", () => []);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "toInstant", () => []);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "with", snapshotWithFields);
  wrapTemporalMethod(temporalProto("ZonedDateTime"), "getTimeZoneTransition", (args) => {
    if (args.length === 0) return [];
    const first = args[0];
    return [typeof first === "string" || first === undefined ? first : snapshotIntlOptions(first, TRANSITION_OPTIONS)];
  });
  wrapTemporalGetters(temporalProto("ZonedDateTime"));
  wrapTemporalMethod(ZonedDateTime, "from", (args) => snapshotTemporalItem(args, ZONED_OPTIONS));
  wrapTemporalMethod(ZonedDateTime, "compare", (args) => {
    const out = arraySlice(args);
    for (let i = 0; i < rawMathMin(2, out.length); i++) out[i] = snapshotTemporalLike(out[i], isZonedDateTime);
    return out;
  });
  wrapTemporalMethod(temporalProto("Instant"), "toString", snapshotKnownOptionsArg(INSTANT_TOSTRING_OPTIONS));
  wrapTemporalMethod(temporalProto("Instant"), "toLocaleString", snapshotIntlArgs);
  wrapTemporalMethod(temporalProto("Duration"), "total", snapshotTotalOptions);
  wrapTemporalMethod(temporalProto("Duration"), "round", snapshotDurationRoundOptions);
  const DurationCtor = rawTemporal?.ctors["Duration"]?.ctor as
    | (Record<string, unknown> & { prototype?: Record<string, unknown> })
    | undefined;
  wrapTemporalMethod(DurationCtor, "compare", snapshotDurationCompare);
  wrapTemporalMethod(temporalProto("Duration"), "toLocaleString", (args) =>
    snapshotIntlCtorArgs(args, DF_OPTIONS),
  );
  // A non-ISO calendar can initialize ICU during Plain*.from. Read the caller's
  // fields in native order, before allowing the conversion's internal clock reads.
  const dateLike = (value: unknown) => isPlainDate(value) || isPlainDateTime(value) || isZonedDateTime(value);
  const wrapPlainFrom = (name: string, branded: (value: unknown) => boolean, fields: readonly string[]) => {
    const info = rawTemporal?.ctors[name];
    const from = info?.statics["from"]?.value;
    wrapTemporalMethod(info?.ctor as Record<string, unknown> | undefined, "from", (args) => {
      const value = args[0];
      let item = value;
      if (!isObjectLike(value)) {
        if (!isObjectLike(args[1])) return args;
        // A malformed string throws before overflow is read, but a parsed date outside
        // Temporal's range can throw after it. Stop the native parser at that boundary.
        const probe = rawObjectCreate(null);
        rawObjectDefineProperty(probe, "overflow", { get(): never { throw probe; } });
        try {
          withAuthorizedNative({ clock: true }, () => rawApply(from, undefined, [value, probe]));
        } catch (err) {
          if (err !== probe) throw err;
        }
      } else if (!branded(value)) {
        // A different calendar-bearing Temporal type supplies its internal calendar.
        let calendar: string | undefined;
        if (name !== "PlainTime") {
          const cal = dateLike(value) || isPlainYearMonth(value) || isPlainMonthDay(value)
            ? strictCalendarValue(value)
            : value["calendar"];
          if (cal !== undefined) {
            const rawCalendar = strictCalendarValue(cal);
            const validated = validateRelativeToField("calendar", rawCalendar);
            calendar = typeof validated === "string" ? validated : rawCalendar;
          }
        }
        const calendarId = calendar === undefined ? undefined : rawReflectApply(rawStringToLowerCase, calendar, []);
        const eraCalendar = calendarId === "chinese" || calendarId === "dangi" ? undefined : calendar;
        const bag = snapshotTemporalLike(value, undefined, fields, eraCalendar, validateRelativeToField) as Record<string, unknown>;
        if (calendar !== undefined) bag["calendar"] = calendar;
        if (name === "PlainTime" && objectKeys(bag).length === 0) return [bag];
        item = bag;
      }
      return args.length < 2 ? [item] : [item, snapshotIntlOptions(args[1], overflowOption)];
    });
  };
  const dateFields = ["day", "era", "eraYear", "month", "monthCode", "year"];
  wrapPlainFrom("PlainDate", dateLike, dateFields);
  wrapPlainFrom("PlainMonthDay", isPlainMonthDay, dateFields);
  wrapPlainFrom("PlainYearMonth", isPlainYearMonth, ["era", "eraYear", "month", "monthCode", "year"]);
  wrapPlainFrom("PlainDateTime", dateLike, [
    "day", "era", "eraYear", "hour", "microsecond", "millisecond", "minute",
    "month", "monthCode", "nanosecond", "second", "year",
  ]);
  wrapPlainFrom("PlainTime", isTimeCarryingTemporal, ["hour", "microsecond", "millisecond", "minute", "nanosecond", "second"]);

  const plainCtors = ["PlainDate", "PlainDateTime", "PlainTime", "PlainYearMonth", "PlainMonthDay"] as const;
  for (let ci = 0; ci < plainCtors.length; ci++) {
    const name = plainCtors[ci]!;
    const proto = temporalProto(name);
    // Cross-type conversions can initialize ICU while reading native calendar fields.
    if (name !== "PlainTime") wrapTemporalGetters(proto);
    wrapTemporalMethod(proto, "toLocaleString", snapshotIntlArgs);
  }

  const rawEnv = rawProcessEnv;
  const isTzKey = (prop: PropertyKey) =>
    prop === "TZ" ||
    (isWin32 && typeof prop === "string" && rawReflectApply(rawStringToLowerCase, prop, []) === "tz");
  const envProxy = new rawProxy(rawEnv, {
    set(target, prop, value) {
      if (isTzKey(prop)) {
        const safeValue = toStr(value);
        return withAuthorizedNative({ clock: true }, () => rawReflectSet(target, prop, safeValue, target));
      }
      return rawReflectSet(target, prop, value, target);
    },
    defineProperty(target, prop, descriptor) {
      if (isTzKey(prop)) {
        const safeDescriptor = rawObjectCreate(null) as Record<string, unknown>;
        if (descriptor !== undefined) {
          const descFields = ["value", "writable", "enumerable", "configurable", "get", "set"];
          for (let i = 0; i < descFields.length; i++) {
            const field = descFields[i]!;
            const fieldDesc = rawReflectApply(rawObjectGetOwnPropertyDescriptor, Object, [
              descriptor,
              field,
            ]) as PropertyDescriptor | undefined;
            if (fieldDesc !== undefined && "value" in fieldDesc) {
              safeDescriptor[field] = fieldDesc.value;
            }
          }
          if (safeDescriptor["value"] !== undefined) safeDescriptor["value"] = toStr(safeDescriptor["value"]);
        }
        return withAuthorizedNative({ clock: true }, () =>
          rawReflectDefineProperty(target, prop, safeDescriptor),
        );
      }
      return rawReflectDefineProperty(target, prop, descriptor);
    },
    deleteProperty(target, prop) {
      if (isTzKey(prop)) {
        return withAuthorizedNative({ clock: true }, () => rawReflectDeleteProperty(target, prop));
      }
      return rawReflectDeleteProperty(target, prop);
    },
  });
  set(rawProcess, "env", envProxy);
  syncBuiltinESMExports();
}
