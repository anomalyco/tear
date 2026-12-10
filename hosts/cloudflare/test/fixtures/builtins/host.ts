/** The builtins Worker as a host process, on the runtime named by its first argument. */
import { effect } from "@tear/host/effect";
import { builtins } from "@tear/host/builtins";
import { cloudflare } from "../../../src/index.ts";
import { builtinsHost } from "./options.ts";
// Loaded before the trial opens, as a system file importing the app's modules (an Effect class's
// wiring, its types) does: the built-ins it imports are bound from here on.
import "./worker.ts";

await builtinsHost(process.argv[2] as "pure" | "mixed" | "builtins", { effect, builtins }, cloudflare).serve();
