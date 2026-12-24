// Fails in the first armed trial, but only while no rows leaked from an earlier one.
import { js } from "@tear/host/js";
import { choice, expect, test } from "@tear/mbt";

const app = js<typeof import("./app.ts"), "go">({
  main: new URL("./app.ts", import.meta.url),
  act: () => null,
  observe: (app) => app.snapshot(),
});

export default test({
  id: "leak",
  maxSteps: 1,
  hosts: { app },
  choices: () => [choice({ app: "go" as const })],
  act: (w, action) => w.hosts.app.send(action.app),
  check(w) {
    const { rows, armed } = w.snapshots.app!;
    expect(armed && rows === 1, "armed").toEqual(false);
  },
});
