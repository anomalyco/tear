// A pure effectHost whose act only logs through Effect.logInfo: the engine's first timezone and
// date work must not trip the native CLOCK_REALTIME watch.
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: (_action: { kind: "go" }) => Effect.logInfo("hello"),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-log",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
