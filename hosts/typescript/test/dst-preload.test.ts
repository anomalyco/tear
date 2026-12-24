import { describe, expect, test } from "bun:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openSystem } from "../src/dst/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// Neither example installs `@tear/host` itself: both depend only on `@anomaly/tear`.
describe("openSystem() host preloads", () => {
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
});
