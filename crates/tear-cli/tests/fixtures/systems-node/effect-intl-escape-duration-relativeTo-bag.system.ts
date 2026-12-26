// relativeTo bag fields must be read outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const relativeTo: Record<string, unknown> = { month: 1, day: 1, timeZone: "UTC" };
Object.defineProperty(relativeTo, "year", {
  enumerable: true,
  configurable: true,
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return 2020;
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () =>
    Effect.sync(() =>
      T.Duration.from({ hours: 24 }).round({ largestUnit: "days", relativeTo }),
    ),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-duration-relativeTo-bag",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
