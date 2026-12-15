import { thrownCauses, withCauses } from "@tear/host/system";

/** A position in a source file, as Bun's build and transpiler errors carry it. */
interface ErrorPosition {
  file?: string;
  line?: number;
  column?: number;
}

/** One error's message, with its position (`file:line:column: message`) when it has one. */
function positioned(e: unknown): string {
  if (typeof e !== "object" || e === null) return String(e);
  const { message, position } = e as { message?: unknown; position?: ErrorPosition | null };
  const text = typeof message === "string" ? message : String(e);
  return position?.file ? `${position.file}:${position.line ?? 0}:${position.column ?? 0}: ${text}` : text;
}

/** One diagnostic or error, positioned, followed by its own `cause` chain. */
function withOwnCauses(e: unknown): string {
  return positioned(e) + thrownCauses(e);
}

/**
 * What went wrong, in full: Bun's build and transpiler fail with an `AggregateError` ("Bundle
 * failed") whose message hides the diagnostics, so each one is listed with its position, a
 * build result's logs are read when it reports `success: false`, and each error, diagnostic and
 * log entry is followed by its `cause` chain.
 */
export function formatError(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const errors = (err as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) return errors.map(withOwnCauses).join("\n") + thrownCauses(err);
    const result = err as { success?: unknown; logs?: unknown };
    if (result.success === false && Array.isArray(result.logs)) return result.logs.map(withOwnCauses).join("\n");
    if (err instanceof Error) {
      const pos = positioned(err);
      return withCauses(pos === err.message ? err.message : pos, err);
    }
  }
  return String(err);
}
