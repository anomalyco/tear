import { assert, choice, test } from "@tear/mbt";
import { messageHost } from "./kit.ts";

// The id is too large for a JavaScript number, so parsing the body and writing it again changes it.
const body = '{"id":12345678901234567890}';
const type = "application/json; v=2";

const client = messageHost("client", (ctx) => {
  ctx.send(ctx.conn(), "api", { kind: "request", method: "GET", url: ctx.urls.api + "/item", headers: {}, body: null });
  let received: unknown = null;
  return {
    deliver(item) {
      if (item !== "timers" && item.kind === "response" && "body" in item) {
        received = [item.headers["content-type"], item.headers["content-length"], "text" in item.body ? item.body.text : null];
      }
    },
    act: () => received,
    observe: () => null,
  };
});

export default test({
  id: "json-reply",
  hosts: { client },
  links: { client: ["api"] },
  services: ["api"],
  maxSteps: 2,
  choices(w) {
    const call = w.calls[0];
    const text = `HTTP/1.1 200 OK\r\ncontent-type: ${type}\r\ncontent-length: ${body.length}\r\n\r\n${body}`;
    return call ? [choice({ api: { call: call.id, part: { kind: "respond", text } } })] : [choice({ client: { op: "read" } })];
  },
  reply(_w, _sent, value) {
    assert(JSON.stringify(value) !== JSON.stringify([type, String(body.length), body]), "exact-reply", "the app got the recorded reply");
  },
});
