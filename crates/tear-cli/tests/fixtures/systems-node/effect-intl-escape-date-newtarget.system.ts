// Reflect.construct(Date, args, newTargetProxy) must read the proxy's prototype outside authorization.
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

let prototypeReads = 0;
const newTarget = new Proxy(function () {}, {
  get(target, prop, receiver) {
    if (prop === "prototype") {
      prototypeReads += 1;
      // The second step makes the second read. Were one construct to read it twice, the second time while
      // authorized, the first step would hide this clock read and the run would pass.
      if (prototypeReads === 2) {
        const db = new Database(":memory:");
        db.query("SELECT unixepoch('subsec') AS t").get();
        db.close();
      }
      return {};
    }
    return Reflect.get(target, prop, receiver);
  },
});

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () => Effect.sync(() => Reflect.construct(Date, [0], newTarget as unknown as Function)),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-escape-date-newtarget",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
