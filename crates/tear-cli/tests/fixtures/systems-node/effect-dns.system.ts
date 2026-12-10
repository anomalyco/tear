// The pure host's act calls dns.lookup itself: the escape watch fails the step.
import { effectEngineSystem } from "./effect-engine-test.ts";

export default effectEngineSystem({ mixed: false, escape: "dns" });
