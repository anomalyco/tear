import { test } from "@tear/mbt";
import { js } from "../../src/js/index.ts";

// An app with one timer at 400 ms that records whether it fired, so a step
// that advances the clock can be checked against the target it asked for.
const app = js<{ fired: boolean }, unknown, { fired: boolean }>({
  start: () => {
    const state = { fired: false };
    setTimeout(() => {
      state.fired = true;
    }, 400);
    return state;
  },
  observe: (a) => ({ fired: a.fired }),
});

export default test({
  hosts: { app },
  id: "advance-probe",
  maxSteps: 1,
  choices: () => [],
});
