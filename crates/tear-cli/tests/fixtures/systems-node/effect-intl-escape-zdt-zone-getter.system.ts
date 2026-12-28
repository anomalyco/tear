// A real ZonedDateTime's own timeZone getter must be read outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const zdt = T.Instant.fromEpochNanoseconds(0n).toZonedDateTimeISO("UTC");
Object.defineProperty(zdt, "timeZone", {
  configurable: true,
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return "America/New_York";
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => T.PlainDate.from("2020-01-01").toZonedDateTime(zdt)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-zdt-zone-getter",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
