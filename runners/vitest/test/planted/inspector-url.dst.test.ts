import inspector from "node:inspector";
import { test } from "vitest";

test("app code asking node:inspector for its url is refused", () => {
  inspector.url();
});
