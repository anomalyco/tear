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

  test("stdin/stdout channel delivers a reply larger than the pipe buffer to a slow reader after process.stdout is touched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-stdio-eagain-"));
    const hostFile = join(dir, "big-host.ts");
    const indexPath = join(import.meta.dir, "..", "src", "index.ts");
    const payloadLen = 2_000_000;
    writeFileSync(
      hostFile,
      [
        `import { host, serveTests, type Test } from ${JSON.stringify(indexPath)};`,
        `const app = host<Record<string, never>, string, string>({`,
        `  open: () => { process.stdout.write("app log\\n"); return {}; },`,
        `  act: (_app, text) => text.repeat(${payloadLen}),`,
        `});`,
        `const big: Test<string, undefined, { app: typeof app }> = {`,
        `  kind: "tear-test", id: "big", hosts: { app },`,
        `  choices: () => [],`,
        `  act(w, action) { w.hosts.app.send(action); },`,
        `};`,
        `await serveTests([big]);`,
        ``,
      ].join("\n"),
    );

    const requests = [
      JSON.stringify({
        v: 4,
        id: 1,
        op: "open",
        seed: "1",
        nowNs: "1767225600000000000",
        nodes: ["app"],
        urls: {},
        dataDir: "",
        bug: null,
        restart: false,
      }),
      JSON.stringify({
        v: 4,
        id: 2,
        op: "act",
        node: "app",
        nowNs: "1767225600000000000",
        action: "x",
        schedules: {},
      }),
      JSON.stringify({ v: 4, id: 3, op: "close" }),
    ].join("\n") + "\n";

    const env = { ...process.env };
    delete env["TEAR_CHANNEL_FDS"];
    delete env["TEAR_CHANNEL_ADDR"];
    delete env["TEAR_SOCKET"];
    const proc = Bun.spawn(["bun", hostFile], {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    proc.stdin.write(requests);
    proc.stdin.end();

    // Give the host time to fill the pipe buffer before draining stdout.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const [out, err, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(err).toBe("");
    expect(exitCode).toBe(0);
    expect(out).toContain("app log\n");
    expect(out.length).toBeGreaterThan(payloadLen);
    expect(out).toContain("x".repeat(1024));
  });
});
