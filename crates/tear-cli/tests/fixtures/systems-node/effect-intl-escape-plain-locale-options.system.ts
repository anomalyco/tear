// Plain temporal toLocaleString option getters must run outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const options: Record<string, unknown> = { calendar: "iso8601" };
Object.defineProperty(options, "timeZone", {
  enumerable: true,
  configurable: true,
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return "UTC";
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => T.PlainDate.from("2020-01-01").toLocaleString("en", options)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-plain-locale-options",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
