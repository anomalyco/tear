import { test } from "@tear/mbt";
import { js } from "../../src/js/index.ts";

/** An app that answers each action with the action, and shows the last one. */
const app = js<{ last: string }, string, string>({
  start: () => ({ last: "" }),
  act: (a, text) => (a.last = text),
  observe: (a) => a.last,
});

export default test({
  id: "echo",
  hosts: { app },
  maxSteps: 1,
  choices: () => [],
});
