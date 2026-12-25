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
          expect(new Intl.RelativeTimeFormat("ja").format(-1, "day").length > 0, "relative time");
          const sparse: string[] = [];
          sparse[1] = "en";
          expect(new Intl.RelativeTimeFormat(sparse).format(-1, "day").length > 0, "sparse locales");
          expect(new Intl.RelativeTimeFormat({ 0: "ja", length: 1 } as never).format(-1, "day").length > 0, "array-like locales");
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
          expect(throwsType(() => new Date({ [Symbol.toPrimitive]: () => ({}) } as never)), "date toPrimitive object");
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
            const zdt = Temporal["Instant"].fromEpochNanoseconds(0n).toZonedDateTimeISO("America/New_York");
            expect(zdt.toString().includes("America/New_York"), "instant zoned");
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
          nodeEnv.TZ = "America/New_York";
          expect(new Date(0).getHours() === 19, "node:process env import TZ");
          expect(String(new Date(0)).includes("GMT-0500"), "TZ toString");
          expect(new Date(0).getTimezoneOffset() === 300, "TZ offset");
          expect(Date.parse("2020-01-01T00:00:00") === 1577854800000, "TZ parse");
          expect(new Date("2020-01-01T00:00:00").getHours() === 0, "TZ new Date string");
          expect(new Date(2020, 0, 1).getHours() === 0, "TZ new Date fields");
          expect(new Date(0).getYear() === 69, "TZ getYear");
          process.env.TZ = { toString: () => "UTC", valueOf: () => "America/New_York" } as never;
          expect(new Date(0).getHours() === 0 && new Date(0).getTimezoneOffset() === 0, "TZ coercion");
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
