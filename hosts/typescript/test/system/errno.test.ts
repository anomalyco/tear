import { expect, test } from "bun:test";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { constants } from "node:os";
import { getSystemErrorMap } from "node:util";
import { libuvErrno } from "../../src/system/errno.ts";

test("libuvErrno gives Windows libuv's number, not the C library's", () => {
  const windows = new Map<number, [string, string]>([
    [-4095, ["EOF", "end of file"]],
    [-4078, ["ECONNREFUSED", "connection refused"]],
    [-4040, ["ESRCH", "no such process"]],
  ]);
  expect(libuvErrno("ECONNREFUSED", windows)).toBe(-4078);
  expect(libuvErrno("ESRCH", windows)).toBe(-4040);
});

test("libuvErrno falls back to node:os's constant for a code the engine's map doesn't have", () => {
  expect(libuvErrno("ECONNREFUSED", new Map())).toBe(-constants.errno.ECONNREFUSED);
});

test("libuvErrno gives this engine's number for every code node:os and libuv both have", () => {
  const shared = [...getSystemErrorMap()].filter(([, [name]]) => name in constants.errno);
  expect(shared.length).toBeGreaterThan(50);
  for (const [errno, [name]] of shared) expect([name, libuvErrno(name as keyof typeof constants.errno)]).toEqual([name, errno]);
});

test("libuvErrno ignores later mutations to Map.prototype and util.getSystemErrorMap", () => {
  const expectedRefused = libuvErrno("ECONNREFUSED");
  const expectedSrch = libuvErrno("ESRCH");
  const origIter = Map.prototype[Symbol.iterator];
  const util = createRequire(import.meta.url)("node:util") as typeof import("node:util");
  const origGetMap = util.getSystemErrorMap;
  try {
    Map.prototype[Symbol.iterator] = function* () {
      yield [-989, ["ESRCH", ""]];
      yield [-987, ["ECONNREFUSED", ""]];
    } as typeof origIter;
    util.getSystemErrorMap = () => {
      throw new Error("mutated by app");
    };
    syncBuiltinESMExports();
    expect(libuvErrno("ECONNREFUSED")).toBe(expectedRefused);
    expect(libuvErrno("ESRCH")).toBe(expectedSrch);
  } finally {
    Map.prototype[Symbol.iterator] = origIter;
    util.getSystemErrorMap = origGetMap;
    syncBuiltinESMExports();
  }
});
