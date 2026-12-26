// A real ZonedDateTime's own plainTime getter must be read outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const zdt = T.Instant.fromEpochNanoseconds(0n).toZonedDateTimeISO("UTC");
Object.defineProperty(zdt, "timeZone", {
  configurable: true,
  get() {
    return "America/New_York";
  },
});
Object.defineProperty(zdt, "plainTime", {
  configurable: true,
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return "12:00";
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => T.PlainDate.from("2020-01-01").toZonedDateTime(zdt)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-zdt-plaintime-getter",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
