import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { Socket, createServer, type AddressInfo, type Server } from "node:net";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dial, openChannel } from "../src/channel.ts";
import { decodeSystemReply } from "../src/system/protocol.ts";
import { act, check, close, describe as describeReq, open } from "./wire.ts";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

interface Accepted {
  socket: Socket;
  nextLine: () => Promise<string>;
  end: () => void;
}

/** Accepts one connection and queues its lines from the moment it arrives. */
function nextConnection(server: Server): Promise<Accepted> {
  return new Promise((resolve) => {
    server.once("connection", (socket) => {
      socket.setEncoding("utf8");
      const rl = createInterface({ input: socket, crlfDelay: Infinity });
      const queue: string[] = [];
      let waiter: ((line: string) => void) | undefined;
      let rejecter: ((err: Error) => void) | undefined;
      rl.on("line", (line) => {
        if (waiter !== undefined) {
          const w = waiter;
          waiter = undefined;
          rejecter = undefined;
          w(line);
        } else {
          queue.push(line);
        }
      });
      rl.on("close", () => {
        if (rejecter !== undefined) {
          const r = rejecter;
          waiter = undefined;
          rejecter = undefined;
          r(new Error("connection closed before another line arrived"));
        }
      });
      resolve({
        socket,
        nextLine: () => {
          if (queue.length > 0) return Promise.resolve(queue.shift()!);
          return new Promise<string>((res, rej) => {
            waiter = res;
            rejecter = rej;
          });
        },
        end: () => rl.close(),
      });
    });
  });
}

function withEnv(keys: string[]): { restore: () => void } {
  const saved = new Map<string, string | undefined>();
  for (const key of keys) saved.set(key, process.env[key]);
  return {
    restore: () => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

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

  // The listener takes only the hello carrying the run's token, printed with the address.
  test("a dial sends the run token in the hello", async () => {
    const server = createServer();
    const accepted = nextConnection(server);
    const port = await listen(server);
    const previous = process.env["TEAR_SOCKET_TOKEN"];
    process.env["TEAR_SOCKET_TOKEN"] = "0a1b2c3d";
    try {
      const conn = await dial(`127.0.0.1:${port}`, "main");
      const { nextLine } = await accepted;
      expect(JSON.parse(await nextLine())).toEqual({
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

  // When the peer half-closes (sends FIN) before the client's final frame, the client must keep
  // its writable side open long enough to write it: dropping allowHalfOpen: true would end the
  // writable side on the peer's FIN and lose the frame.
  test("a dial still writes its final frame after the peer half-closes", async () => {
    const server = createServer({ allowHalfOpen: true });
    const accepted = nextConnection(server);
    const port = await listen(server);
    let connection: Accepted | undefined;
    try {
      const conn = await dial(`127.0.0.1:${port}`, "main");
      connection = await accepted;
      expect(JSON.parse(await connection.nextLine())).toEqual({ v: 4, hello: "host", name: "main" });
      connection.socket.end();
      const iterator = conn.lines[Symbol.asyncIterator]();
      expect((await iterator.next()).done).toBe(true);
      conn.write('{"v":4,"id":9,"ok":true}\n');
      const frame = await Promise.race([
        connection.nextLine(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("the client did not write its frame after the peer's FIN")), 1000),
        ),
      ]);
      expect(frame).toBe('{"v":4,"id":9,"ok":true}');
      conn.close();
    } finally {
      connection?.socket.destroy();
      server.close();
    }
  });

  // `tcp://` and `localhost` resolve to this machine, no token is sent without one, and the
  // stream disables Nagle before the hello is sent so a small frame is not held back behind a
  // delayed ACK.
  test("a dial accepts tcp://localhost, omits an absent token, and sets TCP_NODELAY before the hello", async () => {
    const server = createServer();
    const accepted = nextConnection(server);
    const port = await listen(server);
    const env = withEnv(["TEAR_SOCKET_TOKEN"]);
    delete process.env["TEAR_SOCKET_TOKEN"];
    const originalNoDelay = Socket.prototype.setNoDelay;
    const originalWrite = Socket.prototype.write;
    const events: string[] = [];
    Socket.prototype.setNoDelay = function (enable?: boolean) {
      events.push(`setNoDelay:${enable ?? true}`);
      return originalNoDelay.call(this, enable);
    };
    Socket.prototype.write = function (this: Socket, ...args: Parameters<typeof originalWrite>) {
      events.push(`write:${String(args[0])}`);
      return originalWrite.apply(this, args);
    } as typeof originalWrite;
    try {
      const conn = await dial(`tcp://localhost:${port}`, "api");
      const { nextLine } = await accepted;
      expect(JSON.parse(await nextLine())).toEqual({ v: 4, hello: "host", name: "api" });
      const noDelayAt = events.indexOf("setNoDelay:true");
      const helloAt = events.findIndex(
        (event) => event.startsWith("write:") && event.includes('"hello":"host"'),
      );
      expect(noDelayAt).toBeGreaterThanOrEqual(0);
      expect(helloAt).toBeGreaterThan(noDelayAt);
      conn.close();
    } finally {
      Socket.prototype.setNoDelay = originalNoDelay;
      Socket.prototype.write = originalWrite;
      env.restore();
      server.close();
    }
  });

  test("a loopback address is still TCP, and anything else is refused", async () => {
    for (const target of ["192.168.1.1:1", "tcp://192.168.1.1:1", "tcp://example.com:80"]) {
      const refused = await dial(target, "main").then(
        () => undefined,
        (e: Error) => e,
      );
      expect(refused?.message).toMatch(/loopback/);
    }
  });
});

describe("openChannel over loopback TCP", () => {
  // The host's own channel path: TEAR_SOCKET names the listener, the hello carries TEAR_HOST
  // and the token, the token is removed from the app's environment, frames flow both ways, and
  // a server half-close ends the lines and lets the host close its side cleanly.
  test("TEAR_SOCKET (bare and tcp://) says hello, serves frames, and half-closes cleanly", async () => {
    for (const target of [
      (port: number) => `127.0.0.1:${port}`,
      (port: number) => `tcp://127.0.0.1:${port}`,
    ]) {
      const server = createServer({ allowHalfOpen: true });
      const accepted = nextConnection(server);
      const port = await listen(server);
      const env = withEnv(["TEAR_SOCKET", "TEAR_HOST", "TEAR_SOCKET_TOKEN"]);
      process.env["TEAR_SOCKET"] = target(port);
      process.env["TEAR_HOST"] = "api";
      process.env["TEAR_SOCKET_TOKEN"] = "0a1b2c3d";
      try {
        const opening = openChannel();
        const connection = await accepted;
        const channel = await opening;
        expect(JSON.parse(await connection.nextLine())).toEqual({
          v: 4,
          hello: "host",
          name: "api",
          token: "0a1b2c3d",
        });
        expect(process.env["TEAR_SOCKET_TOKEN"]).toBeUndefined();

        connection.socket.write('{"v":4,"id":1,"ok":true}\n');
        const iterator = channel.lines[Symbol.asyncIterator]();
        expect(await iterator.next()).toEqual({
          value: '{"v":4,"id":1,"ok":true}',
          done: false,
        });

        channel.write('{"v":4,"id":1,"op":"describe"}\n');
        expect(await connection.nextLine()).toBe('{"v":4,"id":1,"op":"describe"}');

        const ended = new Promise<void>((resolve) => connection.socket.once("end", resolve));
        connection.socket.end();
        const done = await iterator.next();
        expect(done.done).toBe(true);
        await channel.done();
        await ended;
        connection.end();
      } finally {
        env.restore();
        server.close();
      }
    }
  });
});

describe("serveTests over loopback TCP", () => {
  test("TEAR_SOCKET (bare and tcp://) serves describe/open/act/check/close and exits 0", async () => {
    const fixture = join(import.meta.dir, "fixtures", "tcp-host.ts");
    for (const target of [
      (port: number) => `127.0.0.1:${port}`,
      (port: number) => `tcp://127.0.0.1:${port}`,
    ]) {
      const server = createServer({ allowHalfOpen: true });
      const accepted = nextConnection(server);
      const port = await listen(server);
      const proc = Bun.spawn(["bun", fixture], {
        env: {
          ...process.env,
          TEAR_SOCKET: target(port),
          TEAR_HOST: "api",
          TEAR_SOCKET_TOKEN: "0a1b2c3d",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const connection = await accepted;
        expect(JSON.parse(await connection.nextLine())).toEqual({
          v: 4,
          hello: "host",
          name: "api",
          token: "0a1b2c3d",
        });
        const ask = async (line: string) => {
          connection.socket.write(line + "\n");
          return decodeSystemReply((await connection.nextLine()) + "\n");
        };
        expect(await ask(describeReq(1))).toMatchObject({
          id: 1,
          ok: true,
          result: { tests: [{ id: "tcp-counter", hosts: ["app"] }] },
        });
        expect(await ask(open(2, { test: "tcp-counter" }))).toMatchObject({ id: 2, ok: true });
        expect(await ask(act(3, 2))).toMatchObject({ id: 3, ok: true, result: 2 });
        expect(await ask(check(4))).toMatchObject({ id: 4, ok: true });
        expect(await ask(close(5))).toMatchObject({ id: 5, ok: true });

        const ended = new Promise<void>((resolve) => connection.socket.once("end", resolve));
        connection.socket.end();
        const [exitCode] = await Promise.all([proc.exited, ended]);
        expect(exitCode).toBe(0);
        connection.end();
      } finally {
        proc.kill();
        server.close();
      }
    }
  });
});
