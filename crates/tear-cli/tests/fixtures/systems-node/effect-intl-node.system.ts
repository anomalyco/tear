// A pure effectHost on Node.js: Intl formatters, Temporal zoned conversions (where present) and
// mid-turn TZ changes must not trip the native CLOCK_REALTIME watch.
import { effectIntlSystem } from "./effect-intl-test.ts";

export default effectIntlSystem("node");
