import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openSystem } from "../src/dst/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const sourceUrl = (file: string): string => JSON.stringify(pathToFileURL(path.join(REPO_ROOT, file)).href);

describe("openSystem() host preloads", () => {
  // Neither example installs `@tear/host` itself: both depend only on `@anomaly/tear`.
  for (const file of ["examples/two-host-race/chat.system.ts", "examples/node-http-race/orders.system.ts"]) {
    test(`starts the hosts of ${file}`, async () => {
      const sys = await openSystem(path.join(REPO_ROOT, file), { seed: 1n });
      try {
        expect(await sys.observe<object>()).toHaveProperty("server");
      } finally {
        await sys.close();
      }
    });
  }

  for (const [kind, name, exports] of [
    ["an ESM-only package", "tracer", { import: "./esm.mjs" }],
    ["a dual package", "tracer", { import: "./esm.mjs", require: "./cjs.cjs" }],
    // tear has its own `mysql2`, which must not replace the project's.
    ["a package that tear also has", "mysql2", { import: "./esm.mjs" }],
  ] as const) {
    test(`loads the ESM entry of ${kind}`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tear-preload-test-"));
      try {
        const pkg = path.join(dir, "node_modules", name);
        fs.mkdirSync(pkg, { recursive: true });
        fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, exports }));
        fs.writeFileSync(path.join(pkg, "esm.mjs"), 'process.env["TEAR_PRELOAD_MARKER"] = "esm";\n');
        fs.writeFileSync(path.join(pkg, "cjs.cjs"), 'process.env["TEAR_PRELOAD_MARKER"] = "cjs";\n');
        const system = path.join(dir, "tracer.system.ts");
        fs.writeFileSync(
          system,
          `import { test } from ${sourceUrl("mbt/typescript/src/index.ts")};
import { js } from ${sourceUrl("hosts/typescript/src/js/index.ts")};
import { builtins } from ${sourceUrl("hosts/typescript/src/builtins/index.ts")};

const app = js<{ marker: string | null }>({
  preload: ["${name}"],
  runtime: builtins(),
  start: () => ({ marker: process.env["TEAR_PRELOAD_MARKER"] ?? null }),
  observe: (a) => a,
});

export default test({ hosts: { app }, id: "tracer", maxSteps: 1, choices: () => [], act() {} });
`,
        );
        const sys = await openSystem(system, { seed: 1n });
        try {
          expect(await sys.observe<{ app: { marker: string | null } }>()).toEqual({ app: { marker: "esm" } });
        } finally {
          await sys.close();
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
