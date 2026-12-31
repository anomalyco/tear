/**
 * `fetch` at the top of a Worker's file. What happens to it was recorded from workerd 1.20261216.1.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtins } from "@tear/host/builtins";
import { effect } from "@tear/host/effect";
import { type CloudflareOptions, cloudflare } from "../src/index.ts";
import { Rig } from "./helpers.ts";

const dirs: string[] = [];
const rigs: Rig[] = [];
afterEach(async () => {
  delete (globalThis as { loads?: number }).loads;
  for (const rig of rigs.splice(0)) await rig.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A Worker with `top` at the top of its file. `/` answers `top`'s `result`, `/room` a Durable Object's, `/pay` fetches. */
function rigFor(top: string, runtime: CloudflareOptions["runtime"]): Rig {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-global-scope-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "worker.js"),
    `let result = "ran";
    ${top};
    export class Room { async fetch() { return new Response(result); } }
    export default { async fetch(request, env) {
      const { pathname } = new URL(request.url);
      if (pathname === "/pay") return new Response(await (await fetch("http://payments.tear.test/")).text());
      if (pathname === "/room") return env.ROOM.get(env.ROOM.idFromName("a")).fetch(request);
      return new Response(result);
    } };`,
  );
  const rig = new Rig(cloudflare({ main: join(dir, "worker.js"), bindings: [{ name: "ROOM", className: "Room" }], runtime }));
  rigs.push(rig);
  return rig;
}

/**
 * Opens the trial, or fails after 2 seconds: a Worker that waits for a reply that can't come never
 * starts, and Bun's own timeout doesn't end that. The trial replaces the timers, so these are the real ones.
 */
const { setTimeout: startTimer, clearTimeout: stopTimer } = globalThis;
async function open(rig: Rig): Promise<void> {
  let timer: ReturnType<typeof startTimer> | undefined;
  const late = new Promise((_, reject) => {
    timer = startTimer(() => reject(new Error("the Worker never started")), 2000);
  });
  await Promise.race([rig.open(), late]).finally(() => stopTimer(timer));
}

async function get(rig: Rig, path: string): Promise<string | undefined> {
  const c = rig.send(path, "GET");
  for (const r of await rig.run()) if (!r.ok) throw new Error(r.error.message);
  return rig.response(c)?.text;
}

const REFUSED =
  "Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope. To fix this error, perform this operation within a handler. https://developers.cloudflare.com/workers/runtime-apis/handlers/";
const PAYMENTS = 'fetch("http://payments.tear.test/")';
const RUNTIMES = [["builtins()", () => builtins()], ["effect({ patchBuiltins: true })", () => effect({ patchBuiltins: true })]] as const;

for (const [name, runtime] of RUNTIMES) {
  describe(`fetch at the top of the file, on ${name}`, () => {
    for (const call of [PAYMENTS, `fetch(new URL("http://payments.tear.test/"))`, `fetch(new Request("http://payments.tear.test/"))`, 'fetch("data:text/plain,x")', 'fetch("blob:x")']) {
      test(`await ${call} stops the Worker from starting`, async () => {
        const rig = rigFor(`await ${call}`, runtime());
        await expect(open(rig)).rejects.toThrow(REFUSED);
        expect(rig.payments).toEqual([]);
      });
    }

    test("the Worker runs if it catches the error, or doesn't wait for it", async () => {
      const rig = rigFor(`try { await ${PAYMENTS}; } catch (err) { result = String(err); } ${PAYMENTS}`, runtime());
      await open(rig);
      expect(await get(rig, "/")).toBe(`Error: ${REFUSED}`);
      expect(await get(rig, "/room")).toBe(`Error: ${REFUSED}`);
      expect(rig.payments).toEqual([]);
    });

    test("a function that the file doesn't wait for is refused too, also when it gets to fetch late", async () => {
      const rig = rigFor(`(async () => { for (let i = 0; i < 100; i++) await null; await ${PAYMENTS}; })().catch((err) => { result = String(err); })`, runtime());
      await open(rig);
      expect(await get(rig, "/")).toBe(`Error: ${REFUSED}`);
      expect(await get(rig, "/room")).toBe(`Error: ${REFUSED}`);
      expect(rig.payments).toEqual([]);
    });

    test("fetch in a handler works after a class's copy of the file failed to load", async () => {
      const rig = rigFor(`globalThis.loads = (globalThis.loads ?? 0) + 1; if (globalThis.loads === 2) throw new Error("second load")`, runtime());
      await open(rig);
      await expect(get(rig, "/room")).rejects.toThrow("second load");
      rig.queue = [];
      const c = rig.send("/pay", "GET");
      await rig.run();
      rig.pay(rig.payments[0]!);
      await rig.run();
      expect(rig.response(c)?.text).toBe("ok");
    });

    test("the listener for refused fetches goes when the last trial closes", async () => {
      const before = process.listenerCount("unhandledRejection");
      const [first, second] = [rigFor(PAYMENTS, runtime()), rigFor(PAYMENTS, runtime())];
      await open(first);
      await open(second);
      await first.close();
      expect(process.listenerCount("unhandledRejection")).toBeGreaterThan(before);
      await second.close();
      expect(process.listenerCount("unhandledRejection")).toBe(before);
    });

    test("fetch in a handler still works", async () => {
      const rig = rigFor("", runtime());
      await open(rig);
      const c = rig.send("/pay", "GET");
      await rig.run();
      rig.pay(rig.payments[0]!);
      await rig.run();
      expect(rig.response(c)?.text).toBe("ok");
    });
  });
}

// In their own process: `bun test` fails a test for any unhandled rejection, whoever listens for it.
describe("a rejection that the file leaves unhandled", () => {
  for (const runtime of ["builtins()", "effect({ patchBuiltins: true })", undefined]) {
    /** What the Worker with `top` at the top of its file answers to `/` and `/room`. */
    const run = (top: string, setup = "") => {
      const dir = mkdtempSync(join(tmpdir(), "tear-cf-global-scope-"));
      dirs.push(dir);
      writeFileSync(
        join(dir, "worker.js"),
        `${top};
        export class Room { fetch() { return new Response("room"); } }
        export default { fetch: (request, env) => (globalThis.use?.(), request.url.endsWith("/room")) ? env.ROOM.getByName("a").fetch(request) : new Response("ran") };`,
      );
      const script = `${setup}
        const { builtins } = await import(${JSON.stringify(import.meta.resolve("@tear/host/builtins"))});
        const { effect } = await import(${JSON.stringify(import.meta.resolve("@tear/host/effect"))});
        const { cloudflare } = await import(${JSON.stringify(import.meta.resolve("../src/index.ts"))});
        const { Rig } = await import(${JSON.stringify(import.meta.resolve("./helpers.ts"))});
        const rig = new Rig(cloudflare({ main: ${JSON.stringify(join(dir, "worker.js"))}, bindings: [{ name: "ROOM", className: "Room" }], runtime: ${runtime} }));
        const before = process.listenerCount("unhandledRejection");
        const opened = await rig.open().then(() => true, (err) => console.log(err.message));
        for (const path of opened ? ["/", "/room"] : []) {
          const c = rig.send(path, "GET");
          for (const r of await rig.run()) if (!r.ok) throw new Error(r.error.message);
          console.log(rig.response(c)?.text);
        }
        await rig.close();
        if (process.listenerCount("unhandledRejection") !== before) throw new Error("a listener stayed");`;
      const r = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
      return { out: r.stdout.toString(), err: r.stderr.toString(), ok: r.success };
    };

    describe(`on ${runtime ?? "the default runtime"}`, () => {
      for (const top of [`async function warm() { await ${PAYMENTS}; } warm()`, `${PAYMENTS}.then((res) => res.text())`, `Promise.any([${PAYMENTS}])`, `Promise.any([Promise.any([${PAYMENTS}]), ${PAYMENTS}])`, `const saved = ${PAYMENTS}; globalThis.use = () => { saved.then((res) => res.text()); }`]) {
        test(`the Worker runs if it's a refused fetch: ${top}`, () => {
          expect(run(top)).toEqual({ out: "ran\nroom\n", err: "", ok: true });
        });
      }

      test("a file that then fails to load only fails to load", () => {
        expect(run(`${PAYMENTS}.then((res) => res.text()); await ${PAYMENTS}`)).toEqual({ out: `open failed: ${REFUSED}\n`, err: "", ok: true });
      });

      // workerd runs the Worker here too. tear doesn't, on purpose: it's a bug in the app.
      test("any other still fails", () => {
        const r = run(`${PAYMENTS}; ${PAYMENTS}; async function warm() { throw new Error("the app's own"); } warm()`);
        expect(r.ok).toBe(false);
        expect(r.err).toContain("the app's own");
        expect(r.err).not.toContain("onUnhandled");
      });

      for (const top of [`Promise.any([${PAYMENTS}, Promise.reject(new Error("the app's own"))])`, "Promise.any([])", `${PAYMENTS}; Promise.any([])`, `${PAYMENTS}; const err = new AggregateError([]); err.errors.push(err); Promise.reject(err)`]) {
        test(`so does one that isn't only refused fetches: ${top}`, () => {
          const r = run(top);
          expect(r.ok).toBe(false);
          expect(r.err).toMatch(/AggregateError|the app's own/);
        });
      }

      if (runtime?.startsWith("effect")) {
        test("any other goes to the process's own listener", () => {
          const setup = `process.on("unhandledRejection", (err) => console.log("heard", err.message));`;
          expect(run(`${PAYMENTS}; async function warm() { throw new Error("the app's own"); } warm()`, setup)).toEqual({ out: "heard the app's own\nran\nheard the app's own\nroom\n", err: "", ok: true });
        });
      }
    });
  }
});
