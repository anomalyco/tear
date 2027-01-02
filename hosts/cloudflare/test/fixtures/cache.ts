/** A Worker that puts, matches or deletes one entry of `caches.default`, as the path says. */
interface Cache {
  put(key: string, response: Response): Promise<void>;
  match(key: string): Promise<Response | undefined>;
  delete(key: string): Promise<boolean>;
}
const cache = () => (globalThis as unknown as { caches: { default: Cache } }).caches.default;
const KEY = "https://cache.test/entry";

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/put") {
      await cache().put(KEY, new Response("body", { headers: { "cache-control": searchParams.get("cache-control")! } }));
      return new Response("put");
    }
    if (pathname === "/delete") return new Response(String(await cache().delete(KEY)));
    return new Response((await cache().match(KEY)) === undefined ? "miss" : "hit");
  },
};
