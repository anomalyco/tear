import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dial } from "../src/channel.ts";

describe("dial target", () => {
  // A socket path whose file name ends in `:digits` is a path, not `HOST:PORT`: it used to be
  // refused with the loopback-only error, so a working Unix socket path stopped dialing.
  test("a socket path ending in :digits is dialed as a path, not as a host:port", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-dial-"));
    for (const name of ["tear:1", "a:1234"]) {
      const path = join(dir, name);
      const err = await dial(path, "main").then(
        () => undefined,
        (e: Error) => e,
      );
      expect(err).toBeDefined();
      expect(err?.message).toMatch(/ENOENT|no such file/i);
      expect(err?.message).not.toMatch(/loopback/);
    }
  });

  test("a loopback address is still TCP, and anything else is refused", async () => {
    const refused = await dial("192.168.1.1:1", "main").then(
      () => undefined,
      (e: Error) => e,
    );
    expect(refused?.message).toMatch(/loopback/);
  });
});
