import { test } from "vitest";

test.fails("leaked timer must not satisfy test.fails", () => {
  setTimeout(() => {}, 60_000);
});
