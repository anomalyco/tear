/** Opens an app's own subclass of the global `WebSocket` and logs what the app sees of it. Runs on Node and Bun, with tear and without. */
export function logSubclass(url: string, log: unknown[]): WebSocket {
  class Sub extends WebSocket {
    sent = 0;
    closed = "the app's"; // tear's socket has a `closed` too
    override onclose = () => log.push("never called: a field hides the accessor");
    override get url(): string {
      return `${super.url}#sub`;
    }
    override send(data: string): void {
      this.sent++;
      super.send(`sub ${data}`);
    }
    override close(code?: number, reason?: string): void {
      log.push(["close", code]);
      super.close(code, reason);
    }
    deliver(): string {
      return "the app's";
    }
  }
  const s = new Sub(url);
  log.push([s instanceof Sub, s instanceof WebSocket, Object.getPrototypeOf(s) === Sub.prototype, s.constructor === Sub]);
  log.push([s.readyState, s.url === `${url}#sub`, s.closed, s.deliver(), Object.keys(s).sort()]);
  s.addEventListener("open", (ev) => log.push(["open", ev.target === s, s.readyState]));
  s.onopen = function (ev) {
    s.binaryType = "arraybuffer";
    s.send("hi");
    log.push(["onopen", this === s, ev.target === s, s.binaryType, s.sent]);
  };
  s.onmessage = (ev) => {
    log.push(["message", ev.data]);
    s.close(1000, "bye");
  };
  s.addEventListener("close", (ev) => log.push(["closed", ev.code, ev.reason, ev.wasClean, s.readyState]));
  return s;
}

/** What it logs on real Node and Bun, with a server that echoes. */
export const SUBCLASS_LOG = [
  [true, true, true, true],
  [0, true, "the app's", "the app's", ["closed", "onclose", "sent"]],
  ["open", true, 1],
  ["onopen", true, true, "arraybuffer", 1],
  ["message", "sub hi"],
  ["close", 1000],
  ["closed", 1000, "bye", true, 3],
];
