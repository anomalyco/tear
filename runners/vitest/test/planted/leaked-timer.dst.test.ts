import { test } from "vitest";

test("planted leaked ref'd timer", () => {
  setTimeout(() => {
    // intentionally leaked
  }, 5000);
});
