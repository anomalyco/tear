import { defineConfig } from "vitest/config";
import { tearVitestPlugin } from "./src/index.ts";

export default defineConfig({
  plugins: [tearVitestPlugin({ failOnLeakedTimers: true })],
  test: {
    include: ["test/planted/lifecycle-hooks.dst.test.ts"],
    sequence: {
      hooks: "list",
    },
    testTimeout: 50,
    hookTimeout: 50,
  },
});
