/**
 * Parent variables a host child opts into through `TEAR_PASSTHROUGH_ENV`.
 *
 * openSystem() builds a host child's environment from the test process's, so the allowlist only
 * changes the canonical values it replaces (TZ, HOME and the rest). A variable whose value is a
 * list keeps the value the child already has too, so a preload cannot drop tear's native shim.
 */

/** The allowlist's list-valued variables, with the separator their entries are joined by. */
const LIST_SEPARATORS: Record<string, string> = {
  BUN_OPTIONS: " ",
  LD_PRELOAD: ":",
  DYLD_INSERT_LIBRARIES: ":",
};

/**
 * The parent's values for the variables the allowlist names, in the order named. `own` is the
 * environment the child already has: a list-valued variable joins the entries of both rather
 * than replacing either.
 */
export function passthroughEnv(
  parent: NodeJS.ProcessEnv,
  own: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const raw of (parent["TEAR_PASSTHROUGH_ENV"] ?? "").split(",")) {
    const name = raw.trim();
    if (name === "") continue;
    const value = parent[name];
    if (value === undefined) continue;
    const separator = LIST_SEPARATORS[name];
    const ownValue = own[name];
    out[name] =
      separator !== undefined && ownValue !== undefined && ownValue !== ""
        ? joinList(separator, ownValue, value)
        : value;
  }
  return out;
}

function joinList(separator: string, own: string, parent: string): string {
  const entries = own.split(separator).filter((entry) => entry !== "");
  for (const entry of parent.split(separator)) {
    if (entry !== "" && !entries.includes(entry)) entries.push(entry);
  }
  return entries.join(separator);
}
