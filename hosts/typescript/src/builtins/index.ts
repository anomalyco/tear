/**
 * `@tear/host/builtins`: the runtime adapter for plain apps (plan §14.4). It patches the clock,
 * timers and randomness (plan §8, steps 2 and 3) onto tear's virtual clock and a seeded stream
 * per node, and drains each invocation to quiet.
 *
 * ```ts
 * export default js({ runtime: builtins(), main: new URL("../app/server.ts", import.meta.url) });
 * ```
 */
import { wrapCryptoBuiltins } from "./globals.ts";

// node:crypto's ESM exports freeze at their first import, so wrap them before the app can load.
wrapCryptoBuiltins();

export { BuiltinsRuntime, type BuiltinsOptions, builtins, harmlessRejections, isHarmlessRejection } from "./runtime.ts";
export { AsyncBoundaryScheduler, packageStorage, withoutGate } from "./async-boundary.ts";
export { TearTimer, type TimerKind, globalsInstalled, wrapCryptoBuiltins } from "./globals.ts";
export { SplitMix64, nodeRandom } from "./random.ts";
