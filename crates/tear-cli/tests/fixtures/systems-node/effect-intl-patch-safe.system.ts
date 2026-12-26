// Patched WeakMap/Array primordials must not be invoked inside authorization and hide clock reads.
import { Effect } from "effect";
import { choice, test } from "@tear/mbt";
import { effectHost } from "@tear/host/effect";

let calls = 0;
let poisonCalls = 0;
const weakMapSet = WeakMap.prototype.set;
const weakMapDelete = WeakMap.prototype.delete;
WeakMap.prototype.set = function (this: WeakMap<object, unknown>, key: object, value: unknown) {
  calls += 1;
  return weakMapSet.call(this, key, value);
};
WeakMap.prototype.delete = function (this: WeakMap<object, unknown>, key: object) {
  calls += 1;
  return weakMapDelete.call(this, key);
};
const arrayPush = Array.prototype.push;
Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
  calls += 1;
  return arrayPush.apply(this, items);
};

const app = effectHost({
  engine: "bun",
  layer: (tear) => tear.runtime,
  act: () =>
    Effect.sync(() => {
      calls = 0;
      poisonCalls = 0;
      new Intl.DateTimeFormat("en", { timeZone: "UTC" }).format(0);
      (globalThis as { Temporal: any }).Temporal.Duration.from({ days: 1 }).total({ unit: "hours" });
      try {
        Object.defineProperty(process.env, "TZ", {
          enumerable: true,
          configurable: true,
          value: {
            toString() {
              Object.defineProperty(Object.prototype, "writable", {
                configurable: true,
                get() {
                  poisonCalls += 1;
                  return true;
                },
              });
              return "UTC";
            },
          },
        });
      } catch {
        // The poisoned prototype getter must not be read; rejecting the incomplete descriptor is fine.
      } finally {
        delete (Object.prototype as { writable?: unknown }).writable;
      }
      if (calls > 0) throw new Error(`patched primitive called inside auth: ${calls}`);
      if (poisonCalls > 0) throw new Error(`prototype getter called during env defineProperty: ${poisonCalls}`);
      return "ok";
    }),
  observe: () => Effect.succeed({}),
});

export default test({
  id: "effect-intl-patch-safe",
  maxSteps: 2,
  hosts: { app },
  choices: () => [choice({ app: { kind: "go" } })],
  act(w, action) {
    w.hosts.app.send(action.app);
  },
  check() {},
});
