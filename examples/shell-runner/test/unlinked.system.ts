/** The runner with no link to the `shell` service: every subprocess it starts is unhooked traffic. */
import { test } from "@anomaly/tear/mbt";
import { shellRunnerTest } from "../runner.system.ts";

export default test({
  ...shellRunnerTest,
  id: "shell-runner-unlinked",
  description: "the runner without its link to the shell service",
  links: {},
});
