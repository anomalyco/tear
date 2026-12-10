/** The PID server: the plain app in `app/pid-server.ts`, its `Bun.serve` captured, on `builtins()`. */
import { js } from "@tear/host/js";
import { builtins } from "@tear/host/builtins";
import type * as App from "../app/pid-server.ts";

export const pidServerHost = js<typeof App>({
  runtime: builtins(),
  main: new URL("../app/pid-server.ts", import.meta.url),
  observe: () => ({ pid: process.pid }),
});
