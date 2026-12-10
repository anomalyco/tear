import { js } from "@tear/host/js";

export const serverHost = (engine: "bun" | "node") =>
  js<typeof import("../app/server.ts")>({
    engine,
    main: new URL("../app/server.ts", import.meta.url),
    observe: (app) => app.snapshot(),
  });
