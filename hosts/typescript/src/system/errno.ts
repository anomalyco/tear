import { constants } from "node:os";
import { getSystemErrorMap } from "node:util";

const SYSTEM_ERRNOS: Record<string, number> = Object.create(null);
for (const [errno, [name]] of getSystemErrorMap()) {
  if (SYSTEM_ERRNOS[name] === undefined) SYSTEM_ERRNOS[name] = errno;
}
const FALLBACK_ERRNOS: Record<string, number> = Object.create(null);
for (const [name, value] of Object.entries(constants.errno)) {
  if (typeof value === "number") FALLBACK_ERRNOS[name] = -value;
}

/**
 * The `errno` this platform's errors carry for `code`: libuv's, which is negative. On Linux and
 * macOS that's `node:os`'s constant negated, but Windows libuv has its own (`ECONNREFUSED` is
 * -4078, and the constant 107). Captured at module load so app mutations to `Map.prototype` or
 * `node:util` cannot corrupt it; the constant is only for a code `errors` doesn't have.
 */
export function libuvErrno(
  code: keyof typeof constants.errno,
  errors?: ReadonlyMap<number, readonly [name: string, message: string]>,
): number {
  if (errors === undefined) return SYSTEM_ERRNOS[code] ?? FALLBACK_ERRNOS[code]!;
  for (const [errno, [name]] of errors) if (name === code) return errno;
  return FALLBACK_ERRNOS[code]!;
}
