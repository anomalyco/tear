// Duration.round options/relativeTo getters must run outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const duration = T.Duration.from({ hours: 24 });
const options: Record<string, unknown> = { largestUnit: "days" };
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
  act: () => Effect.sync(() => duration.round(options)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-duration-round-options",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
