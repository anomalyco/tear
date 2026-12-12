/**
 * Parent variables a host child opts into through `TEAR_PASSTHROUGH_ENV`.
 *
 * openSystem() gives every host child tear's canonical environment and otherwise lets it inherit
 * the test process's. A run that needs a variable tear replaces, such as a tracer injected through
 * `BUN_OPTIONS`, names it in this allowlist.
 */

/** The parent's values for the variables the allowlist names, in the order named. */
export function passthroughEnv(
  parent: NodeJS.ProcessEnv,
  ownBunOptions?: string,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const raw of (parent["TEAR_PASSTHROUGH_ENV"] ?? "").split(",")) {
    const name = raw.trim();
    if (name === "") continue;
    const value = parent[name];
    if (value === undefined) continue;
    if (name === "BUN_OPTIONS") {
      out[name] = [ownBunOptions, value].filter((v) => v !== undefined && v !== "").join(" ");
    } else {
      out[name] = value;
    }
  }
  return out;
}
