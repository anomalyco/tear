/**
 * S4-06: `node:fs/promises` keeps the app's descriptors like callback `node:fs` does: `close(fd)`
 * forgets one, a call on one counts as local I/O, and a `FileHandle`'s `fd` is the app's until
 * the handle closes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import * as hooks from "../../src/system/hooks.ts";
import { drive, ok } from "./helpers.ts";

const require = createRequire(import.meta.url);
const fs = require("node:fs") as typeof import("node:fs");
const fsp = require("node:fs/promises") as typeof import("node:fs/promises") & {
  close(fd: number): Promise<void>;
};

const DIR = "/tmp/opencode/tear-fs-promises-fds";
const FILE = join(DIR, "a.txt");

beforeAll(() => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, "hello tear");
});
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

let open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const h of open.reverse()) await h.close();
  open = [];
});

describe("S4-06: node:fs/promises and the app's descriptors", () => {
  test("close(fd) forgets it, readFile(fd) counts, and a FileHandle's fd is the app's until close", async () => {
    const runtime = builtins();
    const seen: Record<string, unknown> = {};
    const h = drive(
      js<null, { kind: string }>({
        runtime,
        start: () => null,
        act: async () => {
          const pending = () => runtime.pendingLocalIo("client");
          const fd = fs.openSync(FILE, "r");
          let before = pending();
          const read = fsp.readFile(fd as unknown as string, "utf8");
          seen["readFile(fd) counted"] = pending() - before;
          seen["readFile(fd)"] = await read;
          await fsp.close(fd);
          seen["fd kept after fsp.close"] = hooks.appOpenedFds().includes(fd);

          const fh = await fsp.open(FILE, "r");
          seen["FileHandle.fd is the app's"] = hooks.appOpenedFds().includes(fh.fd);
          before = pending();
          const stat = new Promise((resolve) => fs.fstat(fh.fd, resolve));
          seen["fstat(fh.fd) counted"] = pending() - before;
          await stat;
          const handleFd = fh.fd;
          await fh.close();
          seen["fd kept after FileHandle.close"] = hooks.appOpenedFds().includes(handleFd);
          return "probed";
        },
      }),
      "client",
    );
    open.push(h);
    ok(await h.open());
    expect(ok(await h.act({ kind: "probe" })).result).toBe("probed");
    expect(seen).toEqual({
      "readFile(fd) counted": 1,
      "readFile(fd)": "hello tear",
      "fd kept after fsp.close": false,
      "FileHandle.fd is the app's": true,
      "fstat(fh.fd) counted": 1,
      "fd kept after FileHandle.close": false,
    });
    expect(runtime.pendingLocalIo("client")).toBe(0);
  });
});
