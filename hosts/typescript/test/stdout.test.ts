import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { close, open, outcome, replies } from "./wire.ts";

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
});
