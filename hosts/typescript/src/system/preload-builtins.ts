/**
 * The `--preload` entry that wraps Node's built-in modules (`node:fs`, `node:crypto`,
 * `node:http`, `node:net`, …) for hosts without the `js()` platform: `effectHost()` (pure or
 * mixed) and `cloudflare()` preload it on every runtime, so the built-ins are seeded on a patching
 * runtime and watched on pure `effect()`. Bun freezes a built-in's ESM namespace the first time
 * any module imports it, and the host's own modules import `node:fs` and `node:net`, so the
 * wrapping has to happen here, after `@tear/host/preload` and before anything else. The wrappers
 * pass through to the originals while no trial is open.
 */
import { wrapBuiltins } from "./hooks.ts";

wrapBuiltins();
