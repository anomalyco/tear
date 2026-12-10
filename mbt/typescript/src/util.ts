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

/**
 * What went wrong, in full: Bun's build and transpiler fail with an `AggregateError` ("Bundle
 * failed") whose message hides the diagnostics, so each one is listed with its position, and a
 * build result's logs are read when it reports `success: false`.
 */
export function formatError(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const errors = (err as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) return errors.map(positioned).join("\n");
    const result = err as { success?: unknown; logs?: unknown };
    if (result.success === false && Array.isArray(result.logs)) return result.logs.map(positioned).join("\n");
    if (err instanceof Error) {
      const pos = positioned(err);
      return pos === err.message ? err.message : pos;
    }
  }
  return String(err);
}
