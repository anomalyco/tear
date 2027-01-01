import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/node/index.ts";

// Always fails, and says how the modules that `REPLAY_PROBE` tries to load turned out.
propTest(
  "says what it loads",
  { seed: 1n, maxRuns: 1, failureDir: "none" },
  property(gen.constant(1), async () => {
    const { probe } = await import(process.env.REPLAY_PROBE!);
    throw new Error("node loads: " + (await probe()));
  }),
);
