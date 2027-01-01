/**
 * A plain Node.js app (no tear imports): each probe uses one of Node's APIs the way an app would,
 * statically imported as ESM or through `require`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { type ClientRequest, createServer, request, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import WebSocketDefault, { WebSocket as WsWebSocket, WebSocketServer } from "ws";
import { closeConnecting, logFailure } from "./ws-failure.ts";
import { HANDSHAKES, shake } from "./ws-protocols.ts";
import { logSubclass, logWsSubclass } from "./ws-subclass.ts";

const require = createRequire(import.meta.url);

export interface Probes {
  readonly log: unknown[];
  run(probe: string): unknown;
}

export function create(ctx: { dataDir: string; urls: Readonly<Record<string, string>> }, foreign: Uint8Array): Probes {
  const log: unknown[] = [];
  const file = join(ctx.dataDir, "note.txt");
  /** Sends a buffer of another realm, which Node refuses, then a `Uint8Array` of one; returns the refusal's code. */
  const sendForeign = (to: ClientRequest | ServerResponse) => {
    let code: unknown;
    try {
      to.write(foreign.buffer as never);
    } catch (err) {
      code = (err as { code?: unknown }).code;
      if ("statusCode" in to) to.statusCode = 500;
    }
    to.end(foreign);
    return code;
  };
  createServer((req, res) => {
    if (req.url === "/foreign") return void sendForeign(res);
    if (req.url === "/encoding") {
      try {
        res.write("ab", "bogus" as never);
      } catch (err) {
        res.end(`${(err as { code?: unknown }).code}, headersSent ${res.headersSent}`);
      }
      return;
    }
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
    "http foreign": () => sendForeign(request(`${ctx.urls["server"]}/upload`, { method: "POST" })),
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
    "blob open": async () => {
      let missing = "returned";
      try {
        fs.openAsBlob(`${file}.missing`).catch(() => {});
      } catch {
        missing = "threw";
      }
      await writeFile(file, "kept");
      const opening = fs.openAsBlob(file);
      fs.writeFileSync(file, "kept, then changed");
      const changed = await (await opening).text().catch((err: Error) => err.name);
      return { missing, changed };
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
    "ws global": () => {
      const g = new WebSocket(`${ctx.urls["server"]!.replace(/^http/, "ws")}/bin`);
      const initialBinaryType = g.binaryType;
      let earlyError = "";
      try {
        g.send("early");
      } catch (err) {
        earlyError = `${err instanceof DOMException}:${(err as DOMException).name}:${(err as DOMException).message}`;
      }
      g.addEventListener("message", async (ev) => {
        const data = ev.data as unknown;
        if (typeof data === "string") {
          log.push(["text", data]);
        } else if (data instanceof Blob) {
          log.push(["blob", [...new Uint8Array(await data.arrayBuffer())]]);
        } else if (data instanceof ArrayBuffer) {
          log.push(["arraybuffer", [...new Uint8Array(data)]]);
        } else if (Buffer.isBuffer(data)) {
          log.push(["buffer", [...data]]);
        } else {
          log.push(["other", typeof data]);
        }
      });
      return { initialBinaryType, earlyError, isWebSocket: g instanceof WebSocket };
    },
    "ws global mode": () => {
      const gAb = new WebSocket(`${ctx.urls["server"]!.replace(/^http/, "ws")}/ab`);
      gAb.binaryType = "arraybuffer";
      const gBuf = new WebSocket(`${ctx.urls["server"]!.replace(/^http/, "ws")}/buf`);
      gBuf.binaryType = "nodebuffer";
      for (const [label, s] of [["ab", gAb], ["buf", gBuf]] as const) {
        s.addEventListener("open", () => {
          s.send("hi");
          s.send(new Uint8Array([1, 2]).buffer);
          s.send(new Uint8Array([9, 3, 4, 9]).subarray(1, 3));
          s.send(new Blob([new Uint8Array([5])]));
        });
        s.addEventListener("message", (ev) => {
          const data = ev.data as unknown;
          if (data instanceof ArrayBuffer) log.push([`${label}:recv`, "arraybuffer", [...new Uint8Array(data)]]);
          else if (Buffer.isBuffer(data)) log.push([`${label}:recv`, "buffer", [...data]]);
          else log.push([`${label}:recv`, typeof data, data]);
        });
      }
      return "opened";
    },
    "ws api": () => {
      const sock = new WsWebSocket(`${ctx.urls["server"]!.replace(/^http/, "ws")}/api`) as unknown as WsWebSocket & {
        readonly url: string;
        binaryType: string;
        addEventListener(type: string, fn: (ev: unknown) => void, opts?: { once?: boolean }): void;
        removeEventListener(type: string, fn: (ev: unknown) => void): void;
        onopen: ((ev: Event) => unknown) | null;
        onmessage: ((ev: MessageEvent) => unknown) | null;
        onclose: ((ev: CloseEvent) => unknown) | null;
      };
      let earlyError = "";
      try {
        sock.send("early");
      } catch (err) {
        earlyError = `${err instanceof DOMException}:${(err as Error).name}:${(err as Error).message}`;
      }
      const binaryType = sock.binaryType;
      const removed = () => log.push(["removed"]);
      sock.addEventListener("open", removed);
      sock.removeEventListener("open", removed);
      sock.addEventListener("open", (ev) => log.push(["ael:open", (ev as Event).type, ((ev as Event).target as unknown) === sock]));
      sock.onopen = (ev) => log.push(["onopen", ev.type, (ev.target as unknown) === sock]);
      sock.addEventListener("message", (ev) => {
        const d = (ev as MessageEvent).data as unknown;
        log.push(["ael:message", typeof d, Buffer.isBuffer(d), typeof d === "string" ? d : [...(d as Buffer)]]);
      });
      sock.on("message", (d: Buffer, isBinary: boolean) => {
        log.push(["on:message", Buffer.isBuffer(d), isBinary, [...d]]);
      });
      sock.onmessage = (ev) => {
        const d = ev.data as unknown;
        log.push(["onmessage", typeof d, Buffer.isBuffer(d)]);
      };
      sock.onclose = (ev) => log.push(["onclose", ev.code, ev.reason, ev.wasClean]);
      return { binaryType, earlyError, url: sock.url };
    },
    "ws failures": () => {
      const url = ctx.urls["server"]!.replace(/^http/, "ws");
      for (const what of ["response", "cut", "refused", "lost", "closed"]) {
        const socket = new WebSocket(url);
        logFailure(what, socket, log);
        if (what === "closed") closeConnecting(what, socket, log);
      }
    },
    "ws handshakes": () => {
      for (const i of HANDSHAKES.keys()) {
        const own: unknown[] = [];
        log.push(own);
        void shake(`${ctx.urls["server"]!.replace(/^http/, "ws")}/${i}`, i, own);
      }
    },
    "ws buffers": () => {
      const views = [(b: ArrayBuffer) => Buffer.from(b), (b: ArrayBuffer) => new Uint8Array(b), (b: ArrayBuffer) => new DataView(b), (b: ArrayBuffer) => b];
      const detached = views.map((view) => {
        const memory = new ArrayBuffer(4);
        const data = view(memory);
        structuredClone(memory, { transfer: [memory] });
        return data;
      });
      const use = (s: WsWebSocket) => {
        for (const data of detached) {
          for (const call of [() => s.send(data), () => s.send(data, { binary: false }), () => s.ping(data), () => s.pong(data)]) {
            try {
              call();
              log.push("sent");
            } catch (err) {
              log.push((err as Error).name);
            }
          }
        }
      };
      new WebSocketServer({ path: "/buffers" }).on("connection", use);
      const s = new WsWebSocket(`${ctx.urls["server"]!.replace(/^http/, "ws")}/buffers`);
      s.on("open", () => use(s));
    },
    "ws subclass": () => void logSubclass(`${ctx.urls["server"]!.replace(/^http/, "ws")}/`, log),
    "ws package subclass": () => void logWsSubclass(WebSocketDefault, `${ctx.urls["server"]!.replace(/^http/, "ws")}/`, log, true),
    "ws blobs": () => {
      const url = ctx.urls["server"]!.replace(/^http/, "ws");
      const sent = (what: string) => (err?: Error) => log.push([what, err?.message ?? "sent"]);
      const inOrder = (s: WsWebSocket) => {
        s.send(new Blob(["1"]), sent("blob"));
        s.send("2", sent("text"));
        s.ping(new Blob(["3"]), undefined, sent("ping"));
        s.send(new Blob(["4"]), { binary: false }, sent("blob as text"));
        s.pong("5", undefined, sent("pong"));
        s.close(4000, "bye");
        log.push(["state", s.readyState]);
        s.send("late", sent("late"));
      };
      new WebSocketServer({ path: "/blobs" }).on("connection", inOrder);
      const client = (path: string, use: (s: WsWebSocket) => unknown) => {
        const s = new WsWebSocket(`${url}/${path}`);
        s.on("open", () => use(s));
        s.on("error", (err) => log.push(["error", err.message]));
        s.on("close", (code) => log.push(["close", code]));
      };
      client("order", inOrder);
      client("terminated", (s) => {
        s.send(new Blob(["1"]), sent("blob"));
        s.send("2", sent("text"));
        s.terminate();
      });
      client("changed", async (s) => {
        await writeFile(file, "kept");
        const blob = await fs.openAsBlob(file);
        await writeFile(file, "changed since");
        s.send(blob, sent("file"));
        s.send("2", sent("text"));
        s.close();
      });
      client("too long", (s) => {
        try {
          s.ping(new Blob(["x".repeat(126)]));
        } catch (err) {
          log.push([String(err)]);
        }
      });
      class Slow extends Blob {
        override arrayBuffer(): Promise<ArrayBuffer> {
          return new Promise<ArrayBuffer>(() => {});
        }
      }
      class Liar extends Blob {
        override get size(): number {
          return 0;
        }
      }
      class Tracked extends Blob {
        override arrayBuffer(): Promise<ArrayBuffer> {
          log.push(["second read started"]);
          return super.arrayBuffer();
        }
      }
      client("slow terminated", (s) => {
        s.send(new Slow(["1"]), sent("slow"));
        s.send(new Tracked(["2"]), sent("queued"));
        s.terminate();
      });
      client("liar ping", (s) => {
        s.ping(new Liar(["x".repeat(126)]), undefined, sent("liar"));
      });
      const native = (path: string, use: (s: WebSocket) => void) => {
        const s = new WebSocket(`${url}/${path}`);
        s.onopen = () => use(s);
      };
      native("global", (s) => {
        s.send(new Blob(["1"]));
        s.send("2");
      });
      native("global closed", (s) => {
        s.send("0");
        s.send(new Blob(["1"]));
        s.send("2");
        s.close(4000, "bye");
      });
      native("global slow closed", (s) => {
        s.send(new Slow(["1"]));
        s.close(1000, "bye");
      });
      return null;
    },
    "ws unreadable blobs": async () => {
      await writeFile(file, "kept");
      const bad = await fs.openAsBlob(file);
      await writeFile(file, "changed since");
      const uses: Record<string, (s: WsWebSocket, told: (what: string, then?: () => void) => (err?: Error) => void) => void> = {
        "callback sends": (s, told) => s.send(bad, told("bad", () => s.send("after", told("after")))),
        "queued callbacks send": (s, told) => {
          s.send(new Blob(["1"]), told("good"));
          s.send(bad, told("bad", () => s.send("after", told("after", () => s.ping("ping", undefined, told("ping"))))));
          s.send("2", told("queued"));
        },
        "callback closes": (s, told) => s.send(bad, told("bad", () => s.close(4000, "bye"))),
        "callback retries later": (s, told) => s.send(bad, told("bad", () => queueMicrotask(() => s.send("retry", told("retry"))))),
        "callback throws": (s, told) => {
          s.send(bad, told("bad", () => {
            throw new Error("callback threw");
          }));
          s.send("2", told("queued"));
        },
        "listener sends": (s, told) => {
          s.on("error", () => s.send("late", told("late")));
          s.send(bad);
        },
        "listener throws": (s, told) => {
          s.on("error", () => {
            throw new Error("listener threw");
          });
          s.send(bad, told("bad", () => s.send("after", told("after"))));
        },
        "no listener": (s) => s.send(bad),
      };
      const url = ctx.urls["server"]!.replace(/^http/, "ws");
      for (const [name, use] of Object.entries(uses)) {
        const start = (s: WsWebSocket) => {
          if (name !== "no listener") s.on("error", (err) => log.push(["error", err.message, s.readyState]));
          s.on("close", (code) => log.push(["close", code]));
          use(s, (what, then) => (err) => {
            log.push([what, err?.message ?? "sent", s.readyState]);
            then?.();
          });
        };
        new WebSocketServer({ path: `/${name}`.replaceAll(" ", "-") }).on("connection", start);
        const s = new WsWebSocket(`${url}/${name}`.replaceAll(" ", "-"));
        s.on("open", () => start(s));
      }
      const native = new WebSocket(`${url}/global`);
      native.onopen = () => {
        native.send(bad);
        native.send("queued");
      };
      native.onmessage = (ev) => (ev.data === "close" ? native.close(4000, "bye") : native.send("later"));
      return null;
    },
    "global unreadable blobs": () => {
      const reading = (name: string, read: () => Promise<ArrayBuffer>) => Object.assign(new Blob([name]), { arrayBuffer: () => (log.push(name), read()) });
      const bad = (name: string) => reading(name, () => Promise.reject(new Error(`can't read ${name}`)));
      let fail!: () => void;
      const held = reading("held", () => new Promise((_, reject) => (fail = () => reject(new Error("can't read held")))));
      const uses: Record<string, ((s: WebSocket) => void)[]> = {
        queued: [
          (s) => {
            s.send("0");
            s.send(new Blob(["1"]));
            s.send(bad("a"));
            s.send("2");
            s.send(new Blob(["3"]));
            queueMicrotask(() => s.send("4"));
            setImmediate(() => s.send("5"));
            setTimeout(() => s.send("6"), 0);
          },
        ],
        later: [(s) => s.send(bad("b")), (s) => s.send("1"), (s) => s.send(Uint8Array.of(2)), (s) => s.send(new Blob(["3"])), (s) => s.close(4000, "bye")],
        "more blobs": [(s) => s.send(bad("c")), (s) => s.send(bad("d")), (s) => s.send("1"), (s) => s.send(bad("e"))],
        closed: [
          (s) => {
            s.send(bad("f"));
            s.close(4000, "bye");
            s.send(bad("never read"));
          },
        ],
        "closed first": [
          (s) => {
            s.send(held);
            s.close(4000, "bye");
          },
          () => fail(),
        ],
        "as passed": [
          (s) => {
            const bytes = Buffer.from("1");
            s.send(new Blob(["0"]));
            s.send(bytes);
            bytes.write("2");
            s.send(reading("g", async () => Uint8Array.of(51).buffer));
            s.send(foreign.buffer);
            s.send(new SharedArrayBuffer(1));
            s.send(new Uint8Array(new SharedArrayBuffer(1)));
          },
        ],
        "close in toString": [
          (s) => {
            s.send(bad("h"));
            s.send({
              toString() {
                s.close(4000, "bye");
                return "x";
              },
            } as unknown as string);
            try {
              s.send({
                toString() {
                  throw new RangeError("converted while closing");
                },
              } as unknown as string);
            } catch (err) {
              log.push((err as Error).message);
            }
          },
        ],
        "close in blob": [
          (s) => {
            s.send(
              reading("i", () => {
                s.close(4000, "bye");
                return Promise.resolve(Uint8Array.of(88).buffer);
              }),
            );
          },
        ],
      };
      const url = ctx.urls["server"]!.replace(/^http/, "ws");
      for (const [name, steps] of Object.entries(uses)) {
        const s = new WebSocket(`${url}/${name}`);
        probes[name] = () => steps.shift()!(s);
      }
      return null;
    },
    "ws file blobs": async () => {
      const url = ctx.urls["server"]!.replace(/^http/, "ws");
      const open = (path: string) =>
        new Promise<WsWebSocket>((resolve) => {
          const s = new WsWebSocket(`${url}/${path}`);
          s.on("open", () => resolve(s));
        });
      const both = Promise.all([open("big"), open("small")]);
      const paths = ["big.txt", "small.txt"].map((name) => join(ctx.dataDir, name));
      await writeFile(paths[0]!, "x".repeat(500_000));
      await writeFile(paths[1]!, "small");
      const blobs = await Promise.all(paths.map((path) => fs.openAsBlob(path)));
      void both.then((socks) => socks.forEach((s, i) => s.send(blobs[i]!, () => log.push(["sent", i]))));
      return null;
    },
    "ws server": () => {
      const wss = new WebSocketServer({ path: "/api" });
      wss.on("connection", (socket: WsWebSocket & { onmessage: ((ev: MessageEvent) => unknown) | null }, req: { url?: string; headers: Record<string, string | undefined>; socket: { remoteAddress?: string; encrypted?: boolean }; connection: unknown; complete: boolean; httpVersion: string }) => {
        log.push([
          "req",
          {
            isReadable: req instanceof Readable,
            isRequest: req instanceof Request,
            url: req.url,
            host: req.headers["host"],
            remoteAddress: req.socket.remoteAddress,
            encrypted: req.socket.encrypted,
            connectionMatchesSocket: req.connection === req.socket,
            complete: req.complete,
            httpVersion: req.httpVersion,
            socketIsHooked: Object.getPrototypeOf(socket) === WsWebSocket.prototype,
          },
        ]);
        socket.onmessage = (ev) => log.push(["srv:onmessage", typeof ev.data, ev.data]);
      });
      return "listening";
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
