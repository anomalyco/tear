/** Two local-host tests in one file: the default first, then a named one. */

import { choice, host, test } from "../../src/index.ts";

type Inner = { op: "Inc" } | { op: "Reset" };
type Act = { counter: Inner };

const counter = host<{ n: number }, Inner, number, number>({
  open: () => ({ n: 0 }),
  act: (app, action) => {
    if (action.op === "Inc") app.n += 1;
    else app.n = 0;
    return app.n;
  },
  observe: (app) => app.n,
});

export default test<Act, undefined, { counter: typeof counter }, readonly ["llm"]>({
  id: "a-test",
  description: "the default test",
  maxSteps: 3,
  services: ["llm"],
  concurrency: 2,
  allowPending: true,
  hosts: { counter },
  choices: () => [choice({ counter: { op: "Inc" } })],
});

export const second = test<Act, undefined, { counter: typeof counter }>({
  id: "b-test",
  hosts: { counter },
  choices: () => [choice({ counter: { op: "Reset" } })],
});
