/**
 * The planted race under the real `tear test` (`TEAR_BIN`, else the repository's own build, else
 * `tear` on PATH), both hosts on Node.js: found under PCT with `--plant-bug`, replayed the same
 * twice, and the fixed apps pass PCT twice the same.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import orders from "../orders.system.ts";

const ROOT = join(import.meta.dir, "..");

describe("the test declaration", () => {
  test("orders.system.ts is one test, both hosts on Node.js and the link", () => {
    expect(orders.kind).toBe("tear-test");
    expect(orders.id).toBe("node-orders");
    expect(orders.bug).toBe("response-clobbers-confirm");
    expect(Object.fromEntries(Object.entries(orders.hosts).map(([name, h]) => [name, (h as { engine?: string }).engine]))).toEqual({ client: "node", server: "node" });
    expect(orders.links).toEqual({ client: ["server"] });
    expect(orders.services).toBeUndefined();
  });
});

function findTear(): string | null {
  const env = process.env["TEAR_BIN"];
  if (env !== undefined && env !== "") return env;
  const built = ["target/release", "target/debug"].map((dir) => join(ROOT, "..", "..", dir, "tear")).find((p) => existsSync(p));
  return built ?? Bun.which("tear");
}

const TEAR = findTear();

interface Failure {
  kind: { kind: string; name?: string };
  replayToken: string;
  origin: { operator: string };
}

interface Report {
  status: string;
  bug?: string | null;
  failure?: Failure | null;
  twice?: { same: boolean };
}

function tear(args: string[]): Report {
  const r = Bun.spawnSync([TEAR!, "test", "orders.system.ts", ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  try {
    return JSON.parse(r.stdout.toString()) as Report;
  } catch {
    throw new Error(`tear ${args.join(" ")} printed no report:\n${r.stdout}\n${r.stderr}`);
  }
}

describe.skipIf(TEAR === null)("the race under the real tear test, on Node.js", () => {
  test(
    "found with --plant-bug under pct, replayed twice the same; the fixed apps pass",
    () => {
      const found = tear(["--plant-bug", "--schedule", "pct"]);
      expect(found.status).toBe("fail");
      expect(found.bug).toBe("response-clobbers-confirm");
      expect(found.failure!.kind.kind).toBe("assert");
      expect(found.failure!.origin.operator).toContain("assert:statuses");
      const again = tear(["--plant-bug", "--replay", found.failure!.replayToken, "--twice"]);
      expect(again.status).toBe("fail");
      expect(again.failure!.origin.operator).toBe(found.failure!.origin.operator);
      expect(again.twice?.same).toBe(true);
      const fixed = tear(["--schedule", "pct", "--runs", "50", "--twice"]);
      expect(fixed.status).toBe("pass");
      expect(fixed.twice?.same).toBe(true);
    },
    300_000,
  );
});
