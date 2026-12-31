/** A global `WebSocket`'s subprotocols, asked for and answered. Runs on Bun and on Node, with tear and without. */
import { createHash } from "node:crypto";
import { createServer, type AddressInfo, type Socket } from "node:net";

const set = (...all: unknown[]) => new Set(all);
const headed = (value: string) => ({ "Sec-WebSocket-Protocol": value });
const header = headed("h");

/** Something the constructor has to throw `name` for as soon as it reads it. */
const thrown = (name: string): never => {
  throw new RangeError(name);
};
/** An iterable whose `Symbol.iterator` can be read `times` times. */
const readable = (times: number, items: unknown[] = ["a", "b"]) => ({
  get [Symbol.iterator]() {
    return times-- > 0 ? () => items.values() : thrown("read again");
  },
});
/** Its first item turns into `b` once the second is asked for. */
function* changing() {
  let now = "a";
  yield { toString: () => now };
  now = "b";
  yield "c";
}
/** An iterable of a symbol, which logs what's called on it, and throws if it's asked for more. */
const symbols = (log: unknown[]) => {
  let items = 1;
  return {
    [Symbol.iterator]: () => ({
      next: () => (log.push("next"), items-- > 0 ? { value: Symbol("s"), done: false } : thrown("too late")),
      return: () => (log.push("return"), {}),
    }),
  };
};

/** What the app passes as `protocols`, which may log what's read of it, and the subprotocol the server answers with, if any. */
export const HANDSHAKES: [protocols: (log: unknown[]) => unknown, answer?: string][] = [
  // Converted
  [() => undefined],
  [() => null, "null"],
  [() => 123, "123"],
  [() => true, "true"],
  [() => [1, 2], "2"],
  [() => [null, undefined, ["x"]], "x"],
  [() => set("a", "b"), "b"],
  [() => set()],
  [() => ["a", "b"].values(), "a"],
  [() => new String("ab"), "b"],
  [() => ({})],
  [() => new Date(0)],
  [() => () => {}],
  [() => ({ protocols: set("a", 5) }), "5"],
  [() => ({ protocols: 5 }), "5"],
  [() => ({ protocols: undefined })],
  [() => Object.assign(() => {}, { protocols: "f" }), "f"],
  [() => ({ protocols: [], protocol: "p" })],
  // Only Bun reads `protocol`, and only Node takes these nulls for something
  ...[5, "a b", ["a", "b"]].map((protocol): [() => unknown] => [() => ({ protocol })]),
  [() => ({ protocols: null, protocol: "p" }), "p"],
  [() => ({ [Symbol.iterator]: null })],
  // Refused
  ...["", " ", "a b", "a,b", " a", "a/b", "café \\ €", "a\r\nx: 1", [""], ["a", "a"], ["a", "b", "B"], ["a", "a", "b b"], [["a", "b"]], [{}], [Symbol("s")]].map((p): [() => unknown] => [() => p]),
  ...["", "a b", ["a", "A"], {}, new Date(Number.NaN), Symbol("s")].map((protocols): [() => unknown] => [() => ({ protocols })]),
  [() => set("a b")],
  [() => new Map([["a", "b"]])],
  [() => ({ protocols: "a b", headers: header })],
  [() => ({ protocols: ["a", "a"], headers: header })],
  // Answered with another one, or with none
  [() => ["a", "b"]],
  [() => ["a", "b"], "c"],
  [() => ["a", "b"], "A"],
  [() => ["a", "b"], "a, b"],
  [() => ["a", "b"], ""],
  [() => ({ headers: header })],
  [() => ({ headers: header }), "h"],
  [() => ({ headers: header }), "c"],
  [() => ({ protocols: ["a"], headers: header })],
  [() => ({ protocols: ["a"], headers: header }), "h"],
  [() => ({ protocols: ["a"], headers: header }), "a"],
  // Answered with spaces around it
  ...[" a", "\ta", "a ", "a\t", " \ta\t ", " ", "\t", "a, b "].flatMap((answer): [() => unknown, string][] => [
    [() => ["a", "b"], answer],
    [() => ({ headers: headed("a") }), answer],
  ]),
  // Read one item at a time, and no more often than the engine does
  [changing],
  [() => ({ protocols: changing() })],
  [() => ({ protocol: changing() })],
  [symbols],
  [(log) => ({ protocols: symbols(log) })],
  ...[1, 2].flatMap((times): [() => unknown][] => [[() => readable(times)], [() => ({ protocols: readable(times) })], [() => ({ protocol: readable(times) })]]),
  // Bun's `protocol` counts even if it's falsy, is checked beside a header too, and loses to any header
  ...["", 0, false, null, "a b", ["a", "A"], [Symbol("s")], [], {}, "p"].flatMap((protocol): [() => unknown][] => [
    [() => ({ protocol })],
    [() => ({ protocol, headers: header })],
    [() => ({ protocol, headers: headed("") })],
  ]),
  ...["", " ", ",", "a,,b", "a b"].flatMap((value): [() => unknown, string?][] => [
    [() => ({ protocols: ["p"], headers: headed(value) })],
    [() => ({ protocols: ["p"], headers: headed(value) }), "p"],
    [() => ({ protocols: ["a b"], headers: headed(value) })],
  ]),
  // Read in order: a getter that changes what was read, or throws
  [() => {
    const headers = headed("a");
    return { headers, get protocols() { return (headers["Sec-WebSocket-Protocol"] = "b"), ["x"]; } };
  }, "a"],
  [() => {
    const headers = new Headers(headed("a"));
    return { headers, get protocols() { return headers.set("Sec-WebSocket-Protocol", "b"), ["x"]; } };
  }, "a"],
  [() => ({ get protocol() { return thrown("protocol"); }, get protocols() { return thrown("protocols"); }, get headers() { return thrown("headers"); } })],
  [() => ({ get protocol() { return thrown("protocol"); }, get protocols() { return thrown("protocols"); } })],
  [() => ({ get protocol() { return thrown("protocol"); }, protocols: "a" })],
  [() => ({ get protocols() { return thrown("protocols"); }, headers: { x: { toString: () => thrown("a header") } } })],
  [() => ({ protocols: "a b", headers: { "a b": "bad name" } })],
  [() => ({ protocols: ["a", "a"], headers: [["a b", "bad name"]] })],
  // Headers that aren't names and values at all come first
  ...[{ x: "\u0100" }, { x: Symbol("s") }, ["xy"], [5], 5].map((headers): [() => unknown] => [() => ({ protocols: "a b", headers })]),
  ...[
    () => ({ [Symbol("s")]: "x" }),
    (log: unknown[]) => ({ get "\u0100"() { return log.push("get"), "x"; } }),
    () => Object.defineProperty({}, Symbol("s"), { enumerable: false, value: "x" }),
    (log: unknown[]) => Object.defineProperty({}, "\u0100", { enumerable: false, get: () => (log.push("get"), "x") }),
  ].flatMap((make): [(log: unknown[]) => unknown][] => [
    [(log) => ({ headers: make(log) })],
    [(log) => ({ protocols: "a b", headers: make(log) })],
  ]),
  [() => ({ headers: readable(1, [set("Sec-WebSocket-Protocol", "h")]) }), "h"],
  [(log) => ({ protocols: { [Symbol.iterator]: () => (log.push("protocols"), ["a"].values()) } })],
];

/** Opens a socket for the handshake at `i`, and logs what it throws, or its events until it has opened or failed. */
export function shake(url: string, i: number, log: unknown[]): Promise<void> {
  return new Promise((done) => {
    let socket: WebSocket;
    let reads = 0;
    const address = { toString: () => (reads++ > 0 ? thrown("the URL, again") : (log.push("url"), url)) };
    try {
      socket = new WebSocket(address as unknown as string, HANDSHAKES[i]![0](log) as string[]);
    } catch (err) {
      const { name, message, constructor } = err as Error;
      log.push(["throws", constructor.name, name, name === "TypeError" ? "" : message]); // Node's TypeErrors name undici's own arguments
      return done();
    }
    const state = () => [socket.readyState, socket.protocol];
    socket.onopen = () => {
      log.push(["open", ...state()]);
      socket.onerror = socket.onclose = null;
      done();
    };
    socket.onerror = (ev) => log.push(["error", (ev as ErrorEvent).message.replace(url, "URL"), ...state()]);
    socket.onclose = (ev) => {
      log.push(["close", ev.code, ev.reason, ev.wasClean, ...state()]);
      done();
    };
  });
}

/** What the runtime's own `WebSocket` does over TCP: for each handshake, the subprotocols the server was asked for, and the log. */
export async function realHandshakes(): Promise<{ asked?: string; log: unknown[] }[]> {
  const all: { asked?: string; log: unknown[] }[] = [];
  const open: Socket[] = [];
  const server = createServer((sock) => {
    open.push(sock);
    let head = "";
    sock.on("error", () => {});
    sock.on("data", (chunk) => {
      if (head.includes("\r\n\r\n")) return;
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      const value = (name: string) => new RegExp(`^${name}: *(.*)\r$`, "im").exec(head)?.[1];
      const i = Number(/^GET .(\d+)/.exec(head)![1]);
      const answer = HANDSHAKES[i]![1];
      all[i]!.asked = (value("sec-websocket-protocol") ?? "").split(",").map((p) => p.trim()).filter(Boolean).join(", "); // as a server reads it
      const accept = createHash("sha1").update(`${value("sec-websocket-key")}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      const lines = ["HTTP/1.1 101 Switching Protocols", "upgrade: websocket", "connection: Upgrade", `sec-websocket-accept: ${accept}`];
      if (answer !== undefined) lines.push(`sec-websocket-protocol: ${answer}`);
      sock.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
  });
  await new Promise<void>((done) => void server.listen(0, "127.0.0.1", done));
  for (const i of HANDSHAKES.keys()) {
    all.push({ log: [] });
    await shake(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/${i}`, i, all[i]!.log);
  }
  server.close();
  for (const sock of open) sock.destroy();
  return all;
}
