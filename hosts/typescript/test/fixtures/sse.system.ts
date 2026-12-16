import { test } from "@tear/mbt";
import { js } from "../../src/js/index.ts";

/** An app that reads one streamed answer from the `llm` fake service and keeps its text. */
function createApp(llm: string) {
  let text = "";
  let done = false;
  return {
    ask(): string {
      void fetch(`${llm}/v1/chat`, { method: "POST", body: "hi" })
        .then((r) => r.text())
        .then(
          (t) => {
            text = t;
            done = true;
          },
          (e) => {
            text = "error: " + String(e);
            done = true;
          },
        );
      return "asked";
    },
    snapshot: () => ({ text, done }),
  };
}

const app = js<ReturnType<typeof createApp>, "ask", { text: string; done: boolean }>({
  start: (ctx) => createApp(ctx.urls["llm"]!),
  act: (a) => a.ask(),
  observe: (a) => a.snapshot(),
});

export default test({
  id: "sse-probe",
  hosts: { app },
  links: { app: ["llm"] },
  services: ["llm"],
  maxSteps: 4,
  choices: () => [],
});
