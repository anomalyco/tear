// An effectHost on Node.js on pure effect(): the escape watch is on.
import { effectEngineSystem } from "./effect-engine-test.ts";

export default effectEngineSystem({ mixed: false });
