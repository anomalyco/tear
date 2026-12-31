/**
 * A system file that pairs a `cloudflare()` host with a `js({ engine: "node" })` one is imported by
 * the Node host's process too: `@tear/cloudflare` loads on Node (`bun:sqlite` only once a store
 * opens, which only the Bun host does).
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

test("every kind of wrangler config loads on Node", () => {
  const dir = mkdtempSync(join(tmpdir(), "tear-node-wrangler-"));
  try {
    writeFileSync(join(dir, "wrangler.toml"), 'main = "worker.ts"\n[[durable_objects.bindings]]\nname = "BOX"\nclass_name = "Box"\n');
    const json = '"main": "worker.ts", "durable_objects": { "bindings": [{ "name": "BOX", "class_name": "Box" }] }';
    writeFileSync(join(dir, "wrangler.json"), `{ ${json} }`);
    writeFileSync(join(dir, "wrangler.jsonc"), `\uFEFF{ // a comment\n ${json}, /* a trailing comma */ }`);
    const script = `
      const { cloudflare, loadWrangler } = await import(${JSON.stringify(INDEX)});
      for (const name of ["wrangler.toml", "wrangler.json", "wrangler.jsonc"]) {
        const wrangler = ${JSON.stringify(dir)} + "/" + name;
        console.log(name, loadWrangler(wrangler).durableObjects[0].className, cloudflare({ wrangler }).dynamic.join());
      }`;
    const r = Bun.spawnSync([NODE, "--no-warnings=ExperimentalWarning", "--import", LOADER, "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    expect(r.stdout.toString().trim().split("\n")).toEqual(["wrangler.toml Box do:Box/*", "wrangler.json Box do:Box/*", "wrangler.jsonc Box do:Box/*"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a JSON config's error on Node says where it is in the file, even after a string that never ends", () => {
  const cases = [
    { text: '{\r\n  // a\r\n  "main": "w.ts", /* b\r\n  c */ "vars" {}\r\n}', at: "position 49 (line 4 column 15)" },
    { text: '{\n  "vars": { "A": [1, /* a */ ], }, // b\n  "main" "w.ts"\n}', at: "position 51 (line 3 column 10)" },
    { text: '{ "main": [1, /* a */ ,] }', at: "Unexpected token ','" },
    { text: '{ "main": /* a */ , }', at: "Unexpected token ','" },
    { text: '{ "main": "w.ts // a', at: "position 20 (line 1 column 21)" },
    { text: `{ "main": "${'\\"'.repeat(50_000)}`, at: "position 100011 (line 1 column 100012)" },
  ];
  const dir = mkdtempSync(join(tmpdir(), "tear-node-wrangler-"));
  try {
    cases.forEach(({ text }, n) => writeFileSync(join(dir, `${n}.jsonc`), text));
    const script = `
      const { loadWrangler } = await import(${JSON.stringify(INDEX)});
      for (let n = 0; n < ${cases.length}; n++) {
        const start = performance.now();
        try {
          loadWrangler(${JSON.stringify(dir)} + "/" + n + ".jsonc");
        } catch (err) {
          console.log(/^\\d\\.jsonc: .*?(Unexpected token '.'|position .*)/.exec(err.message)?.[1] ?? err.message, performance.now() - start < 1000 ? "at once" : "slowly");
        }
      }`;
    const r = Bun.spawnSync([NODE, "--no-warnings=ExperimentalWarning", "--import", LOADER, "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    expect(r.stdout.toString().trim().split("\n")).toEqual(cases.map(({ at }) => `${at} at once`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
