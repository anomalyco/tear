// Non-ISO ZonedDateTime.with era fields must be read outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const zdt = T.ZonedDateTime.from("2020-01-01T00:00:00+00:00[UTC]").withCalendar("hebrew");
const bag: Record<string, unknown> = { eraYear: 5781 };
Object.defineProperty(bag, "era", {
  enumerable: true,
  configurable: true,
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return "am";
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => zdt.with(bag)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-hebrew-era",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
