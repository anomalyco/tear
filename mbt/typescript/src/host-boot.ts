/**
 * Loaded before a `*.tear.ts` host process imports the app (`@tear/mbt/cli host`): takes the hook table, every wrapper passing through while no trial
 * runs, so a timer function the app keeps at its top level (`const st = setTimeout`) is the
 * wrapper a `clock: "virtual"` trial reaches. Once the host is found, {@link releaseBoot} gives the
 * globals back unless it runs on the virtual clock.
 */
import { installHooks, uninstallHooks } from "@tear/host";
import { setDeterministicRuntimeActive } from "@tear/host/preload";

const boot = {};
installHooks(boot);
// No trial runs yet: the app's top level keeps its finalizers, as it would without tear.
setDeterministicRuntimeActive(false);

/** Gives the hook table back (a host that doesn't run on the virtual clock). */
export function releaseBoot(): void {
  uninstallHooks(boot);
}
