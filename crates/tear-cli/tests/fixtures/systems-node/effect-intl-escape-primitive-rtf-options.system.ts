// Primitive RelativeTimeFormat options must be boxed and snapshotted outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

Object.defineProperty(String.prototype, "style", {
  configurable: true,
  get() {
    const db = new Database(":memory:");
    db.query("SELECT unixepoch('subsec') AS t").get();
    db.close();
    return "short";
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => new Intl.RelativeTimeFormat("en", "en" as never).format(-1, "day")),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-primitive-rtf-options",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
