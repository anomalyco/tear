/** The leaking app and the self-failing app on `js()`, their top-level state reloaded each trial. */
import { js } from "@tear/host/js";
import { builtins } from "@tear/host/builtins";
import type * as LeakApp from "../app/leak-app.ts";
import type * as SelfApp from "../app/self-app.ts";

export const leakHost = js<typeof LeakApp, { kind: "go" }>({
  runtime: builtins(),
  main: new URL("../app/leak-app.ts", import.meta.url),
  act: () => null,
  observe: (app) => app.snapshot(),
});

export const selfHost = js<typeof SelfApp, { kind: "go" }>({
  runtime: builtins(),
  main: new URL("../app/self-app.ts", import.meta.url),
  act: () => null,
  observe: (app) => app.snapshot(),
});
