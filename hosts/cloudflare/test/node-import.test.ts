/**
 * A system file that pairs a `cloudflare()` host with a `js({ engine: "node" })` one is imported by
 * the Node host's process too: `@tear/cloudflare` loads on Node (`bun:sqlite` only once a store
 * opens, which only the Bun host does).
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const NODE = process.env["TEAR_NODE"] || "node";
const LOADER = pathToFileURL(join(import.meta.dir, "..", "..", "typescript", "src", "system", "node-loader.mjs")).href;
const INDEX = pathToFileURL(join(import.meta.dir, "..", "src", "index.ts")).href;

test("@tear/cloudflare imports on Node without bun:sqlite", () => {
  const script = `const m = await import(${JSON.stringify(INDEX)}); console.log(typeof m.cloudflare, typeof m.DoStore, typeof Bun);`;
  const r = Bun.spawnSync([NODE, "--no-warnings=ExperimentalWarning", "--import", LOADER, "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
  expect(r.stderr.toString()).toBe("");
  expect(r.stdout.toString().trim()).toBe("function function undefined");
  expect(r.exitCode).toBe(0);
});
