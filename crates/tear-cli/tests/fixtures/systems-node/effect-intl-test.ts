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

export function effectIntlSystem(engine: "bun" | "node") {
  const app = effectHost({
    engine,
    layer: (tear) => tear.runtime,
    act: () =>
      Effect.sync(() => {
        const prevTz = process.env.TZ;
        try {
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
          const Temporal = (globalThis as { Temporal?: Record<string, any> }).Temporal;
          if (Temporal !== undefined) {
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
                relativeTo: "2020-03-08T00:00:00[America/New_York]",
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
                relativeTo: "2020-03-08T00:00:00[America/New_York]",
              }) === -1,
              "duration compare relativeTo",
            );
            expect(
              Temporal["PlainDate"].from("2020-01-01")
                .toLocaleString("en", { calendar: "iso8601", weekday: "long" })
                .includes("Wednesday"),
              "plain date toLocaleString weekday",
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
            expect(zdt.withTimeZone(zdt).toString() === zdt.toString(), "withTimeZone zoned");
            expect(
              Temporal["PlainDateTime"].from("2020-01-01T00:00:00")
                .toZonedDateTime("America/New_York")
                .toString()
                .includes("2020-01-01"),
              "plain datetime zoned",
            );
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
