import { defineConfig } from "vitest/config";
import { tearVitestPlugin } from "./src/index.ts";

export default defineConfig({
  plugins: [tearVitestPlugin()],
  test: {
    name: "dst-planted",
    include: ["test/planted/**/*.dst.test.ts"],
  },
});
