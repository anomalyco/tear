/**
 * A concurrent step whose second act leaves a rejection nobody handles, driven over in-memory
 * lines and written to stdout (bun test reports unhandled rejections itself, so this runs as a
 * process of its own).
 */
import { host, serveTestsOn, type Test } from "../../src/index.ts";
import { act, close, fromLines, open, turn } from "../wire.ts";

const app = host<Record<string, never>, string, string>({
  clock: "virtual",
  open: () => ({}),
  act(_app, action) {
    if (action === "unhandled") void Promise.reject(new Error("nobody handled this"));
    return action;
  },
  round: (_app, actions) => {
    for (const action of actions) {
      if (action === "unhandled") void Promise.reject(new Error("nobody handled this"));
    }
    return actions;
  },
});

const t1: Test<string, undefined, { app: typeof app }> = {
  kind: "tear-test",
  id: "t1",
  hosts: { app },
  concurrency: 2,
  choices: () => [],
  act(w, action) {
    w.hosts.app.send(action);
  },
};
const lines = [open(1), act(2, "ok", { replay: [], calls: 2 }), act(3, "unhandled"), turn(4), close(5)];
await serveTestsOn([t1], fromLines(lines), (frame) => process.stdout.write(frame));
