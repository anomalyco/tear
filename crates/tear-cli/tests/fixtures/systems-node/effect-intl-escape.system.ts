// A fake ZonedDateTime must not be treated as branded: its getter runs outside the authorization,
// so a native clock read inside it still fails the watch.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const fake = Object.create((globalThis as { Temporal: { ZonedDateTime: { prototype: object } } }).Temporal.ZonedDateTime.prototype, {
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
  act: () =>
    Effect.sync(() =>
      (globalThis as { Temporal: { PlainDate: { from(s: string): { toZonedDateTime(z: unknown): unknown } } } }).Temporal.PlainDate.from(
        "2020-01-01",
      ).toZonedDateTime(fake),
    ),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
