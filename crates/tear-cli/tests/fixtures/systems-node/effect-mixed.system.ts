// An effectHost on Node.js on effect({ patchBuiltins: true }): the globals are tear's too.
import { effectEngineSystem } from "./effect-engine-test.ts";

export default effectEngineSystem({ mixed: true });
