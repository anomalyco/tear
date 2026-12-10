/** `js()` on `builtins()`: callback-style `node:fs` and `crypto.subtle` count as local I/O. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { js, rawNet } from "../../src/js/index.ts";
import { type BuiltinsRuntime, builtins } from "../../src/builtins/index.ts";
import { drive, json, ok } from "./helpers.ts";

// Through `require`, never a static import: that's the module object the hooks wrap.
const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

const DIR = join(tmpdir(), "tear-local-io-callbacks");
const BIG = join(DIR, "big.bin");
const FIFO = join(DIR, "fifo");
const SIZE = 32 * 1024 * 1024;
/** A pipe opened outside any trial: like tear's own channel, it isn't the app's file. */
let foreignFd = -1;

beforeAll(() => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(BIG, Buffer.alloc(SIZE, 7));
  if (process.platform !== "win32") {
    rawNet.spawnSync!(["mkfifo", FIFO]);
    foreignFd = fs.openSync(FIFO, fs.constants.O_RDWR);
  }
});
afterAll(() => {
  if (foreignFd >= 0) fs.closeSync(foreignFd);
  fs.rmSync(DIR, { recursive: true, force: true });
});

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

const call = <A>(fn: (cb: (err: NodeJS.ErrnoException | null, v: A) => void) => void) =>
  new Promise<A>((resolve, reject) => fn((err, v) => (err === null ? resolve(v) : reject(err))));

function host(runtime: BuiltinsRuntime) {
  const h = drive(
    js<null, { kind: string }>({
      runtime,
      start: () => null,
      act: async (_app, a) => {
        if (a.kind === "fs") {
          const names = await call<string[]>((cb) => fs.readdir(DIR, cb));
          let size = 0;
          for (let i = 0; i < 3; i++) size += (await call<Buffer>((cb) => fs.readFile(BIG, cb))).length;
          const fd = await call<number>((cb) => fs.open(BIG, "r", cb));
          const buf = Buffer.alloc(SIZE);
          let read = 0;
          for (let i = 0; i < 3; i++) read += await call<number>((cb) => fs.read(fd, buf, 0, SIZE, 0, cb));
          await call<void>((cb) => fs.close(fd, (err) => cb(err, undefined)));
          const st = await call<import("node:fs").Stats>((cb) => fs.stat(BIG, cb));
          void fetch(`http://server.tear.test/fs/${names.includes("big.bin")}/${size}/${read}/${st.size}`).catch(() => {});
        }
        if (a.kind === "foreign-fd") {
          // Never completes: no one writes to the pipe. It mustn't hold the node.
          fs.read(foreignFd, Buffer.alloc(1), 0, 1, null, () => {});
        }
        if (a.kind === "digest") {
          const data = new Uint8Array(SIZE).fill(3);
          let last = new ArrayBuffer(0);
          for (let i = 0; i < 4; i++) last = await crypto.subtle.digest("SHA-256", data);
          const hex = Buffer.from(last).toString("hex").slice(0, 8);
          void fetch(`http://server.tear.test/digest/${hex}`).catch(() => {});
        }
        return "started";
      },
    }),
    "client",
  );
  open.push(h);
  return h;
}

const urls = (r: { out?: unknown }) => json(r.out).map((m: { url: string }) => m.url);

describe("js(): callback-style node:fs is local I/O", () => {
  test("readdir, readFile, open + read + close and stat settle before the node is quiet", async () => {
    const runtime = builtins();
    const h = host(runtime);
    ok(await h.open());
    const r = ok(await h.act({ kind: "fs" }));
    expect(r.result).toBe("started");
    expect(urls(r)).toEqual([`http://server.tear.test/fs/true/${3 * SIZE}/${3 * SIZE}/${SIZE}`]);
    expect(runtime.pendingLocalIo("client")).toBe(0);
  });

  test.skipIf(process.platform === "win32")("a read on a descriptor the app didn't open isn't counted (it would never settle)", async () => {
    const runtime = builtins();
    const h = host(runtime);
    ok(await h.open());
    const r = ok(await h.act({ kind: "foreign-fd" }));
    expect(r.result).toBe("started");
    expect(runtime.pendingLocalIo("client")).toBe(0);
    // Let the read finish, so the thread it holds is released.
    fs.writeSync(foreignFd, "x");
  });

  test("outside a trial the wrappers pass straight through", async () => {
    const names = await call<string[]>((cb) => fs.readdir(DIR, cb));
    expect(names).toContain("big.bin");
    const { promisify } = await import("node:util");
    expect((await promisify(fs.stat)(BIG)).size).toBe(SIZE);
  });
});

describe("js(): crypto.subtle is local I/O", () => {
  test("a handler awaiting crypto.subtle.digest finishes before the node is quiet", async () => {
    const runtime = builtins();
    const h = host(runtime);
    ok(await h.open());
    const r = ok(await h.act({ kind: "digest" }));
    expect(urls(r)).toHaveLength(1);
    expect(urls(r)[0]).toMatch(/^http:\/\/server\.tear\.test\/digest\/[0-9a-f]{8}$/);
    expect(runtime.pendingLocalIo("client")).toBe(0);
  });
});
