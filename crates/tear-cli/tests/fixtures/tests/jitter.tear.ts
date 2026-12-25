/**
 * A client that retries after a random delay, and a check some delays fail. Which run fails depends
 * only on Math.random, so its export must draw the same values as `tear test` did.
 */

import { assert, choice, host, test } from "@tear/mbt";

type Act = { op: "Retry" };

const client = host<{ delays: number[] }, Act, null, number[]>({
  clock: "virtual",
  open: () => ({ delays: [] }),
  act(app) {
    app.delays.push(Math.random());
    return null;
  },
  observe: (app) => [...app.delays],
});

export default test<Act, undefined, { client: typeof client }>({
  id: "jitter-ts",
  maxSteps: 3,
  hosts: { client },
  choices: () => [choice({ op: "Retry" })],
  act(w, action) {
    w.hosts.client.send(action);
  },
  check(w) {
    for (const delay of w.snapshots.client) assert(delay >= 0.2, "jitter-floor", `delay ${delay}`);
  },
});
