import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/node/index.ts";

// Always fails, and says what this process does with TypeScript that node loads by itself.
propTest(
  "loads an enum",
  { seed: 1n, maxRuns: 1, failureDir: "none" },
  property(gen.constant(1), async () => {
    const file = new URL("./node-enum.mts", import.meta.url).href;
    const loaded = await import(file).then(
      () => "loaded",
      (error: NodeJS.ErrnoException) => error.code,
    );
    throw new Error(`node types: ${process.features.typescript}, enum: ${loaded}`);
  }),
);
