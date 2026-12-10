import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkgRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export default defineConfig({
  resolve: {
    alias: [
      { find: "@tear/pbt/vitest", replacement: resolve(pkgRoot, "src/adapters/vitest/index.ts") },
      { find: "@tear/pbt/jest", replacement: resolve(pkgRoot, "src/adapters/jest/index.ts") },
      { find: "@tear/pbt/bun", replacement: resolve(pkgRoot, "src/adapters/bun/index.ts") },
      { find: "@tear/pbt", replacement: resolve(pkgRoot, "src/index.ts") },
    ],
  },
  test: {
    include: ["smoke/vitest.smoke.ts"],
  },
});
