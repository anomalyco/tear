/** A single-file component test: one page host and its test. */

import { test, type ProcessHost } from "../../../src/index.ts";

const page: ProcessHost & { kind: "tear-browser-host" } = { kind: "tear-browser-host", serve: async () => {} };

export default test({
  id: "component-counter",
  description: "a counter page",
  services: ["notes"],
  hosts: { page },
  horizonMs: 0,
  state: () => ({ clicks: 0 }),
  choices: () => [],
  check: () => {},
});

export function mount(root: HTMLElement): void {
  root.textContent = "hi";
}
