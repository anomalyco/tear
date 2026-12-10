import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { tearVitestPlugin } from "./src/index.ts";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["test/unit.test.ts"],
        },
      },
      {
        plugins: [tearVitestPlugin()],
        resolve: {
          alias: {
            "@anomaly/tear/dst": fileURLToPath(new URL("../../hosts/typescript/src/dst/index.ts", import.meta.url)),
          },
        },
        test: {
          name: "dst",
          include: ["test/**/*.dst.test.ts"],
          exclude: ["test/planted/**"],
        },
      },
    ],
  },
});
