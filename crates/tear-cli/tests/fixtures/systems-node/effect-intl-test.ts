import { env as nodeEnv } from "node:process";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const expect = (cond: boolean, message: string) => {
  if (!cond) throw new Error(message);
};

const throwsType = (fn: () => unknown): boolean => {
  try {
    fn();
    return false;
  } catch (err) {
    return err instanceof TypeError;
  }
};

const throwsRange = (fn: () => unknown): boolean => {
  try {
    fn();
    return false;
  } catch (err) {
    return err instanceof RangeError;
  }
};

export function effectIntlSystem(engine: "bun" | "node") {
  const app = effectHost({
    engine,
    layer: (tear) => tear.runtime,
    act: () =>
      Effect.sync(() => {
        const prevTz = process.env.TZ;
        try {
          const Temporal = (globalThis as { Temporal?: Record<string, any> }).Temporal;
          if (Temporal !== undefined) {
            // Keep these first, ISO before Hebrew: earlier ICU work can warm the calendar and hide a clock read.
            // ISO fields aren't authorized, so a native clock read in any of them fails the turn.
            for (const iso of [
              new Temporal["PlainDate"](2020, 1, 1),
              new Temporal["PlainDateTime"](2020, 1, 1, 12),
              new Temporal["PlainYearMonth"](2020, 1),
              new Temporal["PlainMonthDay"](1, 1),
            ]) {
              const proto = Object.getPrototypeOf(iso);
              for (const name of Object.getOwnPropertyNames(proto)) {
                if (Object.getOwnPropertyDescriptor(proto, name)?.get !== undefined) void iso[name];
              }
              expect(iso.calendarId === "iso8601" && iso.monthCode === "M01", "cold ISO fields");
            }
            const hebrewDay = Temporal["PlainMonthDay"].from(new Temporal["PlainDate"](2020, 1, 1, "hebrew"));
            expect(
              hebrewDay.calendarId === "hebrew" && hebrewDay.monthCode === "M04" && hebrewDay.day === 4,
              "cold PlainMonthDay.from a Hebrew PlainDate",
            );
          }
          const dtfMeta = new Intl.DateTimeFormat("en");
          const dtfFormat = dtfMeta.format;
          expect(
            dtfFormat === dtfMeta.format &&
              dtfFormat.name === "" &&
              dtfFormat.length === 1 &&
              Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, "format")?.get?.name === "get format",
            "DTF format cache/metadata",
          );
          const newTargetCases: Array<[unknown, unknown[]]> = [
            [Date, [0]],
            [Intl.DateTimeFormat, ["en"]],
            [Intl.RelativeTimeFormat, ["en"]],
            [Intl.DisplayNames, ["en", { type: "dateTimeField" }]],
            [(Intl as unknown as Record<string, unknown>)["DurationFormat"], ["en"]],
          ];
          for (const [ctor, ctorArgs] of newTargetCases) {
            if (typeof ctor !== "function") continue;
            const firstProto = {};
            const secondProto = {};
            let protoReads = 0;
            const newTarget = new Proxy(function () {}, {
              get(target, prop, receiver) {
                if (prop === "prototype") {
                  protoReads += 1;
                  return protoReads === 1 ? firstProto : secondProto;
                }
                return Reflect.get(target, prop, receiver);
              },
            });
            const instance = Reflect.construct(ctor as Function, ctorArgs, newTarget as Function) as object;
            expect(
              protoReads === 1 && Object.getPrototypeOf(instance) === firstProto,
              "newTarget prototype single read",
            );
          }
          expect(new Intl.RelativeTimeFormat("ja").format(-1, "day").length > 0, "relative time");
          const sparse: string[] = [];
          sparse[1] = "en";
          expect(new Intl.RelativeTimeFormat(sparse).format(-1, "day").length > 0, "sparse locales");
          expect(new Intl.RelativeTimeFormat(sparse).resolvedOptions().locale.startsWith("en"), "sparse locales resolved");
          expect(new Intl.RelativeTimeFormat({ 0: "ja", length: 1 } as never).format(-1, "day").length > 0, "array-like locales");
          expect(
            new Intl.RelativeTimeFormat({ 0: "ja", length: 1 } as never).resolvedOptions().locale.startsWith("ja"),
            "array-like locales resolved",
          );
          expect(Intl.RelativeTimeFormat.name === "RelativeTimeFormat" && Intl.RelativeTimeFormat.length === 0, "RTF metadata");
          expect(Intl.DisplayNames.name === "DisplayNames" && Intl.DisplayNames.length === 2, "DisplayNames metadata");
          expect(new Intl.RelativeTimeFormat("en").constructor === Intl.RelativeTimeFormat, "RTF constructor");
          const locale = (Intl as unknown as { Locale?: new (tag: string) => unknown }).Locale;
          if (locale !== undefined) {
            const ja = new locale("ja");
            expect(new Intl.RelativeTimeFormat(ja as never).resolvedOptions().locale.startsWith("ja"), "Intl.Locale locale");
            expect(new Intl.DateTimeFormat(ja as never).resolvedOptions().locale.startsWith("ja"), "DTF Intl.Locale locale");
            expect(new Date(0).toLocaleDateString(ja as never).length > 0, "Date Intl.Locale locale");
          }
          expect(throwsType(() => new Intl.RelativeTimeFormat([null] as never)), "locale null type");
          expect(throwsType(() => new Intl.RelativeTimeFormat([123] as never)), "locale number type");
          expect(new Intl.DateTimeFormat("en", Object.create({ timeZone: "UTC" })).resolvedOptions().timeZone === "UTC", "DTF inherited option");
          expect(
            new Intl.DateTimeFormat("en", { fractionalSecondDigits: { valueOf: () => 2 } } as never).resolvedOptions().fractionalSecondDigits === 2,
            "DTF numeric option",
          );
          expect(
            throwsType(() => new Intl.DateTimeFormat("en").formatRange(undefined as never, 0)),
            "DTF formatRange undefined TypeError",
          );
          expect(
            throwsType(() => new Intl.DateTimeFormat("en").formatRangeToParts(undefined as never, 0)),
            "DTF formatRangeToParts undefined TypeError",
          );
          expect(throwsType(() => new Date({ [Symbol.toPrimitive]: () => ({}) } as never)), "date toPrimitive object");
          const fakeDateProto = Object.create(Date.prototype);
          Object.defineProperty(fakeDateProto, Symbol.toPrimitive, {
            value: () => "2020-01-01T00:00:00Z",
            configurable: true,
          });
          expect(new Date(fakeDateProto as never).getTime() === 1577836800000, "date fake prototype toPrimitive");
          const inherited = Object.create({ style: "short" });
          expect(new Intl.RelativeTimeFormat("en", inherited).resolvedOptions().style === "short", "inherited option");
          const hidden = Object.defineProperty({}, "style", { value: "short", enumerable: false });
          expect(new Intl.RelativeTimeFormat("en", hidden).resolvedOptions().style === "short", "non-enumerable option");
          expect(new Intl.DisplayNames(["ja"], { type: "dateTimeField" }).of("day") !== undefined, "display names");
          const DurationFormat = (Intl as unknown as Record<string, unknown>)["DurationFormat"];
          if (typeof DurationFormat === "function") {
            const df = new (DurationFormat as new (locale: string, options?: unknown) => { format(duration: unknown): string; resolvedOptions(): { fractionalDigits?: number } })("ja");
            expect(df.format({ days: 1 }).length > 0, "duration format");
            expect(df.format({ days: { valueOf: () => 1 } }).length > 0, "duration format valueOf");
            const dfFraction = new (DurationFormat as new (locale: string, options?: unknown) => { resolvedOptions(): { fractionalDigits?: number } })("en", {
              fractionalDigits: { valueOf: () => 2 },
            });
            expect(dfFraction.resolvedOptions().fractionalDigits === 2, "duration format numeric option");
          }
          expect(
            new Intl.RelativeTimeFormat("ja").format({ valueOf: () => -1 } as never, { toString: () => "day" } as never).length > 0,
            "relative time coercion",
          );
          if (Temporal !== undefined) {
            const fromReads: string[] = [];
            const day = Temporal["PlainMonthDay"].from({
              calendar: "gregory",
              get day() { fromReads.push("day"); return 1; },
              get monthCode() { fromReads.push("monthCode"); return "M01"; },
              get hour() { throw new Error("PlainMonthDay read hour"); },
            }, {
              get overflow() { fromReads.push("overflow"); return "reject"; },
            });
            expect(day.monthCode === "M01" && fromReads.join() === "day,monthCode,overflow", "plain from field order");
            const date = Temporal["PlainDate"].from({ year: 5785, monthCode: "M01", day: 1, calendar: "hebrew" });
            expect(date.day === 1 && date.calendarId === "hebrew", "non-ISO PlainDate.from");
            const dateTime = Temporal["PlainDateTime"].from({ calendar: "gregory", year: 2020, month: 1, day: 1, hour: 14 });
            expect(dateTime.calendarId === "gregory" && dateTime.hour === 14, "PlainDateTime.from a calendar bag");
            const yearMonth = Temporal["PlainYearMonth"].from(Temporal["PlainDate"].from("2020-01-01[u-ca=gregory]"));
            expect(yearMonth.year === 2020 && yearMonth.monthCode === "M01", "PlainYearMonth.from a Gregorian PlainDate");
            const time = Temporal["PlainTime"].from({ hour: 13, minute: 45 });
            expect(time.hour === 13 && time.minute === 45, "PlainTime.from a time bag");
            const sentinel = new Error("day getter");
            let caught;
            try {
              Temporal["PlainDate"].from({ get day() { throw sentinel; } });
            } catch (err) {
              caught = err;
            }
            expect(caught === sentinel, "plain from propagates a getter error");
            expect(
              throwsRange(() => Temporal["PlainDate"].from("invalid", { get overflow() { throw sentinel; } })),
              "plain from rejects an invalid string before reading options",
            );
            if (engine === "bun") {
              expect(
                throwsType(() => Temporal["PlainDate"].from("+275760-09-14", {
                  get overflow() { throw new TypeError("overflow getter"); },
                })),
                "plain from reads options before the final date range check",
              );
            }
            expect(
              Object.getOwnPropertyDescriptor(Temporal["ZonedDateTime"].prototype, "offset")?.get?.name === "get offset",
              "zoned getter name",
            );
            expect(Temporal["Now"].instant.name === "instant" && Temporal["Now"].timeZoneId.name === "timeZoneId", "Temporal.Now names");
            const zdt = Temporal["Instant"].fromEpochNanoseconds(0n).toZonedDateTimeISO("America/New_York");
            expect(zdt.toString().includes("America/New_York"), "instant zoned");
            expect(zdt.toString({ timeZoneName: "critical" }).includes("[!America/New_York]"), "zoned toString timeZoneName");
            expect(
              Temporal["ZonedDateTime"].from("1970-01-01T00:00:00+00:00[UTC]").equals(
                "1970-01-01T00:00:00+00:00[UTC]",
              ),
              "zoned equals string",
            );
            expect(
              Temporal["ZonedDateTime"].from("1970-01-01T00:00:00+00:00[UTC]").equals({
                year: 1970,
                month: 1,
                day: 1,
                timeZone: "UTC",
              }),
              "zoned equals bag",
            );
            expect(
              Temporal["ZonedDateTime"].from("2020-01-01T00:00:00+00:00[UTC]")
                .withCalendar("hebrew")
                .with({ era: "am", eraYear: 5781 })
                .toString()
                .includes("2020-12-19"),
              "zoned with hebrew era",
            );
            expect(Temporal["ZonedDateTime"].from(zdt).toString() === zdt.toString(), "zoned from zoned");
            expect(Temporal["Instant"].fromEpochNanoseconds(0n).toZonedDateTimeISO(zdt).toString() === zdt.toString(), "instant from zoned");
            expect(Temporal["PlainDate"].from("2020-01-01").toZonedDateTime(zdt).toString().includes("2020-01-01"), "plain date from zoned");
            expect(
              Temporal["PlainDate"].from("2020-01-01")
                .toZonedDateTime({ timeZone: "UTC", plainTime: "12:00" })
                .toString()
                .includes("T12:00"),
              "plain date bag",
            );
            expect(
              Temporal["ZonedDateTime"].from({ year: 2020, month: 1, day: 1, hour: 12, timeZone: "UTC", offset: "+00:00" })
                .toString()
                .includes("T12:00"),
              "zoned from bag offset",
            );
            expect(
              Temporal["ZonedDateTime"].from({ year: 2020, monthCode: "M01", day: 1, hour: 12, timeZone: "UTC" })
                .toString()
                .includes("T12:00"),
              "zoned from monthCode",
            );
            expect(
              Temporal["PlainDate"].from("2020-01-01").toZonedDateTime({ timeZone: "UTC", plainTime: { hour: 12 } }).toString().includes("T12:00"),
              "plain date bag object plainTime",
            );
            expect(
              throwsType(() => zdt.with(Temporal["PlainDate"].from("2020-01-01"))),
              "with plain date type",
            );
            expect(
              throwsType(() => Temporal["PlainDate"].from("2020-01-01").toZonedDateTime({ timeZone: "UTC", plainTime: {} })),
              "empty plainTime bag type",
            );
            expect(
              throwsType(() =>
                Temporal["ZonedDateTime"].from({
                  year: 2020,
                  monthCode: { toString: () => 1 },
                  day: 1,
                  hour: 12,
                  timeZone: "UTC",
                } as never),
              ),
              "monthCode non-string coercion type",
            );
            expect(
              Temporal["ZonedDateTime"].from({
                year: 2020,
                monthCode: { toString: null, valueOf: () => "M01" },
                day: 1,
                hour: 12,
                timeZone: "UTC",
              } as never)
                .toString()
                .includes("T12:00"),
              "monthCode valueOf fallback",
            );
            expect(
              throwsType(() =>
                Temporal["ZonedDateTime"].from({
                  year: 2020,
                  monthCode: { [Symbol.toPrimitive]: () => ({}) },
                  day: 1,
                  hour: 12,
                  timeZone: "UTC",
                } as never),
              ),
              "monthCode toPrimitive object type",
            );
            expect(
              Temporal["ZonedDateTime"].from({
                year: 2020,
                month: 1,
                day: 1,
                hour: 12,
                timeZone: "UTC",
                offset: { toString: null, valueOf: () => "+00:00" },
              } as never)
                .toString()
                .includes("T12:00"),
              "offset valueOf fallback",
            );
            expect(
              throwsType(() =>
                Temporal["ZonedDateTime"].from({
                  year: 2020,
                  month: 1,
                  day: 1,
                  hour: 12,
                  timeZone: "UTC",
                  offset: { toString: () => 0 },
                } as never),
              ),
              "offset non-string coercion type",
            );
            expect(throwsType(() => zdt.withPlainTime({})), "withPlainTime empty type");
            expect(
              throwsType(() => Temporal["Duration"].from({ days: 1 }).total({ unit: "hours", relativeTo: {} })),
              "total empty relativeTo type",
            );
            const ambiguous = Temporal["PlainDateTime"].from("2020-11-01T01:30:00");
            let rejected = false;
            try {
              ambiguous.toZonedDateTime("America/New_York", Object.create({ disambiguation: "reject" }));
            } catch {
              rejected = true;
            }
            expect(rejected, "inherited temporal option");
            expect(zdt.offset === "-05:00", "zoned offset getter");
            expect(!zdt.toString({ offset: "never" }).includes("-05:00"), "zoned toString offset never");
            expect(zdt.hoursInDay === 24, "zoned hoursInDay getter");
            expect(zdt.startOfDay().toString().includes("T00:00"), "zoned startOfDay");
            expect(zdt.add({ days: 1 }).toString().includes("1970-01-01"), "zoned add");
            expect(zdt.add({ days: 1 }, Object.create({ overflow: "reject" })).toString().includes("1970-01-01"), "zoned add option");
            expect(zdt.toPlainDateTime().toString().startsWith("1969-12-31T19:00"), "zoned toPlainDateTime");
            expect(Temporal["ZonedDateTime"].compare(zdt, zdt) === 0, "zoned compare");
            expect(
              Temporal["Instant"].fromEpochNanoseconds(0n).toString({ timeZone: "America/New_York" }).includes("-05:00"),
              "instant toString timeZone",
            );
            expect(Temporal["Instant"].fromEpochNanoseconds(0n).toLocaleString("en", { timeZone: "UTC" }).length > 0, "instant toLocaleString");
            expect(
              Temporal["Duration"].from({ days: 1 }).total({ unit: "hours", relativeTo: "2020-01-01T00:00:00[America/New_York]" }) === 24,
              "duration total relativeTo",
            );
            expect(
              Temporal["Duration"].from({ days: 1, hours: 2 }).toLocaleString("en", { style: "narrow" }) === "1d 2h",
              "duration toLocaleString",
            );
            expect(
              throwsType(() => Temporal["Duration"].from({ days: 1 }).toLocaleString("en", "short" as never)),
              "duration toLocaleString primitive option",
            );
            expect(
              Temporal["Duration"].from({ hours: 24 }).round({
                largestUnit: "days",
                relativeTo: "2020-03-08T00:00:00[America/Denver]",
              }).toString() === "P1DT1H",
              "duration round relativeTo",
            );
            expect(
              Temporal["Duration"].from({ hours: 24 }).round("hour" as never).hours === 24,
              "duration round string shorthand",
            );
            expect(
              Temporal["Duration"].from({ months: 1 }).round({
                largestUnit: "days",
                relativeTo: Temporal["PlainDate"].from("2020-02-01"),
              }).days === 29,
              "duration round relativeTo PlainDate",
            );
            expect(
              Temporal["Duration"].from({ months: 1 }).round({
                largestUnit: "days",
                relativeTo: { year: 2020, month: 2, day: 1 },
              }).days === 29,
              "duration round relativeTo bag",
            );
            expect(
              Temporal["Duration"].compare(Temporal["Duration"].from({ days: 1 }), Temporal["Duration"].from({ hours: 24 }), {
                relativeTo: "2020-03-08T00:00:00[America/Los_Angeles]",
              }) === -1,
              "duration compare relativeTo",
            );
            const invalidLargestReads: string[] = [];
            const invalidLargestOptions: Record<string, unknown> = {};
            for (const [key, value] of [
              ["largestUnit", "bogus"],
              ["relativeTo", "2020-01-01"],
              ["roundingIncrement", 2],
              ["roundingMode", "ceil"],
              ["smallestUnit", "hour"],
            ] as const) {
              Object.defineProperty(invalidLargestOptions, key, {
                enumerable: true,
                get() {
                  invalidLargestReads.push(key);
                  return value;
                },
              });
            }
            expect(
              throwsRange(() => Temporal["Duration"].from({ hours: 1 }).round(invalidLargestOptions)),
              "duration round invalid largestUnit",
            );
            expect(invalidLargestReads.join(",") === "largestUnit", "duration round invalid largestUnit read order");
            const invalidRelativeReads: string[] = [];
            const invalidRelativeOptions: Record<string, unknown> = {};
            for (const [key, value] of [
              ["largestUnit", "day"],
              ["relativeTo", "not-a-date"],
              ["roundingIncrement", 2],
              ["roundingMode", "ceil"],
              ["smallestUnit", "hour"],
            ] as const) {
              Object.defineProperty(invalidRelativeOptions, key, {
                enumerable: true,
                get() {
                  invalidRelativeReads.push(key);
                  return value;
                },
              });
            }
            expect(
              throwsRange(() => Temporal["Duration"].from({ hours: 1 }).round(invalidRelativeOptions)),
              "duration round invalid relativeTo",
            );
            expect(
              invalidRelativeReads.join(",") === "largestUnit,relativeTo",
              "duration round invalid relativeTo read order",
            );
            const invalidIncrementReads: string[] = [];
            const invalidIncrementOptions: Record<string, unknown> = {};
            for (const [key, value] of [
              ["largestUnit", "day"],
              ["relativeTo", undefined],
              ["roundingIncrement", 0],
              ["roundingMode", "ceil"],
              ["smallestUnit", "hour"],
            ] as const) {
              Object.defineProperty(invalidIncrementOptions, key, {
                enumerable: true,
                get() {
                  invalidIncrementReads.push(key);
                  return value;
                },
              });
            }
            expect(
              throwsRange(() => Temporal["Duration"].from({ hours: 1 }).round(invalidIncrementOptions)),
              "duration round invalid increment",
            );
            expect(
              invalidIncrementReads.join(",") === "largestUnit,relativeTo,roundingIncrement",
              "duration round invalid increment read order",
            );
            const compareFirstReads: string[] = [];
            const invalidFirstDuration: Record<string, unknown> = {};
            Object.defineProperty(invalidFirstDuration, "days", {
              enumerable: true,
              get() {
                compareFirstReads.push("one.days");
                return NaN;
              },
            });
            Object.defineProperty(invalidFirstDuration, "hours", {
              enumerable: true,
              get() {
                compareFirstReads.push("one.hours");
                return 1;
              },
            });
            const compareSecondBag: Record<string, unknown> = {};
            Object.defineProperty(compareSecondBag, "days", {
              enumerable: true,
              get() {
                compareFirstReads.push("two.days");
                return 1;
              },
            });
            const compareOptions: Record<string, unknown> = {};
            Object.defineProperty(compareOptions, "relativeTo", {
              enumerable: true,
              get() {
                compareFirstReads.push("options.relativeTo");
                return undefined;
              },
            });
            expect(
              throwsRange(() => Temporal["Duration"].compare(invalidFirstDuration, compareSecondBag, compareOptions)),
              "duration compare invalid first field",
            );
            expect(compareFirstReads.join(",") === "one.days", "duration compare invalid first field read order");
            compareFirstReads.length = 0;
            const compareSecondReads = compareFirstReads;
            const invalidSecondDuration: Record<string, unknown> = {};
            Object.defineProperty(invalidSecondDuration, "days", {
              enumerable: true,
              get() {
                compareSecondReads.push("two.days");
                return 1.5;
              },
            });
            Object.defineProperty(invalidSecondDuration, "hours", {
              enumerable: true,
              get() {
                compareSecondReads.push("two.hours");
                return 1;
              },
            });
            expect(
              throwsRange(() => Temporal["Duration"].compare({ days: 1 }, invalidSecondDuration, compareOptions)),
              "duration compare invalid second field",
            );
            expect(compareSecondReads.join(",") === "two.days", "duration compare invalid second field read order");
            compareSecondReads.length = 0;
            expect(
              throwsType(() => Temporal["Duration"].compare(1 as never, compareSecondBag, compareOptions)) &&
                compareSecondReads.length === 0,
              "duration compare primitive first stops",
            );
            expect(
              throwsRange(() => Temporal["Duration"].compare("bogus" as never, compareSecondBag, compareOptions)) &&
                compareSecondReads.length === 0,
              "duration compare invalid string first stops",
            );
            const invalidModeReads: string[] = [];
            const invalidModeOptions: Record<string, unknown> = {};
            for (const [key, value] of [
              ["largestUnit", "day"],
              ["relativeTo", undefined],
              ["roundingIncrement", 2],
              ["roundingMode", "bogus"],
              ["smallestUnit", "hour"],
            ] as const) {
              Object.defineProperty(invalidModeOptions, key, {
                enumerable: true,
                get() {
                  invalidModeReads.push(key);
                  return value;
                },
              });
            }
            expect(
              throwsRange(() => Temporal["Duration"].from({ hours: 1 }).round(invalidModeOptions)),
              "duration round invalid roundingMode",
            );
            expect(
              invalidModeReads.join(",") === "largestUnit,relativeTo,roundingIncrement,roundingMode",
              "duration round invalid roundingMode read order",
            );
            const invalidUnitReads: string[] = [];
            const invalidUnitOptions: Record<string, unknown> = {};
            for (const [key, value] of [
              ["largestUnit", "day"],
              ["relativeTo", undefined],
              ["roundingIncrement", 2],
              ["roundingMode", "ceil"],
              ["smallestUnit", "bogus"],
            ] as const) {
              Object.defineProperty(invalidUnitOptions, key, {
                enumerable: true,
                get() {
                  invalidUnitReads.push(key);
                  return value;
                },
              });
            }
            expect(
              throwsRange(() => Temporal["Duration"].from({ hours: 1 }).round(invalidUnitOptions)),
              "duration round invalid smallestUnit",
            );
            expect(
              invalidUnitReads.join(",") === "largestUnit,relativeTo,roundingIncrement,roundingMode,smallestUnit",
              "duration round invalid smallestUnit read order",
            );
            const hugeDurationReads: string[] = [];
            const hugeDurationBag: Record<string, unknown> = {};
            for (const [key, value] of [
              ["days", 1e15],
              ["hours", 1],
            ] as const) {
              Object.defineProperty(hugeDurationBag, key, {
                enumerable: true,
                get() {
                  hugeDurationReads.push(key);
                  return value;
                },
              });
            }
            expect(
              throwsRange(() => Temporal["Duration"].compare(hugeDurationBag, { days: 1 })),
              "duration compare huge finite field",
            );
            expect(hugeDurationReads.join(",") === "days,hours", "duration compare huge finite field read order");
            hugeDurationReads.length = 0;
            expect(
              throwsRange(() => Temporal["Duration"].compare({ days: 1 }, hugeDurationBag)),
              "duration compare huge finite second field",
            );
            expect(
              hugeDurationReads.join(",") === "days,hours",
              "duration compare huge finite second field read order",
            );
            const DFCtor = (Intl as unknown as Record<string, unknown>)["DurationFormat"];
            if (typeof DFCtor === "function") {
              const df = new (DFCtor as new (locale: string) => {
                format(duration: unknown): string;
                formatToParts(duration: unknown): unknown[];
              })("en");
              hugeDurationReads.length = 0;
              expect(throwsRange(() => df.format(hugeDurationBag)), "duration format huge finite field");
              expect(hugeDurationReads.join(",") === "days,hours", "duration format huge finite field read order");
              hugeDurationReads.length = 0;
              expect(throwsRange(() => df.formatToParts(hugeDurationBag)), "duration formatToParts huge finite field");
              expect(
                hugeDurationReads.join(",") === "days,hours",
                "duration formatToParts huge finite field read order",
              );
              const fractionalReads: string[] = [];
              const fractionalBag: Record<string, unknown> = {};
              for (const [key, value] of [
                ["days", 1.5],
                ["hours", 1],
              ] as const) {
                Object.defineProperty(fractionalBag, key, {
                  enumerable: true,
                  get() {
                    fractionalReads.push(key);
                    return value;
                  },
                });
              }
              expect(throwsRange(() => df.format(fractionalBag)), "duration format fractional field");
              expect(fractionalReads.join(",") === "days", "duration format fractional field read order");
              fractionalReads.length = 0;
              expect(throwsRange(() => df.formatToParts(fractionalBag)), "duration formatToParts fractional field");
              expect(
                fractionalReads.join(",") === "days",
                "duration formatToParts fractional field read order",
              );
            }
            const makeRelativeBag = (field: string, value: unknown) => {
              const reads: string[] = [];
              const bag: Record<string, unknown> = {};
              const values: Record<string, unknown> = {
                calendar: "iso8601",
                day: 1,
                hour: 12,
                microsecond: 0,
                millisecond: 0,
                minute: 0,
                month: 1,
                nanosecond: 0,
                second: 0,
                year: 2020,
              };
              values[field] = value;
              for (const key of Object.keys(values)) {
                Object.defineProperty(bag, key, {
                  enumerable: true,
                  get() {
                    reads.push(key);
                    return values[key];
                  },
                });
              }
              return { bag, reads };
            };
            const relativeInvalidCases = [
              ["calendar", "bogus", "calendar"],
              ["day", -1, "calendar,day"],
              ["hour", Infinity, "calendar,day,hour"],
              ["month", 0, "calendar,day,hour,microsecond,millisecond,minute,month"],
              [
                "monthCode",
                "bogus",
                "calendar,day,hour,microsecond,millisecond,minute,month,monthCode",
              ],
              [
                "monthCode",
                "M00L",
                "calendar,day,hour,microsecond,millisecond,minute,month,monthCode,nanosecond,second,year",
              ],
              [
                "monthCode",
                "M01L",
                "calendar,day,hour,microsecond,millisecond,minute,month,monthCode,nanosecond,second,year",
              ],
              [
                "offset",
                "bad",
                "calendar,day,hour,microsecond,millisecond,minute,month,nanosecond,offset",
              ],
              [
                "offset",
                "+00:00[UTC]",
                "calendar,day,hour,microsecond,millisecond,minute,month,nanosecond,offset",
              ],
              [
                "timeZone",
                "Bogus/Zone",
                "calendar,day,hour,microsecond,millisecond,minute,month,nanosecond,second,timeZone",
              ],
            ] as const;
            for (const [field, value, expected] of relativeInvalidCases) {
              const roundRun = makeRelativeBag(field, value);
              expect(
                throwsRange(() =>
                  Temporal["Duration"].from({ hours: 1 }).round({
                    largestUnit: "day",
                    relativeTo: roundRun.bag,
                  }),
                ),
                `duration round invalid relativeTo ${field}`,
              );
              expect(
                roundRun.reads.join(",") === expected,
                `duration round invalid relativeTo ${field} read order`,
              );
              const compareRun = makeRelativeBag(field, value);
              expect(
                throwsRange(() =>
                  Temporal["Duration"].compare(
                    Temporal["Duration"].from({ days: 1 }),
                    Temporal["Duration"].from({ days: 1 }),
                    { relativeTo: compareRun.bag },
                  ),
                ),
                `duration compare invalid relativeTo ${field}`,
              );
              expect(
                compareRun.reads.join(",") === expected,
                `duration compare invalid relativeTo ${field} read order`,
              );
            }
            for (const calendar of [
              "2020-01-01",
              "2020-01-01[u-ca=gregory]",
              "2020-01-01T00:00:00Z",
            ] as const) {
              const relativeTo = { calendar, year: 2020, month: 1, day: 1, hour: 12 };
              expect(
                Temporal["Duration"].from({ hours: 1 }).round({
                  largestUnit: "day",
                  relativeTo,
                }).toString() === "PT1H",
                `duration round ISO calendar string ${calendar}`,
              );
              expect(
                Temporal["Duration"].from({ hours: 1 }).total({ unit: "hours", relativeTo }) === 1,
                `duration total ISO calendar string ${calendar}`,
              );
              expect(
                Temporal["Duration"].compare(
                  Temporal["Duration"].from({ days: 1 }),
                  Temporal["Duration"].from({ hours: 24 }),
                  { relativeTo },
                ) === 0,
                `duration compare ISO calendar string ${calendar}`,
              );
            }
            let isoStringEraReads = 0;
            expect(
              Temporal["Duration"].from({ hours: 1 }).round({
                largestUnit: "day",
                relativeTo: {
                  calendar: "2020-01-01",
                  year: 2020,
                  month: 1,
                  day: 1,
                  hour: 12,
                  get era() {
                    isoStringEraReads += 1;
                    return "ce";
                  },
                  get eraYear() {
                    isoStringEraReads += 1;
                    return 2020;
                  },
                },
              }).toString() === "PT1H" && isoStringEraReads === 0,
              "duration round ISO calendar string skips era getters",
            );
            expect(
              Temporal["Duration"].from({ hours: 1 }).round({
                largestUnit: "day",
                relativeTo: {
                  calendar: "2020-01-01T00:00:00Z",
                  year: 2020,
                  month: 1,
                  day: 1,
                  hour: 12,
                  era: Symbol("ignored"),
                  eraYear: 2020,
                },
              }).toString() === "PT1H",
              "duration round ISO calendar string skips symbol era",
            );
            const hebrewLeap = { calendar: "hebrew", monthCode: "M05L", day: 1, hour: 12, year: 5781 };
            expect(
              Temporal["Duration"].from({ hours: 1 }).round({
                largestUnit: "day",
                relativeTo: hebrewLeap,
              }).toString() === "PT1H",
              "duration round hebrew leap month",
            );
            expect(
              Temporal["Duration"].from({ hours: 1 }).total({
                unit: "hours",
                relativeTo: { calendar: "chinese", monthCode: "M02L", day: 1, hour: 12, year: 2020 },
              }) === 1,
              "duration total chinese leap month",
            );
            expect(
              Temporal["Duration"].from({ hours: 1 }).round({
                largestUnit: "day",
                relativeTo: {
                  calendar: "ISO8601",
                  year: 2020,
                  month: 1,
                  day: 1,
                  era: Symbol("ignored"),
                  eraYear: 2020,
                },
              }).toString() === "PT1H",
              "duration round ISO calendar alias skips era",
            );
            expect(
              Temporal["ZonedDateTime"].from({
                calendar: "Iso8601",
                year: 2020,
                month: 1,
                day: 1,
                hour: 12,
                timeZone: "UTC",
                era: Symbol("ignored"),
                eraYear: 2020,
              })
                .toString()
                .includes("T12:00"),
              "zoned from ISO calendar alias skips era",
            );
            let totalUnitReads = 0;
            const invalidTotalRelative: Record<string, unknown> = {
              relativeTo: "not-a-date",
              get unit() {
                totalUnitReads += 1;
                throw new SyntaxError("unit getter ran");
              },
            };
            expect(
              throwsRange(() => Temporal["Duration"].from({ hours: 1 }).total(invalidTotalRelative)),
              "duration total invalid relativeTo before unit",
            );
            expect(totalUnitReads === 0, "duration total invalid relativeTo unit read order");
            let totalMissingUnitReads = 0;
            const missingTotalRelative: Record<string, unknown> = {
              relativeTo: { calendar: "iso8601", year: 2020, month: 1 },
              get unit() {
                totalMissingUnitReads += 1;
                throw new SyntaxError("unit getter ran");
              },
            };
            expect(
              throwsType(() => Temporal["Duration"].from({ hours: 1 }).total(missingTotalRelative)),
              "duration total missing relativeTo field before unit",
            );
            expect(totalMissingUnitReads === 0, "duration total missing relativeTo field unit read order");
            let totalMonthCodeUnitReads = 0;
            const monthCodeTotalRelative: Record<string, unknown> = {
              relativeTo: { calendar: "iso8601", year: 2020, monthCode: "M13", day: 1 },
              get unit() {
                totalMonthCodeUnitReads += 1;
                throw new SyntaxError("unit getter ran");
              },
            };
            expect(
              throwsRange(() => Temporal["Duration"].from({ hours: 1 }).total(monthCodeTotalRelative)),
              "duration total invalid monthCode before unit",
            );
            expect(
              totalMonthCodeUnitReads === 0,
              "duration total invalid monthCode unit read order",
            );
            const totalLeapRun = makeRelativeBag("monthCode", "M00L");
            let totalLeapUnitReads = 0;
            const totalLeapOptions: Record<string, unknown> = {
              relativeTo: totalLeapRun.bag,
              get unit() {
                totalLeapUnitReads += 1;
                return "hours";
              },
            };
            expect(
              throwsRange(() => Temporal["Duration"].from({ hours: 1 }).total(totalLeapOptions)),
              "duration total invalid leap monthCode",
            );
            expect(
              totalLeapRun.reads.join(",") ===
                "calendar,day,hour,microsecond,millisecond,minute,month,monthCode,nanosecond,second,year" &&
                totalLeapUnitReads === 0,
              "duration total invalid leap monthCode read order",
            );
            expect(
              Temporal["PlainDate"].from("2020-01-01")
                .toLocaleString("en", { calendar: "iso8601", weekday: "long" })
                .includes("Wednesday"),
              "plain date toLocaleString weekday",
            );
            expect(
              throwsType(() => zdt.with(new Temporal["PlainYearMonth"](2020, 1, "gregory", 1))),
              "with plain year month type",
            );
            expect(
              throwsType(() => zdt.with(new Temporal["PlainMonthDay"](1, 1, "gregory", 2020))),
              "with plain month day type",
            );
            expect(
              new Temporal["PlainYearMonth"](2020, 1, "gregory", 1).toLocaleString("en", { calendar: "gregory" }) ===
                "1/2020",
              "plain year month gregory toLocaleString",
            );
            expect(
              new Temporal["PlainMonthDay"](1, 1, "gregory", 2020).toLocaleString("en", { calendar: "gregory" }) ===
                "1/1",
              "plain month day gregory toLocaleString",
            );
            for (const [plain, expected] of [
              [Temporal["PlainDate"].from("2020-01-01"), "2020-01-01"],
              [Temporal["PlainDateTime"].from("2020-01-01T00:00:00"), "2020-01-01, 12:00:00 AM"],
              [Temporal["PlainTime"].from("12:00:00"), "12:00:00 PM"],
              [Temporal["PlainYearMonth"].from("2020-01"), "2020-01"],
              [Temporal["PlainMonthDay"].from("01-01"), "01-01"],
            ] as const) {
              expect(plain.toLocaleString("en", { calendar: "iso8601" }) === expected, "plain toLocaleString");
            }
            const wrappedTemporalMethods = [
              Temporal["Duration"].prototype.round,
              Temporal["Duration"].prototype.toLocaleString,
              Temporal["Duration"].compare,
              Temporal["PlainDate"].prototype.toLocaleString,
              Temporal["PlainDateTime"].prototype.toLocaleString,
              Temporal["PlainTime"].prototype.toLocaleString,
              Temporal["PlainYearMonth"].prototype.toLocaleString,
              Temporal["PlainMonthDay"].prototype.toLocaleString,
            ];
            for (const method of wrappedTemporalMethods) {
              expect(
                !Object.hasOwn(method, "prototype") && throwsType(() => new (method as new () => unknown)()),
                "temporal method non-constructible",
              );
            }
            let missingZoneReads = 0;
            expect(
              throwsType(() =>
                Temporal["PlainDate"].from("2020-01-01").toZonedDateTime({
                  get plainTime() {
                    missingZoneReads += 1;
                    return "12:00";
                  },
                } as never),
              ) && missingZoneReads === 0,
              "plain date zoned missing timeZone skips plainTime",
            );
            let invalidZoneReads = 0;
            expect(
              throwsRange(() =>
                Temporal["PlainDate"].from("2020-01-01").toZonedDateTime({
                  timeZone: "Invalid/Zone",
                  get plainTime() {
                    invalidZoneReads += 1;
                    return "12:00";
                  },
                } as never),
              ) && invalidZoneReads === 0,
              "plain date zoned invalid timeZone skips plainTime",
            );
            const zOwn = Temporal["Instant"].fromEpochNanoseconds(0n).toZonedDateTimeISO("UTC");
            Object.defineProperty(zOwn, "timeZone", {
              configurable: true,
              get() {
                return "America/New_York";
              },
            });
            Object.defineProperty(zOwn, "plainTime", {
              configurable: true,
              get() {
                return "12:00";
              },
            });
            expect(
              Temporal["PlainDate"].from("2020-01-01").toZonedDateTime(zOwn).toString() ===
                "2020-01-01T12:00:00-05:00[America/New_York]",
              "plain date zoned own plainTime",
            );
            let ownPlainReads = 0;
            const zOwnPlainOnly = Temporal["Instant"].fromEpochNanoseconds(0n).toZonedDateTimeISO("UTC");
            Object.defineProperty(zOwnPlainOnly, "plainTime", {
              configurable: true,
              get() {
                ownPlainReads += 1;
                return "12:00";
              },
            });
            expect(
              Temporal["PlainDate"].from("2020-01-01").toZonedDateTime(zOwnPlainOnly).toString() ===
                "2020-01-01T00:00:00+00:00[UTC]" && ownPlainReads === 0,
              "plain date zoned own plainTime ignored without own timeZone",
            );
            const proxyProto = new Proxy(Object.create(null), {
              get(_target, prop) {
                return prop === "plainTime" ? "12:00" : undefined;
              },
              has() {
                return false;
              },
            });
            const zProxyPlain = Object.setPrototypeOf(
              Temporal["Instant"].fromEpochNanoseconds(0n).toZonedDateTimeISO("UTC"),
              proxyProto,
            );
            Object.defineProperty(zProxyPlain, "timeZone", { configurable: true, value: "UTC" });
            expect(
              Temporal["PlainDate"].from("2020-01-01").toZonedDateTime(zProxyPlain).toString().includes("T12:00"),
              "plain date zoned proxy plainTime get",
            );
            expect(zdt.withTimeZone(zdt).toString() === zdt.toString(), "withTimeZone zoned");
            expect(
              Temporal["PlainDateTime"].from("2020-01-01T00:00:00")
                .toZonedDateTime("America/New_York")
                .toString()
                .includes("2020-01-01"),
              "plain datetime zoned",
            );
            const RealSymbol = Symbol;
            const symbolPrimitive = RealSymbol.toPrimitive;
            let symbolMonthOk = false;
            let symbolDateOk = false;
            try {
              (globalThis as unknown as { Symbol: unknown }).Symbol = function FakeSymbol() {};
              symbolMonthOk = Temporal["ZonedDateTime"].from({
                year: 2020,
                monthCode: { [symbolPrimitive]: () => "M01" },
                day: 1,
                hour: 12,
                timeZone: "UTC",
              } as never)
                .toString()
                .includes("T12:00");
              symbolDateOk = new Date({ [symbolPrimitive]: () => 0 } as never).getTime() === 0;
            } finally {
              (globalThis as unknown as { Symbol: unknown }).Symbol = RealSymbol;
            }
            expect(symbolMonthOk && symbolDateOk, "captured Symbol.toPrimitive");
          }
          expect(
            Date.parse({ toString: () => "2020-01-01T00:00:00Z", valueOf: () => 0 } as never) === 1577836800000,
            "date parse tostring",
          );
          process.env.TZ = "America/New_York";
          expect(new Date(0).getHours() === 19, "TZ getHours");
          nodeEnv.TZ = "UTC";
          expect(new Date(0).getHours() === 0, "node:process env import TZ");
          nodeEnv.TZ = "America/New_York";
          expect(new Date(0).getHours() === 19, "node:process env import TZ restore");
          expect(String(new Date(0)).includes("GMT-0500"), "TZ toString");
          expect(new Date(0).getTimezoneOffset() === 300, "TZ offset");
          expect(Date.parse("2020-01-01T00:00:00") === 1577854800000, "TZ parse");
          expect(new Date("2020-01-01T00:00:00").getHours() === 0, "TZ new Date string");
          expect(new Date(2020, 0, 1).getHours() === 0, "TZ new Date fields");
          expect(new Date(0).getYear() === 69, "TZ getYear");
          process.env.TZ = { toString: () => "UTC", valueOf: () => "America/New_York" } as never;
          expect(new Date(0).getHours() === 0 && new Date(0).getTimezoneOffset() === 0, "TZ coercion");
          Object.defineProperty(process.env, "TZ", {
            value: "UTC",
            writable: true,
            enumerable: true,
            configurable: true,
          });
          expect(new Date(0).getHours() === 0, "TZ defineProperty");
          process.env.TZ = "America/New_York";
          expect(new Date(0).getHours() === 19, "TZ after defineProperty");
          delete process.env.TZ;
          expect(process.env.TZ === undefined && new Date(0).getTimezoneOffset() !== 300, "TZ delete");
          process.env.TZ = "UTC";
          process.env["TEAR_INTL_ROUND_TRIP"] = "1";
          expect(process.env["TEAR_INTL_ROUND_TRIP"] === "1", "env round trip");
          delete process.env["TEAR_INTL_ROUND_TRIP"];
          return "ok";
        } finally {
          if (prevTz === undefined) delete process.env.TZ;
          else process.env.TZ = prevTz;
        }
      }),
    observe: () => Effect.succeed({}),
  });
  return test({
    id: "effect-intl",
    maxSteps: 2,
    hosts: { app },
    choices: () => [choice({ app: { kind: "go" } })],
    act(w, action) {
      w.hosts.app.send(action.app);
    },
    check() {},
  });
}
