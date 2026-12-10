/**
 * Processes a host process runs besides itself, as `describe` reports them in a test's
 * `processes`.
 *
 * A helper that owns a server (for example `mysqlServer()`, which owns one `mysqld`) declares it
 * at module load, so tear counts each test this process serves as that many processes when it
 * decides how many tests to run at once. Without a declaration a test holds one process.
 */
let extra = 0;

/**
 * Declares that this host process runs `n` more processes beside itself (an owned server, say).
 * Every declaration adds to the count; call it once per process the helper will run.
 */
export function declareExtraProcesses(n: number): void {
  if (!Number.isInteger(n) || n < 0) {
    throw new Error("declareExtraProcesses: process count must be a whole number >= 0");
  }
  extra += n;
}

/** The processes this host process runs besides itself. */
export function extraProcesses(): number {
  return extra;
}
