/** The PID client: asks the server for its PID with `fetch`, on `builtins()`. */
import { js } from "@tear/host/js";
import { builtins } from "@tear/host/builtins";

export type Act = { kind: "ask" };
export interface Snap {
  pid: number;
  answers: number[];
}

export const pidClientHost = js<{ server: string; answers: number[] }, Act, Snap>({
  runtime: builtins(),
  start: (ctx) => ({ server: ctx.urls["server"]!, answers: [] }),
  act: (app) => {
    void fetch(`${app.server}/pid`, { headers: { "x-client-pid": String(process.pid) } })
      .then((r) => r.json() as Promise<{ pid: number }>)
      .then((b) => app.answers.push(b.pid))
      .catch(() => {});
    return { asked: true, pid: process.pid };
  },
  observe: (app) => ({ pid: process.pid, answers: [...app.answers] }),
});
