/**
 * `/t/<name>/<path>` goes to that `Timers` object: `/arm` sets a 1 s timer, `/escape` starts a
 * process and swallows the error.
 */
import type { DurableObjectNamespace, DurableObjectState } from "../../../src/state.ts";
import { seen } from "./seen.ts";

interface Env {
  readonly TIMERS: DurableObjectNamespace;
}

export class Timers {
  readonly state: DurableObjectState;
  readonly env: Env;

  constructor(
    state: DurableObjectState,
    env: Env,
  ) {
    this.state = state;
    this.env = env;
  }

  async fetch(req: Request): Promise<Response> {
    switch (new URL(req.url).pathname) {
      case "/arm":
        setTimeout(() => seen.push("fired"), 1000);
        return new Response("armed");
      case "/escape":
        try {
          Bun.spawn(["true"]);
          return new Response("escaped");
        } catch (err) {
          return new Response(`caught ${(err as Error).name}`);
        }
      default:
        return new Response("not found", { status: 404 });
    }
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const [, , name, ...rest] = new URL(req.url).pathname.split("/");
    return env.TIMERS.get(env.TIMERS.idFromName(name!)).fetch(`http://do.internal/${rest.join("/")}`);
  },
};
