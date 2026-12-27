import { EventEmitter } from "node:events";
import type { incoming } from "./node-http.ts";
import type { WsServer, WsSocket } from "./ws.ts";

export type UpgradeRequest = ReturnType<typeof incoming>;
export type UpgradeCallback = (socket: WsSocket, req: unknown) => void;

/** The raw transport is not simulated: only a rejection or a hand-off to ws is supported.
 * Unknown operations fail the node, even if the app catches the thrown error. */
export function nodeUpgrade(req: UpgradeRequest, encrypted: boolean, refuse: (check: string) => Error) {
  let phase: "waiting" | "rejected" | "pending" | "failed" | "handed-off" = "waiting";
  let onReject: (() => void) | undefined;

  let invalid = false;
  let status: number | null = null;
  let destroyed = false;
  let closeEmitted = false;
  const events = new EventEmitter();
  const fail = (check: string): never => {
    invalid = true;
    throw refuse(check);
  };
  const reject = (...args: unknown[]) => {
    if (args.length > 0 && args[0] !== undefined) fail("raw upgrade socket destroy(error)");
    if (phase === "handed-off") fail("raw upgrade socket after handleUpgrade()");
    const pending = phase === "pending";
    phase = "rejected";
    destroyed = true;
    if (pending) onReject?.();
    return socket;
  };
  const write = (data: unknown, ...args: unknown[]) => {
    if (args.length > 0) fail("raw upgrade socket write() with extra arguments");
    if (phase !== "waiting" && phase !== "failed") fail("raw upgrade socket write()");
    const match = /^(?:HTTP\/1\.[01]) ([45]\d\d) [^\r\n]*\r\n(?:[^\r\n]*\r\n)*\r\n$/.exec(typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : "");
    if (match === null) fail("raw upgrade socket write() (only a complete HTTP rejection head is supported)");
    status = Number(match![1]);
    phase = "rejected";
    return true;
  };
  const event = (name: string) => {
    if (name !== "error" && name !== "close") fail(`raw upgrade socket event ${name}`);
    return name;
  };
  const end = (data?: unknown, ...args: unknown[]) => {
    if (args.length > 0) fail("raw upgrade socket end() with extra arguments");
    if (data !== undefined) write(data);
    return reject();
  };
  const methods = {
    remoteAddress: "127.0.0.1", remotePort: 0, encrypted,
    authorized: encrypted ? false : undefined,
    get destroyed() { return destroyed; },
    get readable() { return !destroyed; },
    get writable() { return !destroyed; },
    write, end, destroy: reject,
    on(name: string, listener: (...args: unknown[]) => void) { events.on(event(name), listener); return socket; },
    once(name: string, listener: (...args: unknown[]) => void) { events.once(event(name), listener); return socket; },
    removeListener(name: string, listener: (...args: unknown[]) => void) { events.removeListener(event(name), listener); return socket; },
    off(name: string, listener: (...args: unknown[]) => void) { events.off(event(name), listener); return socket; },
  };
  const socket = new Proxy(methods, {
    get(target, key, receiver) {
      if (key === "then") return undefined;
      if (Object.hasOwn(target, key)) return Reflect.get(target, key, receiver);
      return fail(`raw upgrade socket ${String(key)}`);
    },
    set() { return fail("raw upgrade socket property assignment"); },
    defineProperty() { return fail("raw upgrade socket property definition"); },
    deleteProperty() { return fail("raw upgrade socket property deletion"); },
    setPrototypeOf() { return fail("raw upgrade socket prototype change"); },
  });
  const head = Buffer.alloc(0);
  const initial = JSON.stringify([req.method, req.url, req.headers]);
  req.socket = req.connection = socket;
  return {
    req, socket, head,
    choose(server: WsServer, args: unknown[]) {
      if (args.length !== 4 || args[0] !== req || args[1] !== socket || args[2] !== head || typeof args[3] !== "function")
        fail("handleUpgrade() with a foreign request, socket, head or callback");
      if (invalid || phase !== "waiting" || req.destroyed) fail("handleUpgrade() on a rejected or repeated upgrade");
      if (req.socket !== socket || req.connection !== socket || JSON.stringify([req.method, req.url, req.headers]) !== initial)
        fail("handleUpgrade() with modified handshake request");
      phase = "pending";
      return { server, callback: args[3] as UpgradeCallback };
    },
    handedOff: () => phase === "pending" || phase === "handed-off",
    awaitingHandoff: () => phase === "waiting",
    verificationFailed() {
      phase = "failed";
      onReject = undefined;
    },
    canAccept: () => !invalid && phase === "pending",
    onReject(callback: () => void) { onReject = callback; },
    markAccepted() {
      if (invalid || phase !== "pending") fail("handleUpgrade() after rejection or unsupported socket operation");
      phase = "handed-off";
      onReject = undefined;
    },
    invalidate: fail,
    close(silent = false) {
      if (closeEmitted) return;
      closeEmitted = true;
      phase = "rejected";
      destroyed = true;
      onReject = undefined;
      if (!silent) events.emit("close", false);
    },
    reason: () => status === null ? "refused the upgrade" : `refused the upgrade (${status})`,
  };
}
