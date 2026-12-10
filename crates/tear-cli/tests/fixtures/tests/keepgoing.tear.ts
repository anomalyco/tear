/** Two failing checks with different identities, so `--keep-going` reports both. */

import { assert, choice, host, test } from "@tear/mbt";

type Act = { op: "BadA" } | { op: "BadB" } | { op: "Good" };
interface App {
  a: boolean;
  b: boolean;
}

const appHost = host<App, Act, null, { a: boolean; b: boolean }>({
  open: () => ({ a: false, b: false }),
  act(app, action) {
    if (action.op === "BadA") app.a = true;
    if (action.op === "BadB") app.b = true;
    return null;
  },
  observe: (app) => ({ a: app.a, b: app.b }),
});

export default test<Act, undefined>({
  id: "keep-going-ts",
  description: "two distinct failing identities",
  maxSteps: 1,
  hosts: { app: appHost },
  choices: () => [choice({ op: "BadA" }), choice({ op: "BadB" }), choice({ op: "Good" })],
  act(w, action) {
    w.hosts.app.send(action);
  },
  check(w) {
    assert(!w.apps.app.a, "bad-a");
    assert(!w.apps.app.b, "bad-b");
  },
});
