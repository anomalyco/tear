import { js } from "@tear/host/js";

type Main = typeof import("../app/count/main.ts");
const main = new URL("../app/count/main.ts", import.meta.url);

export const countHost = (keepModules: boolean) =>
  js<Main, unknown>({
    engine: "node",
    ...(keepModules ? { keepModules, start: async () => (await import(main.href)) as Main } : { main }),
    act: (app) => app.bump(),
    observe: (app) => app.seen(),
  });
