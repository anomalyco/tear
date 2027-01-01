import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openChannel } from "../src/channel.ts";
import { act, close, open, outcome, replies } from "./wire.ts";

describe("serve on tear's channel", () => {
  test("frames go on TEAR_CHANNEL_FDS, and everything the app writes to stdout stays on stdout", async () => {
    const fixture = join(import.meta.dir, "fixtures", "chatty-host.ts");
    let stdoutText: string;
    let lines: string[];

    if (process.platform === "win32") {
      const chunks: string[] = [];
      let doneSock: () => void = () => {};
      const sockClosed = new Promise<void>((res) => {
        doneSock = res;
      });
      const srv = createServer({ allowHalfOpen: true }, (sock) => {
        sock.setEncoding("utf8");
        sock.on("data", (d: string) => {
          chunks.push(d);
          if (chunks.join("").split("\n").filter((l) => l.trim() !== "").length >= 2) {
            sock.end();
          }
        });
        sock.once("end", doneSock);
        sock.once("close", doneSock);
        sock.write(open(1) + close(2));
      });
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
      const { port } = srv.address() as AddressInfo;
      const proc = Bun.spawn(["bun", fixture], {
        env: { ...process.env, TEAR_CHANNEL_ADDR: `127.0.0.1:${port}` },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
        sockClosed,
      ]);
      srv.close();
      expect(exitCode).toBe(0);
      stdoutText = out;
      lines = chunks.join("").trim().split("\n");
    } else {
      const dir = mkdtempSync(join(tmpdir(), "tear-channel-"));
      const requests = join(dir, "requests");
      const frames = join(dir, "frames");
      writeFileSync(requests, open(1) + close(2));
      const proc = Bun.spawn(["sh", "-c", 'exec bun "$0" 3<"$1" 4>"$2"', fixture, requests, frames], {
        env: { ...process.env, TEAR_CHANNEL_FDS: "3,4" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(0);
      stdoutText = out;
      lines = readFileSync(frames, "utf8").trim().split("\n");
    }

    expect(replies(lines.map((l) => l + "\n")).map((r) => [r.id, outcome(r)])).toEqual([
      [1, null],
      [2, null],
    ]);
    for (const chatter of [
      "import-time log",
      "import-time Bun.stdout",
      "console.log chatter",
      "console.info chatter",
      "console.dir chatter",
      "console.table chatter",
      "process.stdout.write chatter",
      "fs.writeSync(1) chatter",
      "Bun.stdout chatter",
    ]) {
      expect(stdoutText).toContain(chatter);
    }
  });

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

  type ChannelTarget = {
    readonly label: string;
    readonly envKey: "TEAR_CHANNEL_ADDR" | "TEAR_SOCKET";
    readonly transport: "tcp" | "unix";
  };

  const channelTargets: ChannelTarget[] = [
    { label: "TEAR_CHANNEL_ADDR (tcp)", envKey: "TEAR_CHANNEL_ADDR", transport: "tcp" },
    { label: "TEAR_SOCKET (tcp)", envKey: "TEAR_SOCKET", transport: "tcp" },
    ...(process.platform !== "win32"
      ? [{ label: "TEAR_SOCKET (unix)", envKey: "TEAR_SOCKET" as const, transport: "unix" as const }]
      : []),
  ];

  async function listenOn(
    srv: ReturnType<typeof createServer>,
    transport: "tcp" | "unix",
  ): Promise<{ addr: string; cleanup: () => void }> {
    if (transport === "unix") {
      const dir = mkdtempSync(join(tmpdir(), "tear-sock-"));
      const sockPath = join(dir, "tear.sock");
      await new Promise<void>((res) => srv.listen(sockPath, res));
      return {
        addr: sockPath,
        cleanup: () => {
          srv.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }
    await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
    const { port } = srv.address() as AddressInfo;
    return {
      addr: `127.0.0.1:${port}`,
      cleanup: () => {
        srv.close();
      },
    };
  }

  function hangUpPeer(peer: Socket, transport: "tcp" | "unix"): void {
    if (transport === "tcp" && typeof peer.resetAndDestroy === "function") {
      peer.resetAndDestroy();
    } else {
      peer.destroy();
    }
  }

  for (const target of channelTargets) {
    test(`${target.label} done() has a bounded ~1s fallback when the peer stops reading`, async () => {
      const peers: Socket[] = [];
      const srv = createServer({ pauseOnConnect: true }, (sock) => {
        sock.on("error", () => {});
        peers.push(sock);
      });
      const { addr, cleanup } = await listenOn(srv, target.transport);
      try {
        const channel = await withChannelEnv({ [target.envKey]: addr }, () => openChannel());
        // Reuse one 256 KiB chunk to fill socket buffers so socket.end() blocks while paused.
        const chunk = "x".repeat(256 * 1024);
        for (let i = 0; i < 64; i++) channel.write(chunk);

        const started = performance.now();
        await channel.done();
        const elapsed = performance.now() - started;

        expect(elapsed).toBeLessThan(4_000);
      } finally {
        for (const p of peers) p.destroy();
        cleanup();
      }
    });

    test(`${target.label} done() ignores peer hang-up while flushing the final reply`, async () => {
      const peers: Socket[] = [];
      let peerReady: (sock: Socket) => void = () => {};
      const connected = new Promise<Socket>((res) => {
        peerReady = res;
      });
      const srv = createServer({ pauseOnConnect: true }, (sock) => {
        sock.on("error", () => {});
        peers.push(sock);
        peerReady(sock);
      });
      const { addr, cleanup } = await listenOn(srv, target.transport);
      try {
        const channel = await withChannelEnv({ [target.envKey]: addr }, () => openChannel());
        const peer = await connected;
        const chunk = "x".repeat(256 * 1024);
        for (let i = 0; i < 64; i++) channel.write(chunk);

        const donePromise = Promise.resolve(channel.done());
        await new Promise((res) => setTimeout(res, 50));
        hangUpPeer(peer, target.transport);

        const started = performance.now();
        await donePromise;
        expect(performance.now() - started).toBeLessThan(4_000);
      } finally {
        for (const p of peers) p.destroy();
        cleanup();
      }
    });
  }

  test("TEAR_SOCKET done() waits for a slow reader under the 1s bound to drain all bytes", async () => {
    const peers: Socket[] = [];
    let receivedBytes = 0;
    let peerEnded: () => void = () => {};
    const allRead = new Promise<void>((res) => {
      peerEnded = res;
    });
    const srv = createServer({ pauseOnConnect: true }, (sock) => {
      sock.on("error", () => {});
      peers.push(sock);
      setTimeout(() => {
        sock.on("data", (buf: Buffer) => {
          receivedBytes += buf.length;
        });
        sock.once("end", peerEnded);
        sock.once("close", peerEnded);
        sock.resume();
      }, 200);
    });
    const { addr, cleanup } = await listenOn(srv, "tcp");
    try {
      const channel = await withChannelEnv({ TEAR_SOCKET: addr }, () => openChannel());
      const payload = "y".repeat(256 * 1024) + "\n";
      const count = 16;
      for (let i = 0; i < count; i++) channel.write(payload);
      await channel.done();
      await allRead;
      // Hello line + 4 MiB payload must all arrive intact.
      expect(receivedBytes).toBeGreaterThanOrEqual(payload.length * count);
    } finally {
      for (const p of peers) p.destroy();
      cleanup();
    }
  });

  for (const target of channelTargets) {
    test(`${target.label} host exits 0 when peer hangs up right after a preempted close reply`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "tear-reset-host-"));
      const hostIndexUrl = pathToFileURL(join(import.meta.dir, "..", "src", "index.ts")).href;
      const scriptPath = join(dir, "hung-host.ts");
      writeFileSync(
        scriptPath,
        [
          `import { host, serveTests } from ${JSON.stringify(hostIndexUrl)};`,
          `const app = host({ open: () => ({}), act: () => new Promise<string>(() => {}) });`,
          `await serveTests([{`,
          `  kind: "tear-test",`,
          `  id: "t1",`,
          `  hosts: { app },`,
          `  choices: () => [],`,
          `  act(w, action) { w.hosts.app.send(action); },`,
          `}]);`,
        ].join("\n"),
      );
      const peers: Socket[] = [];
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      let proc: { kill(): void } | undefined;
      const hasHello = target.envKey === "TEAR_SOCKET";
      const srv = createServer({ allowHalfOpen: true }, (sock) => {
        peers.push(sock);
        sock.on("error", () => {});
        sock.setEncoding("utf8");
        let buf = "";
        let stage = hasHello ? 0 : 1;
        if (stage === 1) sock.write(open(1));
        sock.on("data", (d: string) => {
          buf += d;
          const lines = buf.split("\n").filter((l) => l.trim() !== "");
          if (stage === 0 && lines.length >= 1) {
            stage = 1;
            sock.write(open(1));
          } else if (stage === 1 && lines.length >= (hasHello ? 2 : 1)) {
            stage = 2;
            sock.write(act(2, "hang"));
            closeTimer = setTimeout(() => {
              if (!sock.destroyed) sock.write(close(3));
            }, 100);
          } else if (stage === 2 && lines.length >= (hasHello ? 3 : 2)) {
            stage = 3;
            hangUpPeer(sock, target.transport);
          }
        });
      });
      const { addr, cleanup } = await listenOn(srv, target.transport);
      try {
        const env: Record<string, string | undefined> = { ...process.env };
        delete env["TEAR_CHANNEL_FDS"];
        delete env["TEAR_CHANNEL_ADDR"];
        delete env["TEAR_SOCKET"];
        delete env["TEAR_SOCKET_TOKEN"];
        env[target.envKey] = addr;
        const spawned = Bun.spawn(["bun", scriptPath], {
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        proc = spawned;
        const [, stderrText, exitCode] = await Promise.all([
          new Response(spawned.stdout).text(),
          new Response(spawned.stderr).text(),
          spawned.exited,
        ]);
        expect(stderrText).toBe("");
        expect(exitCode).toBe(0);
      } finally {
        if (closeTimer !== undefined) clearTimeout(closeTimer);
        try {
          proc?.kill();
        } catch {}
        for (const p of peers) p.destroy();
        cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
