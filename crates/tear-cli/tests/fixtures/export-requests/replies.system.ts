import { assert, choice, reply, test, type ServicePart } from "@tear/mbt";
import { messageHost } from "./kit.ts";

// Three requests are open. The first is answered by a stream, cut into parts that end anywhere, the
// second by a plain response, and the third by a builder's.
const client = messageHost("client", (ctx) => {
  for (const conn of [ctx.conn(), ctx.conn(), ctx.conn()]) {
    ctx.send(conn, "api", { kind: "request", method: "GET", url: ctx.urls.api + "/item", headers: {}, body: null });
  }
  return { deliver() {}, act: () => null, observe: () => null };
});

const parts: ServicePart[] = [
  reply.sseHead(),
  { kind: "send", text: "3\r\na" },
  { kind: "send", text: "bc\r\n" },
  reply.sseJson({ z: 1, a: "é" }),
  reply.end(),
  { status: 418, json: { a: 1 }, headers: { "X-B": "1" } },
  reply.json(404, { z: [1, 2.5], a: null }),
];

export default test<{ api: { call: string; part: ServicePart } }>({
  id: "same-parts",
  hosts: { client },
  links: { client: ["api"] },
  services: ["api"],
  maxSteps: parts.length,
  choices: (w) => (w.calls.length > 0 ? [choice({ api: { call: w.calls[0]!.id, part: parts[w.step - 1]! } })] : []),
  act(w, { api }) {
    const [got, want] = [JSON.stringify(api.part), JSON.stringify(parts[w.step - 1])];
    assert(got === want, "same-part", `step ${w.step}: ${got}, not ${want}`);
    w.services["api"]!.reply(api.call, api.part);
  },
});
