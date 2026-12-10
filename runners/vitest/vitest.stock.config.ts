import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const setupFile = fileURLToPath(new URL("./src/setup.ts", import.meta.url));

export default defineConfig({
  test: {
    name: "stock-fail-loud",
    pool: "forks",
    setupFiles: [setupFile],
    include: ["test/planted/stock-pool-fail.test.ts"],
  },
});
