/**
 * The files of a Worker other than its main one: every trial loads them again, so nothing they keep
 * reaches the next trial. A failure would otherwise depend on the trials before it, and not replay.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { builtins } from "@tear/host/builtins";
import { effect } from "@tear/host/effect";
import { type CloudflareOptions, cloudflare } from "../src/index.ts";
import { Rig } from "./helpers.ts";

const RUNTIMES = [
  ["builtins()", () => builtins()],
  ["effect()", () => effect()],
  ["effect({ patchBuiltins: true })", () => effect({ patchBuiltins: true })],
] as const;

const COUNT = "let n = 0; export const next = () => ++n;";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

/** An app made of these files, whose main one is `worker.ts`. */
function app(files: Record<string, string>, runtime: CloudflareOptions["runtime"] = builtins()): { dir: string; rig: Rig } {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-app-files-"));
  const config = { main: "worker.ts", durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] } };
  for (const [name, text] of Object.entries({ "wrangler.json": JSON.stringify(config), ...files })) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  const rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), runtime }));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => rig.close());
  return { dir, rig };
}

/** A Worker that answers with the value of `expression`, also from its object at `/room`. */
const worker = (imports: string, expression: string) => `${imports}
  const answer = async () => new Response(JSON.stringify(${expression}));
  export class Room { fetch() { return answer(); } }
  export default { fetch: (request: Request, env: any) => (request.url.endsWith("/room") ? env.ROOM.getByName("a").fetch(request) : answer()) };`;

async function get(rig: Rig, path = "/"): Promise<unknown> {
  const c = rig.send(path, "GET");
  // A handler's `import()` reads files, which takes real time the host can't see: settle until it's done.
  for (let i = 0; rig.response(c) === null && i < 1000; i++) {
    for (const r of await rig.run()) if (!r.ok) throw new Error(r.error.message);
    for (const node of new Set(["worker", ...rig.nodes])) await rig.settle(node);
  }
  return JSON.parse(rig.response(c)!.text);
}

/** What the app answers in each of two trials. */
async function twoTrials(rig: Rig): Promise<unknown[]> {
  const got: unknown[] = [];
  for (let i = 0; i < 2; i++) {
    await rig.open();
    got.push(await get(rig));
    await rig.close();
  }
  return got;
}

for (const [name, runtime] of RUNTIMES) {
  test(`a file the main one imports starts over in the next trial (${name})`, async () => {
    const { rig } = app({ "count.ts": COUNT, "worker.ts": worker('import { next } from "./count.ts";', "next()") }, runtime());
    expect(await twoTrials(rig)).toEqual([1, 1]);
  });
}

test("so does a file that only another file imports", async () => {
  const { rig } = app({
    "count.ts": COUNT,
    "service.ts": 'import { next } from "./count.ts"; export const visit = () => next();',
    "worker.ts": worker('import { visit } from "./service.ts";', "visit()"),
  });
  expect(await twoTrials(rig)).toEqual([1, 1]);
});

test("so do a file imported by a handler, a CommonJS file, a JSON file, and the main file imported by another", async () => {
  const { rig } = app({
    "count.ts": COUNT,
    "common.cjs": "let n = 0; exports.next = () => ++n;",
    "data.json": '{ "n": 0 }',
    "back.ts": 'import * as main from "./worker.ts"; export const next = () => main.next();',
    "worker.ts": worker(
      'import common from "./common.cjs"; import data from "./data.json"; import * as back from "./back.ts"; let n = 0; export const next = () => ++n;',
      '[(await import("./count.ts")).next(), common.next(), ++data.n, back.next()]',
    ),
  });
  expect(await twoTrials(rig)).toEqual([[1, 1, 1, 1], [1, 1, 1, 1]]);
});

test("so do the files of a Worker that failed to load", async () => {
  const { rig } = app({ "count.ts": COUNT, "worker.ts": 'import { next } from "./count.ts"; throw new Error(`load ${next()}`);' });
  await expect(rig.open()).rejects.toThrow("load 1");
  await expect(rig.open()).rejects.toThrow("load 1");
});

test("within a trial the Worker and its objects share a file, also when a handler imports it, and after an isolate reset", async () => {
  const { rig } = app({
    "count.ts": COUNT,
    "late.ts": 'export { next } from "./count.ts";',
    "worker.ts": worker('import { next } from "./count.ts";', '[next(), (await import("./late.ts")).next()]'),
  });
  await rig.open();
  expect(await get(rig)).toEqual([1, 2]);
  expect(await get(rig, "/room")).toEqual([3, 4]);
  await rig.act("worker", { kind: "reset-isolate", isolate: "Room" });
  expect(await get(rig, "/room")).toEqual([5, 6]);
  expect(await get(rig)).toEqual([7, 8]);
});

test("a package, and a file that was loaded before the trial, stay loaded", async () => {
  const { dir, rig } = app({
    "count.ts": COUNT,
    "node_modules/counter/package.json": '{ "name": "counter", "main": "index.js", "type": "module" }',
    "node_modules/counter/index.js": COUNT,
    "worker.ts": worker('import { next } from "./count.ts"; import { next as packaged } from "counter";', "[next(), packaged()]"),
  });
  const { next } = await import(join(dir, "count.ts"));
  expect(next()).toBe(1);
  expect(await twoTrials(rig)).toEqual([[2, 1], [3, 2]]);
});

test("a trial leaves nothing of the app in the module registry", async () => {
  const loaded = () => Object.keys(createRequire(import.meta.url).cache).length;
  const { rig } = app({ "count.ts": COUNT, "worker.ts": worker('import { next } from "./count.ts";', "next()") });
  const before = loaded();
  await rig.open();
  await get(rig, "/room");
  expect(loaded()).toBeGreaterThan(before);
  await rig.close();
  expect(loaded()).toBe(before);
});
