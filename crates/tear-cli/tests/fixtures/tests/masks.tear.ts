/** A known bug: `Risky` reports it when the planted bug is on. */

import { assert, choice, host, knownBug, test } from "@tear/mbt";

type Act = { op: "Risky" } | { op: "Safe" };
interface App {
  bug: string | undefined;
  safe: number;
}

const appHost = host<App, Act, { safe: number }, { safe: number }>({
  open: (ctx) => ({ bug: ctx.bug, safe: 0 }),
  act(app, action) {
    if (action.op === "Risky" && app.bug === "known-flaky") knownBug("known-flaky", { issue: "TICKET-1" });
    if (action.op === "Safe") app.safe += 1;
    return { safe: app.safe };
  },
  observe: (app) => ({ safe: app.safe }),
});

export default test<Act, undefined>({
  id: "masks-ts",
  description: "a known bug under each masks mode",
  maxSteps: 3,
  bug: "known-flaky",
  hosts: { app: appHost },
  choices: () => [choice({ op: "Risky" }), choice({ op: "Safe" })],
  act(w, action) {
    w.hosts.app.send(action);
  },
  check(w) {
    assert(w.apps.app.safe >= 0, "safe-non-negative");
  },
});
