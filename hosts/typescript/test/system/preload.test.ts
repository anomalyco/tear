import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SRC = join(import.meta.dir, "..", "..", "src", "system");
const PRELOAD = join(SRC, "preload.ts");
const RAW = join(SRC, "raw.ts");

/** User code that patches the globals first thing, then reads what `raw` captured. */
const PATCHING_APP = `
globalThis.setTimeout = () => { throw new Error("user setTimeout"); };
globalThis.queueMicrotask = () => { throw new Error("user queueMicrotask"); };
Math.random = () => 0.5;
Date.now = () => 0;
crypto.randomUUID = () => "00000000-0000-4000-8000-000000000000";
Object.defineProperty(performance, "now", { value: () => -1, configurable: true });
const { raw } = await import(${JSON.stringify(RAW)});
const works = (f) => { try { f(); return true; } catch { return false; } };
console.log(JSON.stringify({
  setTimeout: works(() => raw.clearTimeout(raw.setTimeout(() => {}, 1))),
  queueMicrotask: works(() => raw.queueMicrotask(() => {})),
  dateNow: raw.dateNow() > 1_700_000_000_000,
  performanceNow: raw.performanceNow() >= 0,
  mathRandom: raw.mathRandom() !== 0.5,
  randomUUID: raw.randomUUID() !== "00000000-0000-4000-8000-000000000000",
}));
`;

async function runBun(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  const proc = Bun.spawn(["bun", ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/** Patches every other primitive the adapters hook (plan §8), then checks raw kept the originals. */
const PATCHING_APP_MORE = `
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const nodeCrypto = require("node:crypto");
const boom = (name) => () => { throw new Error("user " + name); };
globalThis.setImmediate = boom("setImmediate");
globalThis.clearImmediate = boom("clearImmediate");
AbortSignal.timeout = boom("AbortSignal.timeout");
const hr = boom("hrtime"); hr.bigint = boom("hrtime.bigint"); process.hrtime = hr;
globalThis.MessageChannel = class { constructor() { throw new Error("user MessageChannel"); } };
for (const k of ["randomBytes", "randomInt", "randomFill", "randomFillSync"]) nodeCrypto[k] = boom(k);
Bun.nanoseconds = () => 0;
Bun.randomUUIDv7 = () => "00000000-0000-7000-8000-000000000000";
const { raw } = await import(${JSON.stringify(RAW)});
const works = (f) => { try { return f() !== false; } catch { return false; } };
const filled = await new Promise((resolve) => {
  try { raw.randomFill(new Uint8Array(8), (err, buf) => resolve(!err && buf.length === 8)); } catch { resolve(false); }
});
console.log(JSON.stringify({
  setImmediate: works(() => raw.clearImmediate(raw.setImmediate(() => {}))),
  abortSignalTimeout: works(() => raw.abortSignalTimeout(1000) instanceof AbortSignal),
  hrtime: works(() => Array.isArray(raw.hrtime()) && raw.hrtime().length === 2),
  hrtimeBigint: works(() => typeof raw.hrtimeBigint() === "bigint"),
  messageChannel: works(() => { const c = new raw.MessageChannel(); c.port1.close(); c.port2.close(); }),
  randomBytes: works(() => raw.randomBytes(4).length === 4),
  randomInt: works(() => { const n = raw.randomInt(10); return n >= 0 && n < 10; }),
  randomFillSync: works(() => raw.randomFillSync(new Uint8Array(4)).length === 4),
  randomFill: filled,
  bunNanoseconds: works(() => raw.bunNanoseconds() > 0),
  bunRandomUUIDv7: works(() => /^[0-9a-f]{8}-[0-9a-f]{4}-7/.test(raw.bunRandomUUIDv7()) && raw.bunRandomUUIDv7() !== "00000000-0000-7000-8000-000000000000"),
}));
`;

describe("@tear/host/preload", () => {
  test("also keeps setImmediate, AbortSignal.timeout, hrtime, MessageChannel, node:crypto and Bun clocks (review SF1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-preload-more-"));
    const app = join(dir, "app.mjs");
    writeFileSync(app, PATCHING_APP_MORE);
    const out = await runBun(["--preload", PRELOAD, app]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout.trim())).toEqual({
      setImmediate: true,
      abortSignalTimeout: true,
      hrtime: true,
      hrtimeBigint: true,
      messageChannel: true,
      randomBytes: true,
      randomInt: true,
      randomFillSync: true,
      randomFill: true,
      bunNanoseconds: true,
      bunRandomUUIDv7: true,
    });
  });

  test("captures the raw primitives before any user code patches the globals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-preload-"));
    const app = join(dir, "app.mjs");
    writeFileSync(app, PATCHING_APP);

    const preloaded = await runBun(["--preload", PRELOAD, app]);
    expect(preloaded.stderr).toBe("");
    expect(preloaded.code).toBe(0);
    const withPreload = JSON.parse(preloaded.stdout.trim());
    expect(withPreload).toMatchObject({
      setTimeout: true,
      queueMicrotask: true,
      dateNow: true,
      performanceNow: true,
      mathRandom: true,
      randomUUID: true,
    });

    // Without the preload, raw is captured after the app's patches: it gets the patched ones.
    const late = await runBun([app]);
    expect(late.code).toBe(0);
    expect(JSON.parse(late.stdout.trim())).toMatchObject({
      setTimeout: false,
      queueMicrotask: false,
      dateNow: false,
      performanceNow: false,
      mathRandom: false,
      randomUUID: false,
    });
  });

  test("hooks install before the app is imported, and built-in ESM imports see the patches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-preload-hooks-"));
    const app = join(dir, "app.mjs");
    writeFileSync(
      app,
      `import { randomUUID } from "node:crypto";
export const uuid = randomUUID();
export const random = Math.random();`,
    );
    const host = join(dir, "host.mjs");
    writeFileSync(
      host,
      `import { createRequire } from "node:module";
import { importApp, registerPreloadHook, registeredPreloadHooks, installPreloadHooks } from ${JSON.stringify(PRELOAD)};
const require = createRequire(import.meta.url);
let sawRaw = false;
registerPreloadHook({
  name: "crypto",
  builtins: true,
  install(ctx) {
    sawRaw = ctx.raw.mathRandom() !== 0.25 && typeof ctx.raw.setTimeout === "function";
    require("node:crypto").randomUUID = () => "11111111-1111-4111-8111-111111111111";
  },
});
registerPreloadHook({ name: "random", install() { Math.random = () => 0.25; } });
let duplicate = false;
try { registerPreloadHook({ name: "random", install() {} }); } catch { duplicate = true; }
const mod = await importApp(${JSON.stringify(app)});
let late = false;
try { registerPreloadHook({ name: "late", install() {} }); } catch { late = true; }
await installPreloadHooks();
console.log(JSON.stringify({ uuid: mod.uuid, random: mod.random, sawRaw, duplicate, late, hooks: registeredPreloadHooks() }));
`,
    );
    const out = await runBun(["--preload", PRELOAD, host]);
    expect(out.stderr).toBe("");
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout.trim())).toEqual({
      uuid: "11111111-1111-4111-8111-111111111111",
      random: 0.25,
      sawRaw: true,
      duplicate: true,
      late: true,
      hooks: ["crypto", "random"],
    });
  });
});
