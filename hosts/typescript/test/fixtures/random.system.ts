import { choice, env, test } from "@tear/mbt";
import { js } from "../../src/js/index.ts";

interface Drawn {
  readonly random: number;
  readonly uuid: string;
}

/** An app that draws its random values once, as it starts. */
const app = () =>
  js<Drawn, never, Drawn>({
    start: () => ({ random: Math.random(), uuid: crypto.randomUUID() }),
    act: () => null,
    observe: (drawn) => drawn,
  });

/** Restarts `a`, moves the clock, then restarts `b` and `a` again. */
const STEPS = [env.restart("a"), env.advance(5), env.restart("b"), env.restart("a")];

export default test({
  id: "random-probe",
  hosts: { a: app(), b: app() },
  maxSteps: STEPS.length,
  choices: (w) => STEPS.slice(w.step - 1, w.step).map((step) => choice(step)),
});
