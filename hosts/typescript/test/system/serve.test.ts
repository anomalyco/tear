import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEAR_EPOCH_NS, decodeSystemReply, encodeSystemRequest } from "../../src/system/index.ts";

/** Every channel directory a test made, removed after it. */
let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("serveSystem on tear's channel", () => {
  test("serves TEAR_CHANNEL_FDS, unsets it for the app, and keeps stdout the app's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-system-channel-"));
    dirs.push(dir);
    const requests = join(dir, "requests");
    const frames = join(dir, "frames");
    writeFileSync(
      requests,
      encodeSystemRequest(1, {
        op: "open",
        seed: 1n,
        nowNs: TEAR_EPOCH_NS,
        nodes: ["client", "server"],
        urls: {},
        dataDir: dir,
        bug: null,
        restart: false,
      }) +
        encodeSystemRequest(2, { op: "act", node: "client", nowNs: TEAR_EPOCH_NS, action: { kind: "env" }, schedules: {} }) +
        encodeSystemRequest(3, { op: "close" }),
    );
    const fixture = join(import.meta.dir, "..", "fixtures", "system-host.ts");
    let stdoutText: string;
    let stderrText: string;
    let exitCode: number;
    let rawFrames: string;
    if (process.platform === "win32") {
      const payload = readFileSync(requests, "utf8");
      const chunks: string[] = [];
      let doneSock: () => void = () => {};
      const sockClosed = new Promise<void>((res) => {
        doneSock = res;
      });
      const srv = createServer({ allowHalfOpen: true }, (sock) => {
        sock.setEncoding("utf8");
        sock.on("data", (d: string) => {
          chunks.push(d);
          if (chunks.join("").split("\n").filter((l) => l.trim() !== "").length >= 3) {
            sock.end();
          }
        });
        sock.once("end", doneSock);
        sock.once("close", doneSock);
        sock.write(payload);
      });
      await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
      const { port } = srv.address() as AddressInfo;
      const proc = Bun.spawn(["bun", fixture], {
        env: { ...process.env, TEAR_CHANNEL_ADDR: `127.0.0.1:${port}` },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      [stdoutText, stderrText, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
        sockClosed,
      ]).then(([o, e, c]) => [o, e, c]);
      srv.close();
      rawFrames = chunks.join("");
    } else {
      const proc = Bun.spawn(["sh", "-c", 'exec bun "$0" 3<"$1" 4>"$2"', fixture, requests, frames], {
        env: { ...process.env, TEAR_CHANNEL_FDS: "3,4" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      [stdoutText, stderrText, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      rawFrames = readFileSync(frames, "utf8");
    }
    expect(stderrText).toBe("");
    expect(exitCode).toBe(0);
    expect(stdoutText).toContain("app chatter on stdout");
    const replies = rawFrames.trim().split("\n").map(decodeSystemReply);
    expect(replies.map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [2, true],
      [3, true],
    ]);
    expect(replies[1]).toMatchObject({ result: { channel: null } });
  });
});
