import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const expect = (cond: boolean, message: string) => {
  if (!cond) throw new Error(message);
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
          expect(String(new Date(0)).includes("GMT-0500"), "TZ toString");
          expect(new Date(0).getTimezoneOffset() === 300, "TZ offset");
          expect(Date.parse("2020-01-01T00:00:00") === 1577854800000, "TZ parse");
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
