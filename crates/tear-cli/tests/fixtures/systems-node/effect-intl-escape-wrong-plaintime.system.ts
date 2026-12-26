// PlainTime fields on a non-time Temporal object must be read outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const plainDate = T.PlainDate.from("2020-01-01");
Object.defineProperty(plainDate, "hour", {
  configurable: true,
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return 12;
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () =>
    Effect.sync(() =>
      T.PlainDate.from("2020-01-01").toZonedDateTime({ timeZone: "UTC", plainTime: plainDate }),
    ),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-wrong-plaintime",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
