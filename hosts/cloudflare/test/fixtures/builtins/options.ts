/** The builtins Worker's host on a runtime: shared by the host process and the test that starts it. */
import type { effect as Effect } from "@tear/host/effect";
import type { builtins as Builtins } from "@tear/host/builtins";
import type { cloudflare as Cloudflare } from "../../../src/index.ts";

export type RuntimeKind = "pure" | "mixed" | "builtins";

export function builtinsHost(kind: RuntimeKind, rt: { effect: typeof Effect; builtins: typeof Builtins }, cloudflare: typeof Cloudflare) {
  const runtime = kind === "pure" ? rt.effect() : kind === "mixed" ? rt.effect({ patchBuiltins: true }) : rt.builtins();
  return cloudflare({ wrangler: new URL("./wrangler.toml", import.meta.url), runtime });
}
