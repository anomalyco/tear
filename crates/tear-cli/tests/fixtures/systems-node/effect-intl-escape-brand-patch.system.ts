// Patching ZonedDateTime.prototype's brand getter at module load must not defeat the brand check.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const T = (globalThis as { Temporal: any }).Temporal;
Object.defineProperty(T.ZonedDateTime.prototype, "epochNanoseconds", {
  configurable: true,
  get() {
    return 0n;
  },
});
const fake = Object.create(T.ZonedDateTime.prototype, {
  timeZone: {
    get() {
      const db = new Database(":memory:");
      db.query("SELECT unixepoch('subsec') AS t").get();
      db.close();
      return "UTC";
    },
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => T.PlainDate.from("2020-01-01").toZonedDateTime(fake)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-brand-patch",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
