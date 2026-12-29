import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  // JSON allows U+2028 and U+2029 unescaped in a string; only `\n` ends a frame.
  describe("a string holding U+2028 and U+2029 reaches the app and comes back whole", () => {
    const fixture = join(import.meta.dir, "fixtures", "chatty-host.ts");
    const text = "a\u2028b\u2029c";
    const requests = open(1) + act(2, text) + close(3);
    const env = { ...process.env, TEAR_CHANNEL_FDS: undefined, TEAR_CHANNEL_ADDR: undefined, TEAR_SOCKET: undefined };
    const outcomes = (frames: string) => replies(frames.trim().split("\n").map((l) => l + "\n")).map((r) => [r.id, outcome(r)]);
    const echoed = [
      [1, null],
      [2, text],
      [3, null],
    ];

    test.skipIf(process.platform === "win32")("on TEAR_CHANNEL_FDS", async () => {
      const dir = mkdtempSync(join(tmpdir(), "tear-channel-"));
      const input = join(dir, "requests");
      const output = join(dir, "frames");
      writeFileSync(input, requests);
      const proc = Bun.spawn(["sh", "-c", 'exec bun "$0" 3<"$1" 4>"$2"', fixture, input, output], {
        env: { ...env, TEAR_CHANNEL_FDS: "3,4" },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      expect(await new Response(proc.stderr).text()).toBe("");
      expect(outcomes(readFileSync(output, "utf8"))).toEqual(echoed);
    });

    test("on TEAR_SOCKET", async () => {
      let received = "";
      let ended = () => {};
      const allReceived = new Promise<void>((resolve) => (ended = resolve));
      const server = createServer({ allowHalfOpen: true }, (socket) => {
        socket.setEncoding("utf8");
        socket.on("data", (d: string) => (received += d));
        socket.once("end", ended);
        socket.end(requests);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const proc = Bun.spawn(["bun", fixture], {
          env: { ...env, TEAR_SOCKET: `127.0.0.1:${(server.address() as AddressInfo).port}` },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
        });
        expect(await new Response(proc.stderr).text()).toBe("");
        await allReceived;
        // The first line is the hello.
        expect(outcomes(received.slice(received.indexOf("\n")))).toEqual(echoed);
      } finally {
        server.close();
      }
    });

    test("on stdin and stdout", async () => {
      const proc = Bun.spawn(["bun", fixture], { env, stdin: new Blob([requests]), stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(err).toBe("");
      // The app's own output shares stdout with the frames here.
      const frames = out.split("\n").filter((l) => l.startsWith('{"v":4,'));
      expect(outcomes(frames.join("\n"))).toEqual(echoed);
    });
  });
});
