/**
 * A plain Node.js app (no tear imports): each probe uses one of Node's APIs the way an app would,
 * statically imported as ESM or through `require`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import WebSocketDefault, { WebSocket as WsWebSocket, WebSocketServer } from "ws";

const require = createRequire(import.meta.url);

export interface Probes {
  readonly log: unknown[];
  run(probe: string): unknown;
}

export function create(ctx: { dataDir: string; urls: Readonly<Record<string, string>> }): Probes {
  const log: unknown[] = [];
  const file = join(ctx.dataDir, "note.txt");
  createServer((req, res) => {
    res.setHeader("set-cookie", ["a=1; Path=/", "b=2; Path=/"]);
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`hello ${req.url}`);
  }).listen(8080);
  const probes: Record<string, () => unknown> = {
    engine: () => ({ node: process.versions.node, bun: typeof Bun, release: process.release.name, pid: process.pid }),
    uuid: () => [randomUUID(), randomUUID()],
    fifo: () =>
      new Promise((resolve) => {
        const got: string[] = [];
        const push = (what: string) => {
          got.push(what);
          if (got.length === 6) resolve(got);
        };
        const { port1, port2 } = new MessageChannel();
        port2.onmessage = (e) => push(`p${e.data}`);
        for (const i of [1, 2, 3]) port1.postMessage(i);
        for (const i of [1, 2, 3]) setImmediate(() => push(`i${i}`));
      }),
    fs: async () => {
      await writeFile(file, "kept");
      const viaPromises = await readFile(file, "utf8");
      const viaCallback = await new Promise<string>((resolve, reject) => fs.readFile(file, "utf8", (err, text) => (err ? reject(err) : resolve(text))));
      const fd = fs.openSync(file, "r");
      const { bytesRead } = await promisify(fs.read)(fd, Buffer.alloc(4), 0, 4, 0);
      fs.closeSync(fd);
      return { viaPromises, viaCallback, bytesRead, exists: fs.existsSync(file) };
    },
    "fetch stream": () => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("streamed "));
          c.enqueue(new TextEncoder().encode("body"));
          c.close();
        },
      });
      void fetch(`${ctx.urls["server"]}/upload`, { method: "POST", body, duplex: "half" } as RequestInit).then(
        async (r) => log.push(["fetched", r.status, await r.text()]),
        (err: unknown) => log.push(["fetch failed", String(err)]),
      );
      return "sent";
    },
    "async context": () => {
      const store = new AsyncLocalStorage<string>();
      const note = (what: string) => log.push([what, store.getStore()]);
      store.run("set", () => {
        setImmediate(() => note("immediate"));
        setTimeout(() => note("timeout"), 5);
      });
      const signal = store.run("made", () => AbortSignal.timeout(5));
      store.run("listening", () =>
        signal.addEventListener("abort", () => {
          note("abort");
          queueMicrotask(() => note("after abort"));
        }),
      );
      return null;
    },
    "port context": async () => {
      const store = new AsyncLocalStorage<string>();
      const heard: unknown[] = [];
      const turn = () => new Promise((r) => setImmediate(r));
      const { port1, port2 } = store.run("made", () => new MessageChannel());
      const none = new MessageChannel();
      store.run("listening", () => {
        port1.onmessage = () => heard.push(["port1", store.getStore()]);
        none.port2.onmessage = () => heard.push(["made in none", store.getStore() ?? null]);
      });
      await store.run("posting", async () => {
        port2.postMessage(1);
        none.port1.postMessage(1);
        port1.postMessage("early");
        await turn();
      });
      store.run("listening", () =>
        port2.addEventListener("message", () => {
          heard.push(["port2", store.getStore()]);
          queueMicrotask(() => heard.push(["after port2", store.getStore()]));
          store.enterWith("entered");
        }),
      );
      port1.postMessage("late");
      await turn();
      return heard;
    },
    "stream transfer": () => {
      try {
        const stream = new ReadableStream();
        new MessageChannel().port1.postMessage(stream, [stream as unknown as ArrayBuffer]);
        return "transferred";
      } catch (err) {
        return `caught ${(err as Error).name}`;
      }
    },
    "blob reads": async () => {
      await writeFile(file, "kept");
      const [blob] = await Promise.all([fs.openAsBlob(file), fs.openAsBlob(file)]);
      const order: string[] = [];
      const read = async (what: string, from: Blob) => order.push(`${what}: ${await from.text()}`);
      await Promise.all([read("file", blob), read("slice", blob.slice(1)), read("made", new Blob([blob, "!"]))]);
      return order;
    },
    ws: () => {
      const required = require("ws") as typeof WebSocketDefault & { WebSocketServer: unknown };
      const socket = new WsWebSocket(`${ctx.urls["server"]!.replace(/^http/, "ws")}/live`);
      socket.on("open", () => log.push(["ws open"]));
      return {
        esmNamed: typeof WsWebSocket,
        esmDefault: WebSocketDefault === WsWebSocket,
        cjs: required === WebSocketDefault,
        cjsServer: required.WebSocketServer === WebSocketServer,
      };
    },
    spawn: () => {
      const child = spawn("echo", ["hi"]);
      child.stdout.on("data", (d: Buffer) => log.push(["stdout", d.toString()]));
      child.on("close", (code) => log.push(["close", code]));
      return child.pid;
    },
    net: () => {
      try {
        createConnection({ host: "127.0.0.1", port: 1 }).on("error", () => {});
        return "escaped";
      } catch (err) {
        return `caught ${(err as Error).name}`;
      }
    },
  };
  return {
    log,
    run: (probe) => probes[probe]!(),
  };
}
