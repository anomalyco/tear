import { type PropContext } from "./engine/context.ts";
import { type FailureRunContext } from "./engine/failure-scope.ts";
import { validateCoverage } from "./engine/coverage.ts";
import { type PropertyOptions, definedPropertyOptions } from "./engine/profile.ts";
import { type PropertyReport } from "./engine/run-report.ts";
import {
  type PinnedExample,
  executePlainProperty,
  executePlainPropertyAsync,
} from "./engine/runner.ts";
import { type InferGenTuple } from "./gen/combinators.ts";
import { Gen } from "./gen/gen-core.ts";

/** Internal hook: merge adapter defaults beneath a Property's .withOptions() values. */
const optionDefaultsSymbol: unique symbol = Symbol("tear.pbt.optionDefaults");

/** Internal adapter helper; not part of the package's public API. */
export function withOptionDefaults<Args extends unknown[], Ret>(
  prop: Property<Args, Ret>,
  defaults: PropertyOptions,
): Property<Args, Ret> {
  return prop[optionDefaultsSymbol](defaults);
}

/** Internal hook: run a property registered by a test-runner adapter. */
const adapterRunSymbol: unique symbol = Symbol("tear.pbt.adapterRun");

/** @internal */
export function runAdapterProperty<Args extends unknown[], Ret>(
  prop: Property<Args, Ret>,
  context: FailureRunContext,
  opts?: PropertyOptions,
): Promise<PropertyReport> {
  return prop[adapterRunSymbol](context, opts);
}

/** Internal adapter helper: reads registration-time identity without evaluating a lazy property. */
const registrationIdentitySymbol: unique symbol = Symbol("tear.pbt.registrationIdentity");

export function registrationIdentity(prop: Property<any, any>): Pick<PropertyOptions, "testId" | "testFile"> {
  return prop[registrationIdentitySymbol]();
}

export class Property<Args extends unknown[], Ret = void> {
  private readonly gens: readonly Gen<unknown>[];
  private readonly fn: (...all: [...Args, PropContext]) => Ret;
  private readonly examples: readonly PinnedExample<Args>[];
  private readonly baseOptions: PropertyOptions;

  constructor(
    gens: readonly Gen<unknown>[],
    fn: (...all: [...Args, PropContext]) => Ret,
    examples: readonly PinnedExample<Args>[] = [],
    baseOptions: PropertyOptions = {},
  ) {
    this.gens = gens;
    this.fn = fn;
    this.examples = examples;
    this.baseOptions = baseOptions;
  }

  /** @internal */
  [registrationIdentitySymbol](): Pick<PropertyOptions, "testId" | "testFile"> {
    return { testId: this.baseOptions.testId, testFile: this.baseOptions.testFile };
  }

  /**
   * Register a deterministic explicit example evaluated in Phase 1 before random exploration (§5.1).
   */
  example(values: Args): Property<Args, Ret> {
    if (!Array.isArray(values) || values.length !== this.gens.length) {
      throw new TypeError(
        "Property.example expects a tuple of length " +
          String(this.gens.length) +
          " matching its generators",
      );
    }
    return new Property(
      this.gens,
      this.fn,
      [...this.examples, { args: values, xfail: false }],
      this.baseOptions,
    );
  }

  /**
   * Register an expected-failure regression guard evaluated in Phase 1 (§5.1, §8.2 UnexpectedPass).
   */
  xfailExample(values: Args): Property<Args, Ret> {
    if (!Array.isArray(values) || values.length !== this.gens.length) {
      throw new TypeError(
        "Property.xfailExample expects a tuple of length " +
          String(this.gens.length) +
          " matching its generators",
      );
    }
    return new Property(
      this.gens,
      this.fn,
      [...this.examples, { args: values, xfail: true }],
      this.baseOptions,
    );
  }

  /**
   * Require `label` (from `gen.label` or `collect`) in at least `minPercent`% of valid runs (§8.4);
   * `0` means "at least once". Phase 3 runs longer when the result is still uncertain, and the
   * property fails with `InsufficientCoverage` unless every requirement is met.
   */
  cover(label: string, minPercent: number): Property<Args, Ret> {
    const cover = { ...this.baseOptions.cover, [label]: minPercent };
    validateCoverage(cover);
    return new Property(this.gens, this.fn, this.examples, { ...this.baseOptions, cover });
  }

  /**
   * Return a new Property with merged configuration defaults (overridden by PBT_* env vars).
   */
  withOptions(opts: PropertyOptions): Property<Args, Ret> {
    const defined = definedPropertyOptions(opts);
    const cover = defined.cover
      ? { ...this.baseOptions.cover, ...defined.cover }
      : this.baseOptions.cover;
    return new Property(this.gens, this.fn, this.examples, {
      ...this.baseOptions,
      ...defined,
      cover,
    });
  }

  /** @internal Merges `defaults` below the options already set with `.withOptions()`. */
  [optionDefaultsSymbol](defaults: PropertyOptions): Property<Args, Ret> {
    const definedDefaults = definedPropertyOptions(defaults);
    const base = definedPropertyOptions(this.baseOptions);
    const hasCover = definedDefaults.cover !== undefined || base.cover !== undefined;
    const cover = { ...definedDefaults.cover, ...base.cover };
    return new Property(
      this.gens,
      this.fn,
      this.examples,
      hasCover ? { ...definedDefaults, ...base, cover } : { ...definedDefaults, ...base },
    );
  }

  /**
   * Execute the full 5-phase property loop and return its report (§12.4). Runs synchronously when
   * the callback is synchronous, and returns a Promise of the report when the callback returns a
   * Promise. Failures throw (printing as before) with the report attached as `err.propertyReport`.
   */
  check(
    opts?: PropertyOptions,
  ): Ret extends PromiseLike<unknown> ? Promise<PropertyReport> : PropertyReport {
    return executePlainProperty(
      {
        gens: this.gens,
        fn: this.fn,
        examples: this.examples,
        baseOptions: this.baseOptions,
        failureOwner: this,
      },
      opts,
    ) as Ret extends PromiseLike<unknown> ? Promise<PropertyReport> : PropertyReport;
  }

  /**
   * Execute the full 5-phase property loop asynchronously and return its report (§12.4).
   */
  async run(opts?: PropertyOptions): Promise<PropertyReport> {
    return await executePlainPropertyAsync(
      {
        gens: this.gens,
        fn: this.fn,
        examples: this.examples,
        baseOptions: this.baseOptions,
        failureOwner: this,
      },
      opts,
    );
  }

  /** @internal */
  async [adapterRunSymbol](
    context: FailureRunContext,
    opts?: PropertyOptions,
  ): Promise<PropertyReport> {
    return await executePlainPropertyAsync(
      {
        gens: this.gens,
        fn: this.fn,
        examples: this.examples,
        baseOptions: this.baseOptions,
        failureOwner: context.owner,
        failureContext: context,
      },
      opts,
    );
  }
}

export function property<
  const Gens extends readonly [Gen<any>, ...Gen<any>[]],
  Ret = void,
>(
  ...args: [...Gens, (...values: [...InferGenTuple<Gens>, PropContext]) => Ret]
): Property<InferGenTuple<Gens>, Ret> {
  if (args.length < 2) {
    throw new TypeError("property() requires at least one Gen<T> and a test callback");
  }
  const fn = args[args.length - 1] as (
    ...values: [...InferGenTuple<Gens>, PropContext]
  ) => Ret;
  const gens = args.slice(0, -1) as unknown as readonly Gen<unknown>[];
  if (typeof fn !== "function") {
    throw new TypeError("Last argument to property() must be a callback function");
  }
  for (let i = 0; i < gens.length; i++) {
    if (!(gens[i] instanceof Gen)) {
      throw new TypeError("Argument " + String(i) + " to property() must be a Gen<T> instance");
    }
  }
  return new Property<InferGenTuple<Gens>, Ret>(gens, fn);
}

/**
 * Convenience helper to construct and immediately check a property in one call. Pass options
 * first (`checkProperty(opts, ...gens, fn)`) or skip them (`checkProperty(...gens, fn)`).
 */
export function checkProperty<
  const Gens extends readonly [Gen<any>, ...Gen<any>[]],
  Ret = void,
>(
  ...args: [...Gens, (...values: [...InferGenTuple<Gens>, PropContext]) => Ret]
): Ret extends PromiseLike<unknown> ? Promise<PropertyReport> : PropertyReport;
export function checkProperty<
  const Gens extends readonly [Gen<any>, ...Gen<any>[]],
  Ret = void,
>(
  opts: PropertyOptions,
  ...args: [...Gens, (...values: [...InferGenTuple<Gens>, PropContext]) => Ret]
): Ret extends PromiseLike<unknown> ? Promise<PropertyReport> : PropertyReport;
export function checkProperty(...args: any[]): any {
  const first = args[0] as unknown;
  const opts: PropertyOptions | undefined =
    first !== null && typeof first === "object" && !Array.isArray(first) && !(first instanceof Gen)
      ? (args.shift() as PropertyOptions)
      : undefined;
  const prop = (property as (...callArgs: any[]) => Property<any[], any>)(...args);
  return prop.check(opts);
}
