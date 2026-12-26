// Duration.compare options/relativeTo getters must run outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const first = T.Duration.from({ days: 1 });
const second = T.Duration.from({ hours: 24 });
const options: Record<string, unknown> = {};
Object.defineProperty(options, "relativeTo", {
  enumerable: true,
  configurable: true,
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return "2020-01-01T00:00:00[UTC]";
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => T.Duration.compare(first, second, options)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-duration-compare-relativeTo",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
