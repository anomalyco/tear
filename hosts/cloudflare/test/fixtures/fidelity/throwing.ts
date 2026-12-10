/**
 * A Worker whose module throws as it loads. Its error's first frame names the module by its URL,
 * as Node (and a source-mapped stack) reports an ES module's frames: with the cache-buster query
 * `cloudflare()` imports it by. Bun's own frames below it name the bare path.
 */
function boom(): never {
  const err = new Error("top-level boom");
  const own = (err.stack ?? "").split("\n").slice(1).join("\n");
  err.stack = `Error: top-level boom\n    at load (${import.meta.url}:11:3)\n${own}`;
  throw err;
}

boom();

export default {
  fetch(): Response {
    return new Response("unreachable");
  },
};
