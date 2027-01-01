/** Opens an app's own subclass of the global `WebSocket` and logs what the app sees of it. Runs on Node and Bun, with tear and without. */
export function logSubclass(url: string, log: unknown[]): WebSocket {
  // An app's wrapper, there before the first subclass socket.
  const { get, set, ...rest } = Object.getOwnPropertyDescriptor(WebSocket.prototype, "binaryType")!;
  Object.defineProperty(WebSocket.prototype, "binaryType", { ...rest, get() { return get!.call(this); }, set(type) { set!.call(this, type); } });
  Object.defineProperty(WebSocket.prototype, "protocol", { enumerable: false });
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
  log.push(["protocol", Object.getOwnPropertyDescriptor(WebSocket.prototype, "protocol")!.enumerable]);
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
  ["protocol", false],
  ["open", true, 1],
  ["onopen", true, true, "arraybuffer", 1],
  ["message", "sub hi"],
  ["close", 1000],
  ["closed", 1000, "bye", true, 3],
];

/**
 * Opens three sockets of the `ws` package: from an app's own subclass, from a proxied class, and a
 * proxied one. Logs what the app sees of each. The app has wrapped an accessor first, and then may
 * freeze the prototype. Runs on Node and Bun, with tear and without.
 */
export function logWsSubclass(WebSocket: any, url: string, log: unknown[], freeze = false): any[] {
  const { get, ...rest } = Object.getOwnPropertyDescriptor(WebSocket.prototype, "readyState")!;
  Object.defineProperty(WebSocket.prototype, "readyState", { ...rest, get(this: unknown) { return get!.call(this); } });
  class Sub extends WebSocket {
    sent = 0;
    inner = "the app's"; // tear's socket has one too
    get readyState(): number {
      return super.readyState;
    }
    send(data: string): void {
      this.sent++;
      super.send(`sub ${data}`);
    }
    emit(event: string, ...args: unknown[]): boolean {
      return super.emit(event, ...(event === "message" ? [`${args[0]}, emitted`, args[1]] : args));
    }
    own(): unknown[] {
      return [this instanceof Sub, Object.getPrototypeOf(this) === Sub.prototype, this.sent, this.inner];
    }
  }
  const { close } = Sub.prototype as any; // inherited, and wrapped as an app's instrumentation does
  (Sub.prototype as any).close = function (code: number, reason: string) {
    close.call(this, code, `${reason}, wrapped`);
  };
  if (freeze) Object.freeze(WebSocket.prototype);
  const sockets: Record<string, any> = {
    subclass: new (Sub as any)(url),
    "proxied class": new (new Proxy(WebSocket, {}))(url),
    "proxied socket": new Proxy(new WebSocket(url), {}),
  };
  return Object.entries(sockets).map(([name, s]) => {
    const seen: unknown[] = [name, s instanceof WebSocket, s.readyState, s.binaryType];
    log.push(seen);
    s.on("open", () => {
      s.pause();
      seen.push(["paused", s.isPaused]);
      s.resume();
      s.send("hi");
      seen.push(["open", s.readyState, s.own?.() ?? "ws's"]);
    });
    s.onmessage = (ev: MessageEvent) => seen.push(["onmessage", ev.data, ev.target === s]);
    s.on("message", () => s.close(1000, "bye"));
    s.on("close", (code: number, reason: Buffer) => seen.push(["close", code, String(reason), s.readyState]));
    return s;
  });
}

/** What it logs with `ws` 8.23.4 on Node and with Bun's own, with a server that echoes. */
export const WS_SUBCLASS_LOG = [
  ["subclass", true, 0, "nodebuffer", ["paused", true], ["open", 1, [true, true, 1, "the app's"]], ["onmessage", "sub hi, emitted", true], ["close", 1000, "bye, wrapped", 3]],
  ["proxied class", true, 0, "nodebuffer", ["paused", true], ["open", 1, "ws's"], ["onmessage", "hi", true], ["close", 1000, "bye", 3]],
  ["proxied socket", true, 0, "nodebuffer", ["paused", true], ["open", 1, "ws's"], ["onmessage", "hi", false], ["close", 1000, "bye", 3]],
];
