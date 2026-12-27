// Duration.compare second duration bag must be snapshotted outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const second: Record<string, unknown> = {};
Object.defineProperty(second, "days", {
  enumerable: true,
  configurable: true,
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return 2;
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => T.Duration.compare({ days: 1 }, second)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-duration-compare-bag-second",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
