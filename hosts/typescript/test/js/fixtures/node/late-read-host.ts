/**
 * A `js({ engine: "node" })` host whose sockets send a `Blob` that's read once its trial has ended:
 * before the next one opens, or during it. This file loads once per process, so it keeps the read.
 */
import { type JsHost, js } from "../../../../src/js/index.ts";
import { raw } from "../../../../src/system/raw.ts";

type How = "resolve" | "reject";
type Action = { socket: "ws" | "global"; atClose: How | null } | { settle: How };

let settle!: (how: How) => void;
class Held extends Blob {
  override arrayBuffer(): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      settle = (how) => {
        if (how !== "resolve") return reject(new Error("unreadable"));
        const buf = new ArrayBuffer(1);
        Object.defineProperty(buf, "byteLength", {
          get() {
            // If tear inspects the resolved buffer after its trial ended, this leaks into the next trial's outbox.
            new WebSocket("ws://server.tear.test/stale-bytes");
            return 1;
          },
        });
        resolve(buf);
      };
    });
  }
}

/** Queued behind Held: if its body is ever read, it opens a socket visible in the next trial's outbox. */
class Queued extends Blob {
  override arrayBuffer(): Promise<ArrayBuffer> {
    new WebSocket("ws://server.tear.test/stale");
    return Promise.resolve(new ArrayBuffer(1));
  }
}

/** Settles the read as soon as no trial is open. */
function settleAtClose(how: How): void {
  if (host.platform().currentNode() === null) settle(how);
  else raw.setImmediate!(() => settleAtClose(how));
}

/** Fails the turn, which then doesn't wait for the read. */
function endEarly(): void {
  setTimeout(() => {
    throw new Error("ended early");
  }, 0);
}

const host: JsHost<null, Action> = js<null, Action>({
  engine: "node",
  start: () => null,
  act: async (_app, a) => {
    if ("settle" in a) return settle(a.settle);
    if (a.atClose !== null) settleAtClose(a.atClose);
    const url = "ws://server.tear.test/";
    if (a.socket === "ws") {
      const s = new (await import("ws")).WebSocket(url);
      s.on("open", () => {
        s.send(new Held(), (err) => {
          if (err) throw err;
        });
        s.send(new Queued());
        endEarly();
      });
      s.on("close", endEarly);
    } else {
      const s = new WebSocket(url);
      s.onopen = () => {
        s.send(new Held());
        s.send(new Queued());
        endEarly();
      };
      s.onclose = endEarly;
    }
  },
});
await host.serve();
