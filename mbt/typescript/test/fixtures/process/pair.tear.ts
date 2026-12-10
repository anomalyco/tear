/** A two-host process test fixture: hosts that serve themselves, preloads, a service and a test. */

import { test, type ProcessHost } from "../../../src/index.ts";

const a: ProcessHost = { serve: async () => {}, dynamic: ["a:*"], preload: ["./pair.tear.ts"] };
const b: ProcessHost = { serve: async () => {} };

export default test<{ a: { kind: "go" } }, { prompts: number }, { a: ProcessHost; b: ProcessHost }, readonly ["llm"]>({
  id: "pair",
  description: "two hosts and a service",
  maxSteps: 4,
  bug: "race",
  services: ["llm"],
  hosts: { a, b },
  links: { a: ["b", "llm"] },
  horizonMs: 100,
  state: () => ({ prompts: 0 }),
  choices: () => [],
  check: (w) => {
    w.state.prompts;
  },
});
