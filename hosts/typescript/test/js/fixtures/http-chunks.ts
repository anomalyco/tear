/**
 * What `write` and `end` of node:http requests and responses do with every kind of body chunk. Run against a
 * real local server (mode `real`, under Node or Bun) or as a `js()` host process (mode `host`), so the real
 * run is the reference.
 */
import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import { runInNewContext } from "node:vm";

const mode = process.argv[2];
// Loaded only when this file runs as a process, as in http-client-scenarios.ts.
let http!: typeof import("node:http");
if (mode === "real" || mode === "host") http = (await import("node:http")).default;

const onBun = process.versions["bun"] !== undefined;
const ab = (): Uint8Array<ArrayBuffer> => Uint8Array.of(97, 98);
/** "ab" in another realm's buffer. Compiled here because tear refuses `node:vm` inside a trial. */
const foreign = runInNewContext("() => Uint8Array.of(97, 98)") as () => Uint8Array<ArrayBuffer>;
const shared = () => {
  const buffer = new SharedArrayBuffer(2);
  new Uint8Array(buffer).set(ab());
  return buffer;
};
function detached<T extends ArrayBuffer | ArrayBufferView<ArrayBuffer>>(v: T): T {
  const buffer = ArrayBuffer.isView(v) ? v.buffer : (v as ArrayBuffer);
  structuredClone(buffer, { transfer: [buffer] });
  return v;
}
/** A view from byte 4 on, of a buffer then shrunk to 2. */
function shrunk<T>(view: (b: ArrayBuffer) => T): T {
  const buffer = new (ArrayBuffer as new (n: number, o: object) => ArrayBuffer & { resize(n: number): void })(8, { maxByteLength: 8 });
  const v = view(buffer);
  buffer.resize(2);
  return v;
}

/** Body chunks, each made anew for its call. */
const CHUNKS: Record<string, () => unknown> = {
  "0": () => 0,
  "123": () => 123,
  NaN: () => NaN,
  true: () => true,
  false: () => false,
  "0n": () => 0n,
  "1n": () => 1n,
  "Symbol(x)": () => Symbol("x"),
  undefined: () => undefined,
  null: () => null,
  "{}": () => ({}),
  "a null-prototype object": () => Object.assign(Object.create(null), { a: 1, b: { c: 1 } }),
  "[]": () => [],
  "[97]": () => [97],
  Date: () => new Date(0),
  Map: () => new Map(),
  "a class's object": () => new (class Point {})(),
  "a toString that throws": () => ({ toString: () => { throw new Error("toString ran"); } }),
  "a constructor getter that throws": () => ({ get constructor() { throw new Error("constructor ran"); } }),
  "constructor: null": () => ({ constructor: null }),
  "a String object": () => new String("é"),
  "a String object whose toString throws": () => Object.assign(new String("a"), { toString() { throw new Error("conversion"); } }),
  '""': () => "",
  '"é"': () => "é",
  Buffer: () => Buffer.from("ab"),
  Uint8Array: ab,
  "a Uint8Array with byteOffset": () => {
    const view = new Uint8Array(Uint8Array.of(97, 98, 99).buffer, 0, 2);
    Object.defineProperty(view, "byteOffset", { value: 1 });
    return view;
  },
  "a Uint8Array with byteLength": () => {
    const view = Uint8Array.of(97, 98);
    Object.defineProperty(view, "byteLength", { value: 1 });
    return view;
  },
  "an empty Uint8Array": () => new Uint8Array(0),
  "a shared Uint8Array": () => new Uint8Array(shared()),
  "a foreign Uint8Array": foreign,
  Uint8ClampedArray: () => Uint8ClampedArray.of(97, 98),
  Int32Array: () => Int32Array.of(0x64636261),
  DataView: () => new DataView(ab().buffer),
  ArrayBuffer: () => ab().buffer,
  SharedArrayBuffer: shared,
  "a detached Uint8Array": () => detached(ab()),
  "a detached foreign Uint8Array": () => detached(foreign()),
  "a detached Buffer": () => detached(Buffer.from(ab().buffer)),
  "a detached Int32Array": () => detached(Int32Array.of(1)),
  "a detached DataView": () => detached(new DataView(ab().buffer)),
  "a detached ArrayBuffer": () => detached(ab().buffer),
  "a shrunk Uint8Array": () => shrunk((b) => new Uint8Array(b, 4, 4)),
  "a shrunk Int32Array": () => shrunk((b) => new Int32Array(b, 4, 1)),
  "a shrunk DataView": () => shrunk((b) => new DataView(b, 4, 4)),
};

type Call = (to: any, cb: () => void, firstCb: () => void) => unknown;
const CALLS: Record<string, Call> = {
  "end()": (to) => to.end(),
  "end(cb)": (to, cb) => to.end(cb),
  "end(another cb, cb)": (to, cb, firstCb) => to.end(firstCb, cb),
  "end(undefined, encoding, cb)": (to, cb) => to.end(undefined, "hex", cb),
  "end(null, encoding, cb)": (to, cb) => to.end(null, "hex", cb),
  "end(chunk)": (to) => to.end("é"),
  "end(chunk, encoding, cb)": (to, cb) => to.end("6162", "hex", cb),
  "end(123, encoding, cb)": (to, cb) => to.end(123, "hex", cb),
  "write()": (to) => to.write(),
  "write(cb)": (to, cb) => to.write(cb),
  "write(another cb, cb)": (to, cb, firstCb) => to.write(firstCb, cb),
  "write(chunk)": (to) => to.write("é"),
  "write(chunk, encoding, cb)": (to, cb) => to.write("6162", "hex", cb),
  "write(123, encoding, cb)": (to, cb) => to.write(123, "hex", cb),
};
for (const [name, make] of Object.entries(CHUNKS)) {
  CALLS[`write(${name})`] = (to, cb) => to.write(make(), cb);
  CALLS[`end(${name})`] = (to, cb) => to.end(make(), cb);
}

const calls = (method: string, chunks: string[]) => chunks.map((c) => `${method}(${c})`);
const REFUSED = ["123", "0", "{}", "undefined", "null", "Int32Array", "a constructor getter that throws"];
/** The calls made on a message that's open, ended or destroyed. */
export const STATES: Record<string, string[]> = {
  open: Object.keys(CALLS),
  ended: calls("write", ["Uint8Array", '""', ...REFUSED]),
  destroyed: [...calls("write", REFUSED), ...calls("end", REFUSED)],
};

/** Bodyless-response cases (HEAD, 204, 304) plus 205 as the validated control. */
export const BODYLESS: readonly {
  readonly id: string;
  readonly method: "GET" | "HEAD";
  readonly status: number;
  readonly writeHead: boolean;
  readonly call: string;
}[] = [
  { id: "204 statusCode end({})", method: "GET", status: 204, writeHead: false, call: "end({})" },
  { id: "204 statusCode write({})", method: "GET", status: 204, writeHead: false, call: "write({})" },
  { id: "204 writeHead end({})", method: "GET", status: 204, writeHead: true, call: "end({})" },
  { id: "204 writeHead write({})", method: "GET", status: 204, writeHead: true, call: "write({})" },
  { id: "304 statusCode end({})", method: "GET", status: 304, writeHead: false, call: "end({})" },
  { id: "304 statusCode write({})", method: "GET", status: 304, writeHead: false, call: "write({})" },
  { id: "HEAD 200 statusCode end({})", method: "HEAD", status: 200, writeHead: false, call: "end({})" },
  { id: "HEAD 200 statusCode write({})", method: "HEAD", status: 200, writeHead: false, call: "write({})" },
  { id: "HEAD 200 writeHead end({})", method: "HEAD", status: 200, writeHead: true, call: "end({})" },
  { id: "204 statusCode end(throwing String)", method: "GET", status: 204, writeHead: false, call: "end(a String object whose toString throws)" },
  { id: "204 statusCode end(0)", method: "GET", status: 204, writeHead: false, call: "end(0)" },
  { id: "204 statusCode end(NaN)", method: "GET", status: 204, writeHead: false, call: "end(NaN)" },
  { id: "204 statusCode end(false)", method: "GET", status: 204, writeHead: false, call: "end(false)" },
  { id: "204 statusCode end(0n)", method: "GET", status: 204, writeHead: false, call: "end(0n)" },
  { id: "204 statusCode write(0)", method: "GET", status: 204, writeHead: false, call: "write(0)" },
  { id: "204 statusCode write(false)", method: "GET", status: 204, writeHead: false, call: "write(false)" },
  { id: "204 writeHead end(0)", method: "GET", status: 204, writeHead: true, call: "end(0)" },
  { id: "204 writeHead write(0)", method: "GET", status: 204, writeHead: true, call: "write(0)" },
  { id: "304 statusCode end(false)", method: "GET", status: 304, writeHead: false, call: "end(false)" },
  { id: "304 statusCode write(NaN)", method: "GET", status: 304, writeHead: false, call: "write(NaN)" },
  { id: "HEAD 200 statusCode end(0n)", method: "HEAD", status: 200, writeHead: false, call: "end(0n)" },
  { id: "HEAD 200 statusCode write(0n)", method: "HEAD", status: 200, writeHead: false, call: "write(0n)" },
  { id: "HEAD 200 writeHead end(0)", method: "HEAD", status: 200, writeHead: true, call: "end(0)" },
  { id: "205 statusCode end({})", method: "GET", status: 205, writeHead: false, call: "end({})" },
  { id: "205 statusCode write({})", method: "GET", status: 205, writeHead: false, call: "write({})" },
];

export interface Outcome {
  /** What the call returned or threw. */
  result: string;
  /** A request's `error` events. */
  errors?: unknown[];
  ended?: boolean;
  // Of a message that was open:
  calledBack?: number;
  calledFirst?: number;
  /** Whether a response's head went out with the call, so that it's too late to answer 500. */
  headersSent?: boolean;
  /** What the peer got. */
  body?: string;
}
/** By `<side> <state>`, then by call. */
export type Outcomes = Record<string, Record<string, Outcome>>;

const outcomes: Outcomes = {};
const pathOf = (side: string, state: string, call: string) => `/${[side, state, call].map(encodeURIComponent).join("/")}`;
const outcomeAt = (path: string) => {
  const [side, state, call] = path.slice(1).split("/").map(decodeURIComponent);
  return outcomes[`${side} ${state}`]![call!]!;
};

/** Makes `call` on a message in `state`, then ends one that's still open. */
function attempt(side: "client" | "server", state: string, call: string, to: ClientRequest | ServerResponse): void {
  const open = state === "open";
  const twoCbs = call.includes("another cb");
  const errors: unknown[] = [];
  const outcome: Outcome = {
    result: "",
    ...(side === "client" && { errors }),
    ...(open && { calledBack: 0 }),
    ...(open && twoCbs && { calledFirst: 0 }),
  };
  (outcomes[`${side} ${state}`] ??= {})[call] = outcome;
  to.on("error", (e) => errors.push((e as { code?: unknown }).code));
  if (state === "ended") to.end();
  if (state === "destroyed") to.destroy();
  let threw = false;
  try {
    const r = CALLS[call]!(
      to,
      () => open && outcome.calledBack!++,
      () => open && twoCbs && outcome.calledFirst!++,
    );
    outcome.result = r === to ? "itself" : String(r);
  } catch (e) {
    const { name, code, message } = e as Error & { code?: unknown };
    threw = true;
    outcome.result = `${name} ${String(code)} ${message}`;
  }
  outcome.ended = to.writableEnded;
  if (!open) return;
  if (side === "server") outcome.headersSent = to.headersSent;
  if (to.writableEnded) return;
  if (side === "server" && threw) {
    // Node has framed the response for the chunk it then can't send.
    if (to.headersSent) return void to.destroy();
    (to as ServerResponse).statusCode = 500;
  }
  to.end("|");
}

function serveBodyless(id: string, res: ServerResponse): void {
  const spec = BODYLESS.find((b) => b.id === id)!;
  const outcome: Outcome = { result: "", calledBack: 0 };
  (outcomes["server bodyless"] ??= {})[id] = outcome;
  res.on("error", () => {});
  if (spec.writeHead) res.writeHead(spec.status);
  else res.statusCode = spec.status;
  let threw = false;
  try {
    const r = CALLS[spec.call]!(res, () => outcome.calledBack!++, () => {});
    outcome.result = r === res ? "itself" : String(r);
  } catch (e) {
    const { name, code, message } = e as Error & { code?: unknown };
    threw = true;
    outcome.result = `${name} ${String(code)} ${message}`;
  }
  outcome.ended = res.writableEnded;
  outcome.headersSent = res.headersSent;
  if (res.writableEnded) return;
  if (threw) {
    if (res.headersSent) {
      // Null-body statuses (204/304) have no body framing to corrupt; finish cleanly so both real and
      // simulated servers deliver the same response.
      if (res.statusCode === 204 || res.statusCode === 304) return void res.end();
      return void res.destroy();
    }
    res.statusCode = 500;
  }
  res.end();
}

/** Makes every client call, each on its own request: an open one has a connection, and one chunk sent. */
async function runClient(base: string, sent: (req: ClientRequest) => Promise<void>, done: (req: ClientRequest) => Promise<void>): Promise<void> {
  for (const [state, names] of Object.entries(STATES))
    for (const call of names) {
      // Bun fails such a request later, when its socket closes.
      if (onBun && call.includes("a detached Buffer")) continue;
      const req = http.request(base + pathOf("client", state, call), { method: "POST" }, (res) => void res.resume());
      if (state === "open") {
        req.write("|");
        await sent(req);
      }
      const closed = done(req);
      attempt("client", state, call, req);
      await closed;
    }
}

function serve(req: IncomingMessage, res: ServerResponse): void {
  const [, state, call] = req.url!.slice(1).split("/").map(decodeURIComponent);
  if (state === "bodyless") return serveBodyless(call!, res);
  attempt("server", state!, call!, res);
}

async function runReal(): Promise<void> {
  let arrived: (() => void) | undefined;
  const server = http.createServer((req, res) => {
    if (req.url!.startsWith("/server/")) return serve(req, res);
    arrived?.();
    const parts: Buffer[] = [];
    req.on("error", () => {});
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const outcome = outcomeAt(req.url!);
      if (req.url!.startsWith("/client/open/")) outcome.body = Buffer.concat(parts).toString();
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  await runClient(
    base,
    () => new Promise((resolve) => (arrived = resolve)),
    (req) => new Promise((resolve) => req.on("close", resolve)),
  );
  for (const [state, names] of Object.entries(STATES))
    for (const call of names) {
      const body = await new Promise<string | undefined>((resolve) => {
        const req = http.get(base + pathOf("server", state, call), (res) => {
          const parts: Buffer[] = [];
          res.on("data", (c: Buffer) => parts.push(c));
          res.on("end", () => resolve(`${res.statusCode} ${Buffer.concat(parts)}`));
          res.on("error", () => resolve(undefined));
        });
        req.on("error", () => resolve(undefined));
      });
      if (state === "open" && body !== undefined) outcomeAt(pathOf("server", state, call)).body = body;
    }
  for (const spec of BODYLESS) {
    const body = await new Promise<string | undefined>((resolve) => {
      const req = http.request(base + pathOf("server", "bodyless", spec.id), { method: spec.method }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => resolve(`${res.statusCode} ${Buffer.concat(parts)}`));
        res.on("error", () => resolve(undefined));
      });
      req.on("error", () => resolve(undefined));
      req.end();
    });
    if (body !== undefined) outcomes["server bodyless"]![spec.id]!.body = body;
  }
  console.log(JSON.stringify(outcomes));
  process.exit(0);
}

if (mode === "real") await runReal();
else if (mode === "host") {
  const { js } = await import("../../../src/js/index.ts");
  await js<null, { kind: "run" | "outcomes" }>({
    checks: false,
    start: () => {
      http.createServer(serve).listen(80);
      return null;
    },
    act: async (_app, a) => {
      if (a.kind === "outcomes") return outcomes;
      await runClient("http://server.tear.test", async () => {}, async () => {});
    },
  }).serve();
}
