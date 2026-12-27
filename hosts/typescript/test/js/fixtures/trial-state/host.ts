/** A `js()` host process with state of its own. `argv[2]`: `restore`, `hook` or `keep`. */
import { serveChannel } from "../../../../src/index.ts";
import { js } from "../../../../src/js/index.ts";
import { serveSystemOn } from "../../../../src/system/dispatcher.ts";
import { registerPreloadHook } from "../../../../src/system/preload.ts";
import { addTearListener, removeTearListener } from "../../../../src/system/tear-listener.ts";

const mode = process.argv[2];
(globalThis as unknown as { hostGlobal: string }).hostGlobal = "host";
process.env.APP_MODE = "host";
process.on("host-event", () => {});
process.once("host-once", () => {});
addTearListener("tear-event", () => {});
const reused = () => {};
addTearListener("tear-reused", reused, { once: true });
if (mode === "hook") {
  registerPreloadHook({
    name: "slow",
    install: async () => {
      await new Promise((done) => setTimeout(done, 1000));
      process.env.HOOK_SAW = process.env.FROM_ENV_OPTION;
    },
  });
}

const main = new URL("./app.ts", import.meta.url);
const host = js<typeof import("./app.ts"), never>({
  ...(mode === "keep" ? { keepModules: true, start: () => import(main.href) } : { main }),
  env: () => ({ FROM_ENV_OPTION: "yes" }),
  observe: (app) => {
    // After a slow hook the app is still loading.
    if (app === undefined) return null;
    const seen = { ...app.snapshot(), reusedListeners: process.listenerCount("tear-reused") };
    // As a recorder does that finishes and is used again.
    removeTearListener("tear-reused", reused);
    addTearListener("tear-reused", reused, { once: true });
    return seen;
  },
});
const dispatcher = host.dispatcher();
await serveChannel((lines, write) => serveSystemOn(dispatcher, lines, write));
