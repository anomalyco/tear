/** The echo server: the plain app in `app/echo-server.ts`, its `Bun.serve` captured. */
import { js } from "@tear/host/js";
import type * as App from "../app/echo-server.ts";

export const echoServerHost = js<typeof App>({
  main: new URL("../app/echo-server.ts", import.meta.url),
  observe: () => ({}),
});
