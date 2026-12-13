import { test } from "@tear/mbt";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";

const app = js<{
  probe: string | null;
  tz: string | null;
  bunOptions: string | null;
  preload: string | null;
}>({
  runtime: builtins(),
  start: () => ({
    probe: process.env["TEAR_PROBE"] ?? null,
    tz: process.env["TZ"] ?? null,
    bunOptions: process.env["BUN_OPTIONS"] ?? null,
    preload: process.env["TEAR_PRELOAD_MARKER"] ?? null,
  }),
  observe: (a) => a,
});

export default test({
  hosts: { app },
  id: "env-probe",
  maxSteps: 1,
  choices: () => [],
  act() {},
});
