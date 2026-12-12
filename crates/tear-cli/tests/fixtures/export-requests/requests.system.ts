import { assert, choice, reply, test } from "@tear/mbt";
import { messageHost } from "./kit.ts";

// Two requests are already open before the first delivery. Answer the second one first.
const client = messageHost("client", (ctx) => {
  const first = ctx.conn();
  const second = ctx.conn();
  for (const conn of [first, second]) {
    ctx.send(conn, "api", { kind: "request", method: "GET", url: ctx.urls.api + "/item", headers: {}, body: null });
  }
  let secondReplied = false;
  return {
    deliver(item) {
      if (item !== "timers" && item.conn === second) secondReplied = true;
    },
    act: () => secondReplied,
    observe: () => null,
  };
});

export default test({
  id: "out-of-order",
  hosts: { client },
  links: { client: ["api"] },
  services: ["api"],
  maxSteps: 2,
  choices(w) {
    return w.calls.length === 2
      ? [choice({ api: { call: w.calls[1]!.id, part: reply.json(200, { ok: true }) } })]
      : [choice({ client: { op: "check" } })];
  },
  reply(_w, _sent, value) {
    assert(!value, "second-replied", "second request was answered first");
  },
});
