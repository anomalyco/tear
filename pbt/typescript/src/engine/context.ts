import { AsyncLocalStorage } from "node:async_hooks";
import { formatValue } from "./report.ts";
import { FilterRejectedError } from "./source.ts";

export type FailureVerdict = "assertionFailed" | "defect";

/** A failure's identity: the property, the operator and the verdict (§6.4). */
export interface FailureOrigin {
  readonly property: string;
  readonly operator: string;
  readonly verdict: FailureVerdict;
}

export class UsageError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export class TaggedPropertyFailure extends Error {
  public readonly failureOrigin: Partial<FailureOrigin>;

  constructor(message: string, failureOrigin: Partial<FailureOrigin> = {}) {
    super(message);
    this.name = "TaggedPropertyFailure";
    this.failureOrigin = failureOrigin;
  }
}

export interface PropContext {
  assume(condition: boolean): void;
  target(score: number, label?: string): void;
  collect(tag: string, category?: string): void;
  fail(message: string, origin?: Partial<FailureOrigin>): never;
}

/** One trial's context: records `collect` and `target` calls for the core, which keeps or drops them. */
export class TrialContextImpl implements PropContext {
  /** `collect` calls, as `(category, tag)`. */
  readonly events: [string, string][] = [];
  /** `target` calls, as `(label, score)`. */
  readonly targets: [string, number][] = [];

  assume(condition: boolean): void {
    if (!condition) {
      throw new FilterRejectedError("Rejected by assume(false)");
    }
  }

  target(score: number, label = "default"): void {
    if (!Number.isFinite(score)) {
      throw new UsageError("target() score must be a finite number, got " + String(score));
    }
    this.targets.push([label, score]);
  }

  collect(tag: string, category = "events"): void {
    this.events.push([category, tag]);
  }

  fail(message: string, origin: Partial<FailureOrigin> = {}): never {
    throw new TaggedPropertyFailure(message, origin);
  }
}

/** The subset of `AsyncLocalStorage` the engine uses, so declarations don't reference Node's types. */
export interface AmbientStore<T> {
  getStore(): T | undefined;
  run<R>(store: T, fn: () => R): R;
}

export const AMBIENT_CONTEXT: AmbientStore<PropContext> = new AsyncLocalStorage<PropContext>();

function requireAmbientContext(fnName: string): PropContext {
  const cx = AMBIENT_CONTEXT.getStore();
  if (!cx) {
    throw new Error(
      fnName + "() was called outside of an active @anomaly/tear/pbt property execution context",
    );
  }
  return cx;
}

export function assume(condition: boolean): void {
  requireAmbientContext("assume").assume(condition);
}

export function target(score: number, label?: string): void {
  requireAmbientContext("target").target(score, label);
}

export function collect(tag: string, category?: string): void {
  requireAmbientContext("collect").collect(tag, category);
}

/**
 * A thrown built-in error is the code under test crashing, not the property failing: a
 * `TypeError`, `ReferenceError`, `RangeError` or `SyntaxError` (or a subclass) is a defect.
 * Everything else thrown, a plain `Error` and a failed `expect`/`assert` included, and a
 * string or other non-Error value, is an assertion failure. The verdict is part of the origin,
 * so shrinking never crosses from one to the other (§6.4).
 */
const DEFECT_NAMES = new Set(["TypeError", "ReferenceError", "RangeError", "SyntaxError"]);

/** `err instanceof ctor`, but false where a proxy's trap throws or the proxy is revoked. */
export function isInstance<T>(err: unknown, ctor: abstract new (...args: never[]) => T): err is T {
  try {
    return err instanceof ctor;
  } catch {
    return false;
  }
}

/**
 * The `Error` options that keep `thrown` as the cause, or none when reading it (or one of its own
 * causes or `AggregateError` errors) throws: Jest and Vitest read those to print them, and Jest
 * drops the whole file then.
 */
export function causeOptions(thrown: unknown): ErrorOptions | undefined {
  if (thrown === undefined) return undefined;
  try {
    const seen = new Set<unknown>();
    const pending: unknown[] = [thrown];
    while (pending.length > 0) {
      const value = pending.pop();
      if ((typeof value !== "object" && typeof value !== "function") || value === null) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      const { message, stack } = value as { message?: unknown; stack?: unknown };
      void [value instanceof Error, message, stack];
      if ("cause" in value) pending.push(value.cause);
      if ("errors" in value) {
        const errors = value.errors;
        if (Array.isArray(errors)) for (const error of errors) pending.push(error);
      }
    }
    return { cause: thrown };
  } catch {
    return undefined;
  }
}

/**
 * Whether `err` is an Error, including one from another JavaScript realm (a `node:vm` context,
 * an iframe, jsdom): there `instanceof Error` is false, so fall back to the realm-independent
 * `Error.isError` or the `[object Error]` tag.
 */
function isErrorObject(err: unknown): err is Error {
  if (err instanceof Error) return true;
  if (typeof err !== "object" || err === null) return false;
  const isError = (Error as { isError?: (value: unknown) => boolean }).isError;
  if (typeof isError === "function") return isError(err);
  return Object.prototype.toString.call(err) === "[object Error]";
}

function isDefect(err: unknown): boolean {
  if (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof SyntaxError
  ) {
    return true;
  }
  if (!isErrorObject(err)) return false;
  // Across realms, name the built-in by its constructor on the prototype chain instead.
  for (let proto: object | null = Object.getPrototypeOf(err); proto !== null; proto = Object.getPrototypeOf(proto)) {
    const ctor = Object.getOwnPropertyDescriptor(proto, "constructor")?.value as
      | { readonly name?: unknown }
      | undefined;
    if (ctor && typeof ctor.name === "string" && DEFECT_NAMES.has(ctor.name)) return true;
  }
  return false;
}

/** The thrown value's origin. Never throws: a value that can't be inspected is an assertion failure. */
export function extractFailureOrigin(err: unknown, defaultPropertyId: string): FailureOrigin {
  try {
    return inspectFailureOrigin(err, defaultPropertyId);
  } catch {
    return { property: defaultPropertyId, operator: "assertion", verdict: "assertionFailed" };
  }
}

function inspectFailureOrigin(err: unknown, defaultPropertyId: string): FailureOrigin {
  if (err && typeof err === "object" && "failureOrigin" in err) {
    const partial = (err as { failureOrigin?: Partial<FailureOrigin> }).failureOrigin;
    if (partial && typeof partial === "object") {
      return {
        property: partial.property ?? defaultPropertyId,
        operator: partial.operator ?? "assertion",
        verdict: (partial.verdict ?? "assertionFailed") as FailureVerdict,
      };
    }
  }
  if (isDefect(err)) {
    return {
      property: defaultPropertyId,
      operator: "defect",
      verdict: "defect",
    };
  }
  return {
    property: defaultPropertyId,
    operator: "assertion",
    verdict: "assertionFailed",
  };
}

/** The thrown value's message, or its text. Never throws. */
export function errorMessageOf(err: unknown): string {
  try {
    const message: unknown = isErrorObject(err) ? err.message : undefined;
    return typeof message === "string" ? message : String(err);
  } catch {
    // No usable `toString` (a null prototype, say), or a getter that throws.
  }
  try {
    return formatValue(err);
  } catch {
    return "[unprintable]";
  }
}
