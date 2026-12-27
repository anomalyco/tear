// A pure effectHost on Bun: Intl formatters, Temporal zoned conversions and mid-turn TZ changes
// must not trip the native CLOCK_REALTIME watch.
import { effectIntlSystem } from "./effect-intl-test.ts";

export default effectIntlSystem("bun");
