import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openChannel } from "../src/channel.ts";

async function withChannelEnv<T>(
  env: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const keys = ["TEAR_CHANNEL_FDS", "TEAR_CHANNEL_ADDR", "TEAR_SOCKET", "TEAR_SOCKET_TOKEN"];
  const saved = new Map<string, string | undefined>();
  for (const k of keys) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function openCapturedAddrChannel(
  addr: string,
  envKey: "TEAR_CHANNEL_ADDR" | "TEAR_SOCKET" = "TEAR_CHANNEL_ADDR",
): Promise<{
  channel: Awaited<ReturnType<typeof openChannel>>;
  socket: Socket;
}> {
  let captured: Socket | undefined;
  const origSetNoDelay = Socket.prototype.setNoDelay;
  Socket.prototype.setNoDelay = function (this: Socket, noDelay?: boolean) {
    if (captured === undefined) captured = this;
    return origSetNoDelay.call(this, noDelay);
  };
  try {
    const channel = await withChannelEnv({ [envKey]: addr }, () => openChannel());
    if (captured === undefined) throw new Error(`expected ${envKey} to open a TCP socket`);
    return { channel, socket: captured };
  } finally {
    Socket.prototype.setNoDelay = origSetNoDelay;
  }
}

function errnoError(code: string, message = `read ${code}`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe("TEAR_CHANNEL_ADDR socket error handling (#510)", () => {
  test("non-hangup error while awaiting next() rejects lines and discards partial buffered line", async () => {
    const peers: Socket[] = [];
    const srv = createServer({ allowHalfOpen: true }, (sock) => {
      sock.on("error", () => {});
      peers.push(sock);
      sock.write("first\npartial-unterminated");
    });
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
    const { port } = srv.address() as AddressInfo;
    try {
      const { channel, socket } = await openCapturedAddrChannel(`127.0.0.1:${port}`);
      try {
        const iter = channel.lines[Symbol.asyncIterator]();
        expect(await iter.next()).toEqual({ value: "first", done: false });

        // Wait briefly so any remaining bytes of the initial write sit in `buf`.
        await new Promise((res) => setTimeout(res, 20));

        const pending = iter.next();
        socket.destroy(errnoError("ETIMEDOUT"));

        await expect(pending).rejects.toThrow("read ETIMEDOUT");
      } finally {
        await channel.done();
      }
    } finally {
      for (const p of peers) p.destroy();
      srv.close();
    }
  });

  test("non-hangup error before next() drains queued complete lines, drops partial buf, then rejects", async () => {
    const peers: Socket[] = [];
    const srv = createServer({ allowHalfOpen: true }, (sock) => {
      sock.on("error", () => {});
      peers.push(sock);
      sock.write("queued-1\nqueued-2\nhalf-frame");
    });
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
    const { port } = srv.address() as AddressInfo;
    try {
      const { channel, socket } = await openCapturedAddrChannel(`127.0.0.1:${port}`);
      try {
        const iter = channel.lines[Symbol.asyncIterator]();
        expect(await iter.next()).toEqual({ value: "queued-1", done: false });

        // Allow both the error and subsequent close event to fire before the next pull.
        await new Promise((res) => setTimeout(res, 20));
        socket.destroy(errnoError("EIO"));
        await new Promise((res) => setTimeout(res, 20));

        expect(await iter.next()).toEqual({ value: "queued-2", done: false });
        await expect(iter.next()).rejects.toThrow("read EIO");
      } finally {
        await channel.done();
      }
    } finally {
      for (const p of peers) p.destroy();
      srv.close();
    }
  });

  for (const code of ["ECONNRESET", "EPIPE"] as const) {
    test(`${code} is still treated as peer hang-up and ends lines cleanly`, async () => {
      const peers: Socket[] = [];
      const srv = createServer({ allowHalfOpen: true }, (sock) => {
        sock.on("error", () => {});
        peers.push(sock);
        sock.write("hello\n");
      });
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
      const { port } = srv.address() as AddressInfo;
      try {
        const { channel, socket } = await openCapturedAddrChannel(`127.0.0.1:${port}`);
        try {
          const iter = channel.lines[Symbol.asyncIterator]();
          expect(await iter.next()).toEqual({ value: "hello", done: false });

          const pending = iter.next();
          socket.destroy(errnoError(code));

          expect(await pending).toEqual({ value: undefined, done: true });
        } finally {
          await channel.done();
        }
      } finally {
        for (const p of peers) p.destroy();
        srv.close();
      }
    });
  }

  async function runServeChannelSubprocess(opts: {
    readonly code: string;
    readonly mode: "while-waiting" | "before-next" | "after-half-close";
  }): Promise<{ exitCode: number; stderr: string }> {
    const dir = mkdtempSync(join(tmpdir(), "tear-addr-err-"));
    const channelUrl = pathToFileURL(join(import.meta.dir, "..", "src", "channel.ts")).href;
    const scriptPath = join(dir, "host.ts");
    writeFileSync(
      scriptPath,
      [
        `import { Socket } from "node:net";`,
        `import { serveChannel } from ${JSON.stringify(channelUrl)};`,
        `let channelSocket: Socket | undefined;`,
        `const origSetNoDelay = Socket.prototype.setNoDelay;`,
        `Socket.prototype.setNoDelay = function (this: Socket, noDelay?: boolean) {`,
        `  if (channelSocket === undefined) channelSocket = this;`,
        `  return origSetNoDelay.call(this, noDelay);`,
        `};`,
        `const err = Object.assign(new Error(${JSON.stringify(`read ${opts.code}`)}), { code: ${JSON.stringify(opts.code)} });`,
        `await serveChannel(async (lines, write) => {`,
        `  for await (const line of lines) {`,
        `    write(line + "\\n");`,
        ...(opts.mode === "while-waiting"
          ? [
              `    if (line === "go") {`,
              `      setTimeout(() => channelSocket?.destroy(err), 30);`,
              `    }`,
            ]
          : opts.mode === "before-next"
            ? [
                `    if (line === "go") {`,
                `      channelSocket?.destroy(err);`,
                `      await new Promise((r) => setTimeout(r, 20));`,
                `    }`,
              ]
            : []),
        `  }`,
        ...(opts.mode === "after-half-close"
          ? [
              `  channelSocket?.destroy(err);`,
              `  await new Promise((r) => setTimeout(r, 20));`,
            ]
          : []),
        `});`,
      ].join("\n"),
    );

    const peers: Socket[] = [];
    const srv = createServer({ allowHalfOpen: true }, (sock) => {
      sock.on("error", () => {});
      peers.push(sock);
      sock.write("go\n");
      if (opts.mode === "after-half-close") {
        sock.end();
      }
    });
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
    const { port } = srv.address() as AddressInfo;

    try {
      const env: Record<string, string | undefined> = { ...process.env };
      delete env["TEAR_CHANNEL_FDS"];
      delete env["TEAR_CHANNEL_ADDR"];
      delete env["TEAR_SOCKET"];
      delete env["TEAR_SOCKET_TOKEN"];
      env["TEAR_CHANNEL_ADDR"] = `127.0.0.1:${port}`;

      const proc = Bun.spawn(["bun", scriptPath], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stderr };
    } finally {
      for (const p of peers) p.destroy();
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("serveChannel() reports non-hangup error to stderr and exits 1 (while awaiting next line)", async () => {
    const { exitCode, stderr } = await runServeChannelSubprocess({
      code: "ETIMEDOUT",
      mode: "while-waiting",
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("read ETIMEDOUT");
  });

  test("serveChannel() reports non-hangup error to stderr and exits 1 (error before next pull)", async () => {
    const { exitCode, stderr } = await runServeChannelSubprocess({
      code: "EIO",
      mode: "before-next",
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("read EIO");
  });

  test("serveChannel() reports non-hangup error after peer half-close before done() and exits 1", async () => {
    const { exitCode, stderr } = await runServeChannelSubprocess({
      code: "ETIMEDOUT",
      mode: "after-half-close",
    });
    expect(exitCode).toBe(1);
    expect(stderr).toContain("read ETIMEDOUT");
  });

  for (const code of ["ECONNRESET", "EPIPE"] as const) {
    test(`serveChannel() exits 0 with empty stderr on mid-session ${code}`, async () => {
      const { exitCode, stderr } = await runServeChannelSubprocess({
        code,
        mode: "while-waiting",
      });
      expect(exitCode).toBe(0);
      expect(stderr).toBe("");
    });
  }

  test("real peer RST followed by write() and done() exits 0 without unhandled ECONNRESET", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-addr-rst-"));
    const channelUrl = pathToFileURL(join(import.meta.dir, "..", "src", "channel.ts")).href;
    const scriptPath = join(dir, "rst-write-done.ts");
    const peers: Socket[] = [];
    const srv = createServer({ allowHalfOpen: true }, (sock) => {
      sock.on("error", () => {});
      peers.push(sock);
      sock.setEncoding("utf8");
      sock.write("go\n");
      let buf = "";
      sock.on("data", (chunk: string) => {
        buf += chunk;
        if (buf.includes("ready\n")) {
          sock.resetAndDestroy();
        }
      });
    });
    try {
      writeFileSync(
        scriptPath,
        [
          `import { openChannel } from ${JSON.stringify(channelUrl)};`,
          `const ch = await openChannel();`,
          `const iter = ch.lines[Symbol.asyncIterator]();`,
          `await iter.next();`,
          `ch.write("ready\\n");`,
          // Wait synchronously so the peer's real TCP RST lands before write() + done().
          `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);`,
          `ch.write("final\\n");`,
          `await ch.done();`,
          // Drain ticks so any unhandled trailing socket error would crash the child.
          `await new Promise((r) => setTimeout(r, 50));`,
        ].join("\n"),
      );
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
      const { port } = srv.address() as AddressInfo;

      const env: Record<string, string | undefined> = { ...process.env };
      delete env["TEAR_CHANNEL_FDS"];
      delete env["TEAR_CHANNEL_ADDR"];
      delete env["TEAR_SOCKET"];
      delete env["TEAR_SOCKET_TOKEN"];
      env["TEAR_CHANNEL_ADDR"] = `127.0.0.1:${port}`;

      const proc = Bun.spawn(["bun", scriptPath], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
    } finally {
      for (const p of peers) p.destroy();
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("socket.destroy(ECONNRESET) immediately before done() resolves cleanly without unhandled error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-addr-destroy-reset-"));
    const channelUrl = pathToFileURL(join(import.meta.dir, "..", "src", "channel.ts")).href;
    const scriptPath = join(dir, "destroy-reset-done.ts");
    const peers: Socket[] = [];
    const srv = createServer({ allowHalfOpen: true }, (sock) => {
      sock.on("error", () => {});
      peers.push(sock);
    });
    try {
      writeFileSync(
        scriptPath,
        [
          `import { Socket } from "node:net";`,
          `import { openChannel } from ${JSON.stringify(channelUrl)};`,
          `let sock: Socket | undefined;`,
          `const origSetNoDelay = Socket.prototype.setNoDelay;`,
          `Socket.prototype.setNoDelay = function (this: Socket, noDelay?: boolean) {`,
          `  if (sock === undefined) sock = this;`,
          `  return origSetNoDelay.call(this, noDelay);`,
          `};`,
          `const ch = await openChannel();`,
          `Socket.prototype.setNoDelay = origSetNoDelay;`,
          `sock!.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));`,
          `await ch.done();`,
          `await new Promise((r) => setTimeout(r, 50));`,
        ].join("\n"),
      );
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
      const { port } = srv.address() as AddressInfo;

      const env: Record<string, string | undefined> = { ...process.env };
      delete env["TEAR_CHANNEL_FDS"];
      delete env["TEAR_CHANNEL_ADDR"];
      delete env["TEAR_SOCKET"];
      delete env["TEAR_SOCKET_TOKEN"];
      env["TEAR_CHANNEL_ADDR"] = `127.0.0.1:${port}`;

      const proc = Bun.spawn(["bun", scriptPath], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
    } finally {
      for (const p of peers) p.destroy();
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("socket.destroy(ETIMEDOUT) immediately before done() rejects done() without unhandled error", async () => {
    const peers: Socket[] = [];
    const srv = createServer({ allowHalfOpen: true }, (sock) => {
      sock.on("error", () => {});
      peers.push(sock);
    });
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
    const { port } = srv.address() as AddressInfo;
    try {
      const { channel, socket } = await openCapturedAddrChannel(`127.0.0.1:${port}`);
      socket.destroy(errnoError("ETIMEDOUT"));
      await expect(channel.done()).rejects.toThrow("read ETIMEDOUT");
      // Drain ticks to ensure the queued error event does not surface as uncaught.
      await new Promise((res) => setTimeout(res, 30));
    } finally {
      for (const p of peers) p.destroy();
      srv.close();
    }
  });

  for (const envKey of ["TEAR_CHANNEL_ADDR", "TEAR_SOCKET"] as const) {
    test(`${envKey} done() is idempotent when called twice after a flush timeout`, async () => {
      const peers: Socket[] = [];
      const srv = createServer({ pauseOnConnect: true }, (sock) => {
        sock.on("error", () => {});
        peers.push(sock);
      });
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
      const { port } = srv.address() as AddressInfo;
      try {
        const channel = await withChannelEnv({ [envKey]: `127.0.0.1:${port}` }, () => openChannel());
        // Fill socket buffers with 16 MiB so socket.end() hits the 1s flush timeout and destroys.
        const chunk = "x".repeat(256 * 1024);
        for (let i = 0; i < 64; i++) channel.write(chunk);

        await channel.done();
        await new Promise((res) => setTimeout(res, 30));
        // A second done() (e.g. from a finally block) must resolve cleanly, not reject with
        // ECANCELED / Socket is closed left in socket.errored by the timeout's destroy().
        await expect(Promise.resolve(channel.done())).resolves.toBeUndefined();
      } finally {
        for (const p of peers) p.destroy();
        srv.close();
      }
    });

    test(`${envKey} repeated done() on a closed socket does not accumulate listeners or warn`, async () => {
      const peers: Socket[] = [];
      const srv = createServer({ allowHalfOpen: true }, (sock) => {
        sock.on("error", () => {});
        peers.push(sock);
      });
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
      const { port } = srv.address() as AddressInfo;
      const warnings: string[] = [];
      const onWarning = (w: Error) => {
        warnings.push(`${w.name}: ${w.message}`);
      };
      process.on("warning", onWarning);
      try {
        const { channel, socket } = await openCapturedAddrChannel(`127.0.0.1:${port}`, envKey);
        await channel.done();
        await new Promise((res) => setTimeout(res, 20));
        const errorListenersAfterFirst = socket.listenerCount("error");
        const closeListenersAfterFirst = socket.listenerCount("close");

        for (let i = 0; i < 15; i++) {
          await channel.done();
        }

        expect(socket.listenerCount("error")).toBeLessThanOrEqual(errorListenersAfterFirst);
        expect(socket.listenerCount("close")).toBeLessThanOrEqual(closeListenersAfterFirst);
        expect(warnings.filter((w) => w.includes("MaxListenersExceededWarning"))).toEqual([]);
      } finally {
        process.off("warning", onWarning);
        for (const p of peers) p.destroy();
        srv.close();
      }
    });

    test(`${envKey} done() rejects once on non-hangup error and resolves on subsequent calls`, async () => {
      const peers: Socket[] = [];
      const srv = createServer({ allowHalfOpen: true }, (sock) => {
        sock.on("error", () => {});
        peers.push(sock);
      });
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
      const { port } = srv.address() as AddressInfo;
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);
      try {
        // Sequential: first rejects, second (e.g. finally) resolves without re-rejecting.
        const firstRun = await openCapturedAddrChannel(`127.0.0.1:${port}`, envKey);
        firstRun.socket.destroy(errnoError("ETIMEDOUT"));
        await expect(firstRun.channel.done()).rejects.toThrow("read ETIMEDOUT");
        await expect(Promise.resolve(firstRun.channel.done())).resolves.toBeUndefined();

        // Concurrent: first rejects, second waits for the same flush and resolves cleanly.
        const secondRun = await openCapturedAddrChannel(`127.0.0.1:${port}`, envKey);
        secondRun.socket.destroy(errnoError("EIO"));
        const [r1, r2] = await Promise.allSettled([
          Promise.resolve(secondRun.channel.done()),
          Promise.resolve(secondRun.channel.done()),
        ]);
        expect(r1.status).toBe("rejected");
        if (r1.status === "rejected") {
          expect(String(r1.reason)).toContain("read EIO");
        }
        expect(r2).toEqual({ status: "fulfilled", value: undefined });

        await new Promise((res) => setTimeout(res, 30));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        for (const p of peers) p.destroy();
        srv.close();
      }
    });
  }
});
