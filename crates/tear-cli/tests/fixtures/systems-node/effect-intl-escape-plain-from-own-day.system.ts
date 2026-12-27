// PlainMonthDay.from reads an own day getter even on a real PlainDate.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
const date = new T.PlainDate(2020, 1, 1);
Object.defineProperty(date, "day", {
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return 1;
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => T.PlainMonthDay.from(date)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-plain-from-own-day",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
