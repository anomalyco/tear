/** What `wrangler types` generates from `wrangler.toml`, and the two entries the test adds. */
declare namespace Cloudflare {
  interface Env {
    readonly MAX_MEMBERS: number;
    readonly ROOM: DurableObjectNamespace<import("./worker.ts").Room>;
    readonly PROFILES_URL: string;
    readonly PLANTED_BUG: string;
  }
}
