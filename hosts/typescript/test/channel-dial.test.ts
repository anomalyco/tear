import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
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

  // Windows paths (backslash separators or drive-letter prefixes like `D:`) must be dialed as
  // socket paths on every platform and never reach the `HOST:PORT` parser.
  test("Windows-style socket paths with backslashes or drive prefixes are dialed as paths everywhere", async () => {
    for (const target of [
      "D:\\tmp\\tear:1",
      "C:\\Users\\me\\a:1234",
      "dir\\tear:1",
      "D:tear:1",
      "D:1234",
      "D:99999",
    ]) {
      const err = await dial(target, "main").then(
        () => undefined,
        (e: Error) => e,
      );
      expect(err).toBeDefined();
      expect(err?.message).toMatch(/ENOENT|EACCES|EINVAL|ENOTDIR|ECONNREFUSED|no such file/i);
      expect(err?.message).not.toMatch(/TEAR_SOCKET|loopback|TCP port/i);
    }

    const prefixed = await dial("tcp://D:1234", "main").then(
      () => undefined,
      (e: Error) => e,
    );
    expect(prefixed?.message).toMatch(/loopback/);
  });

  // The listener takes only the hello carrying the run's token, printed with the address.
  test("a dial sends the run token in the hello", async () => {
    const server = createServer();
    const line = new Promise<string>((resolve, reject) => {
      server.once("connection", (socket) => {
        let buf = "";
        socket.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          const end = buf.indexOf("\n");
          if (end >= 0) resolve(buf.slice(0, end));
        });
        socket.on("error", reject);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const previous = process.env["TEAR_SOCKET_TOKEN"];
    process.env["TEAR_SOCKET_TOKEN"] = "0a1b2c3d";
    try {
      const conn = await dial(`127.0.0.1:${port}`, "main");
      expect(JSON.parse(await line)).toEqual({
        v: 4,
        hello: "host",
        name: "main",
        token: "0a1b2c3d",
      });
      conn.close();
    } finally {
      if (previous === undefined) delete process.env["TEAR_SOCKET_TOKEN"];
      else process.env["TEAR_SOCKET_TOKEN"] = previous;
      server.close();
    }
  });

  // The hello is JSON tear reads as text: a name or token cut inside an emoji is refused before dialing.
  test("a name or token holding half a character is refused, and nothing is dialed", async () => {
    const server = createServer();
    let dialed = 0;
    server.on("connection", (socket) => {
      dialed++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const target = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cut = "main\u{1F44B}".slice(0, 5);
    try {
      await expect(dial(target, cut, undefined)).rejects.toThrow(`dial: the host's name holds half a character (a lone surrogate): "main\\ud83d"`);
      await expect(dial(target, "main", cut)).rejects.toThrow(`dial: the host's token holds half a character (a lone surrogate): "main\\ud83d"`);
      expect(dialed).toBe(0);
    } finally {
      server.close();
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
