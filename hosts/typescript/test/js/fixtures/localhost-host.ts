/** A host process whose app looks up `localhost`, as a server that listens on it by default does. */
import * as dns from "node:dns";
import * as dnsPromises from "node:dns/promises";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { js } from "../../../src/js/index.ts";
import { builtins } from "../../../src/builtins/index.ts";

type Callback = (err: Error | null, ...result: unknown[]) => void;
const lookup = dns.lookup as (...args: unknown[]) => unknown;
const callback = (...args: unknown[]) =>
  new Promise((resolve, reject) => {
    const done: Callback = (err, ...result) => (err === null ? resolve(result) : reject(err));
    lookup(...args, done);
  });

const probes: Record<string, () => unknown> = {
  callback: () => callback("localhost"),
  all: () => callback("localhost", { all: true }),
  "upper case": () => callback("LOCALHOST"),
  "family 4": () => callback("localhost", 4),
  "family 6": () => callback("localhost", 6),
  "family IPv6": () => callback("localhost", { family: "IPv6", all: true }),
  promises: () => dnsPromises.lookup("localhost"),
  "promises all": () => dns.promises.lookup("localhost", { all: true }),
  promisify: () => promisify(dns.lookup)("localhost"),
  // The answer comes later, but before any timer or I/O: every replay gets it at the same point.
  order: async () => {
    const order: string[] = [];
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        order.push("immediate");
        resolve();
      });
      lookup("localhost", () => order.push("answer"));
      order.push("returned");
    });
    return order;
  },
  "bad family": () => callback("localhost", { family: 7 }),
  "no callback": () => lookup("localhost"),
  "other name": () => callback("db.internal"),
  "name under localhost": () => callback("localhost.example.com"),
  resolver: () => dnsPromises.resolve4("localhost"),
};

await js<null, string>({
  engine: process.argv[2] as "bun" | "node",
  runtime: builtins(),
  // Fastify's default `listen({ port })`: one server on each address `localhost` has.
  start: async () => {
    const addresses = (await dnsPromises.lookup("localhost", { all: true })) as { address: string }[];
    for (const { address } of addresses) createServer((_req, res) => res.end(`hi from ${address}`)).listen(80, address);
    return null;
  },
  act: async (_app, probe) => {
    try {
      return await probes[probe]!();
    } catch (err) {
      return (err as { code?: string }).code ?? (err as Error).message;
    }
  },
}).serve();
