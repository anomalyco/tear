// The pure host's act reads Date.now() itself: the escape watch fails the step.
import { effectEngineSystem } from "./effect-engine-test.ts";

export default effectEngineSystem({ mixed: false, escape: "clock" });
