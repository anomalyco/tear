import { assert, choice, test } from "@tear/mbt";
import { messageHost } from "./kit.ts";

// The service's HTTP/1.1 bytes, one send per step: the second send ends inside a chunk.
const sends = [{ text: "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n" }, { text: "5\r\nhel" }, { text: "lo\r\n" }];
const body = "hello";

const client = messageHost("client", (ctx) => {
  ctx.send(ctx.conn(), "api", { kind: "request", method: "GET", url: ctx.urls.api + "/item", headers: {}, body: null });
  let received = "";
  return {
    deliver(item) {
      if (item === "timers" || item.kind !== "chunk" || !("text" in item.body)) return;
      received += ctx.bug === "drops-last-byte" ? item.body.text.slice(0, -1) : item.body.text;
    },
    observe: () => received,
  };
});

export default test({
  id: "split-send",
  hosts: { client },
  links: { client: ["api"] },
  services: ["api"],
  bug: "drops-last-byte",
  maxSteps: sends.length,
  choices: (w) => w.calls.map((call) => choice({ api: { call: call.id, part: { kind: "send", ...sends[w.step - 1] } } })),
  check(w) {
    assert(w.step < sends.length || w.snapshots.client === body, "whole-body", "the app got the whole body");
  },
});
