/**
 * Asks the echo server with its data directory in the query string, as a URL writes it, and
 * replies with it and a hash of it (as an app deriving an id from its directory would).
 */
import { js, type JsContext } from "@tear/host/js";

const lower = (s: string) => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());

export const dirClientHost = js<{ ctx: JsContext; answers: string[] }, { kind: "ask" }, { answers: string[] }>({
  start: (ctx) => ({ ctx, answers: [] }),
  act: (app) => {
    const dir = encodeURIComponent(app.ctx.dataDir);
    const query = `location%5Bdirectory%5D=${dir}&low=${lower(dir)}&uri=${encodeURI(`${app.ctx.dataDir}/a b`)}`;
    void fetch(`${app.ctx.urls["server"]!}/echo?${query}`)
      .then((r) => r.json() as Promise<{ search: string }>)
      .then((b) => app.answers.push(b.search))
      .catch(() => {});
    return { dir, low: lower(dir), id: Bun.hash(app.ctx.dataDir).toString(16) };
  },
  observe: (app) => ({ answers: [...app.answers] }),
});
