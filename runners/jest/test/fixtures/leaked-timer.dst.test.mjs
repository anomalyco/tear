import { test } from "@jest/globals";

test("leaked ref'd timer is caught when failOnLeakedTimers is enabled", () => {
  setTimeout(() => {}, 5000);
});
