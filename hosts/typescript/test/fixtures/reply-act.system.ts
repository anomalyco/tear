import { type ServicePart, normalizeReplyPart, test } from "@tear/mbt";
import { js } from "../../src/js/index.ts";

/** An app that reads one answer from the `llm` fake service and keeps its headers and text. */
function createApp(llm: string) {
  let headers: Record<string, string> | null = null;
  let text = "";
  return {
    ask(): string {
      void fetch(`${llm}/v1/chat`).then(async (r) => {
        headers = Object.fromEntries(r.headers);
        text = await r.text();
      });
      return "asked";
    },
    snapshot: () => ({ headers, text }),
  };
}

const app = js<ReturnType<typeof createApp>, "ask", ReturnType<ReturnType<typeof createApp>["snapshot"]>>({
  start: (ctx) => createApp(ctx.urls["llm"]!),
  act: (a) => a.ask(),
  observe: (a) => a.snapshot(),
});

type Action = { app: "ask" } | { llm: { call: string; part: ServicePart } };

/** Its own `act` copies each reply part, and takes only the kinds `tear test` gives it. */
export default test({
  id: "reply-act",
  hosts: { app },
  links: { app: ["llm"] },
  services: ["llm"],
  choices: () => [],
  act(w, action: Action) {
    if ("app" in action) w.hosts.app.send(action.app);
    else w.services.llm.reply(action.llm.call, normalizeReplyPart({ ...action.llm.part }));
  },
});
