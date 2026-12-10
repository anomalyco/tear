// Type-level tests, checked by `tsc --noEmit` (bun run typecheck:pbt-ts); nothing here runs.
// Each `@ts-expect-error` line must fail to compile, so a regression that makes it compile fails tsc.
import {
  type Gen,
  type InferWeightedBranch,
  checkProperty,
  gen,
  property,
  regenerate,
  sample,
} from "../src/index.ts";

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
function expectType<T>(): <V>(value: V & (Equal<V, T> extends true ? unknown : never)) => void {
  return () => {};
}
type ValueOf<G> = G extends Gen<infer T> ? T : never;

// Domain wrappers keep their native types.
expectType<Gen<Date>>()(gen.date({ min: new Date(0), max: Date.now(), allowInvalid: true }));
expectType<Gen<URL>>()(gen.url());
// @ts-expect-error: min is a Date or milliseconds, not a string
gen.date({ min: "2020-01-01" });

// gen.constant keeps literal types (a const type parameter, like constantFrom).
expectType<Gen<"small">>()(gen.constant("small"));
expectType<Gen<3>>()(gen.constant(3));
expectType<Gen<"a" | "b">>()(gen.constantFrom("a", "b"));
expectType<Gen<string[]>>()(gen.constant<string[]>([]));
// Spreading a plain array into constantFrom gives its element type.
const sentences: string[] = ["a", "b"];
expectType<Gen<string>>()(gen.constantFrom(...sentences));
// @ts-expect-error: "huge" is not "small"
export const notSmall: Gen<"small"> = gen.constant("huge");

// gen.uniqueArray keeps the element type; gen.dictionary returns an open-keyed record.
expectType<Gen<number[]>>()(gen.uniqueArray(gen.int(0, 9)));
expectType<Gen<Record<string, number>>>()(gen.dictionary(gen.string(), gen.int(0, 9)));
// @ts-expect-error: dictionary keys are strings
gen.dictionary(gen.int(0, 9), gen.int(0, 9));

// gen.frequency infers the union of its branches, in tuple and object form.
expectType<Gen<"small" | "huge">>()(gen.frequency([[6, gen.constant("small")], [1, gen.constant("huge")]]));
expectType<Gen<number | "none">>()(
  gen.frequency([
    { weight: 3, gen: gen.int(0, 9) },
    { weight: 1, gen: gen.constant("none") },
  ]),
);
// An explicit type argument still works.
expectType<Gen<string>>()(gen.frequency<string>([[1, gen.constant("x")]]));
// @ts-expect-error: the union includes "huge"
export const onlySmall: Gen<"small"> = gen.frequency([[6, gen.constant("small")], [1, gen.constant("huge")]]);
// @ts-expect-error: weights are numbers
gen.frequency([["heavy", gen.int(0, 1)]]);

// gen.option adds the empty value: null by default, or the one passed as opts.nil.
expectType<Gen<number | null>>()(gen.option(gen.int(0, 9)));
expectType<Gen<number | undefined>>()(gen.option(gen.int(0, 9), { nil: undefined }));
// opts.nil keeps a literal type without `as const`, like gen.constant and gen.constantFrom.
expectType<Gen<number | "none">>()(gen.option(gen.int(0, 9), { nil: "none" }));
// @ts-expect-error: without opts.nil the empty value is null, not a string
export const badOption: Gen<number | string> = gen.option(gen.int(0, 9));
// @ts-expect-error: opts requires nil
gen.option(gen.int(0, 9), {});

// InferWeightedBranch, a frequency branch's value type, is exported from the root.
expectType<"small" | "huge">()(null as unknown as InferWeightedBranch<readonly [number, Gen<"small" | "huge">]>);
expectType<number>()(null as unknown as InferWeightedBranch<{ readonly weight: number; readonly gen: Gen<number> }>);

// gen.oneOf and gen.frequency over records keep discriminated unions, with no `as Gen<T>`.
type ReportEnd = "none" | "completed" | "error" | "cancelled";
type ToolSpec =
  | { tool: "read" | "glob"; n: number }
  | { tool: "edit" | "write"; files: number; diff: "small" | "huge" }
  | { tool: "shell"; background: boolean; exit: number; report: ReportEnd };
const reportGen = gen.frequency([
  [1, gen.constant("none")],
  [3, gen.constant("completed")],
  [1, gen.constant("error")],
  [1, gen.constant("cancelled")],
]);
expectType<ReportEnd>()(null as unknown as ValueOf<typeof reportGen>);
const toolSpecGen: Gen<ToolSpec> = gen.frequency([
  [4, gen.record({ tool: gen.constantFrom("read", "glob"), n: gen.int(0, 3) })],
  [3, gen.record({ tool: gen.constantFrom("edit", "write"), files: gen.int(1, 4), diff: gen.frequency([[6, gen.constant("small")], [1, gen.constant("huge")]]) })],
  [3, gen.record({ tool: gen.constant("shell"), background: gen.bool(0.3), exit: gen.frequency([[5, gen.constant(0)], [1, gen.int(1, 130)]]), report: reportGen })],
]);
export const toolSpecOneOf: Gen<ToolSpec> = gen.oneOf(
  gen.record({ tool: gen.constant("read"), n: gen.int(0, 3) }),
  gen.record({ tool: gen.constant("shell"), background: gen.bool(), exit: gen.int(0, 3), report: reportGen }),
);
export const toolSpecOneOfArray: Gen<ToolSpec> = gen.oneOf([
  gen.record({ tool: gen.constant("glob"), n: gen.int(0, 3) }),
  gen.record({ tool: gen.constant("write"), files: gen.int(1, 2), diff: gen.constant("huge") }),
]);
// @ts-expect-error: "delete" is not a ToolSpec tool
export const badTool: Gen<ToolSpec> = gen.oneOf(gen.record({ tool: gen.constant("delete"), n: gen.int(0, 3) }));
// @ts-expect-error: a shell spec needs `report`
export const missingField: Gen<ToolSpec> = gen.oneOf(gen.record({ tool: gen.constant("shell"), background: gen.bool(), exit: gen.int(0, 3) }));

type NoticeSpec = { k: "system"; described: boolean } | { k: "skill" } | { k: "goal" };
export const noticeGen: Gen<NoticeSpec> = gen.oneOf(
  gen.bool().map((described) => ({ k: "system" as const, described })),
  gen.constant({ k: "skill" }),
  gen.constant({ k: "goal" }),
);

// The union narrows inside a property, and sample / regenerate keep the type.
property(toolSpecGen, (spec) => {
  if (spec.tool === "shell") expectType<ReportEnd>()(spec.report);
  // @ts-expect-error: `report` only exists on shell specs
  spec.report;
});
expectType<ToolSpec>()(sample(toolSpecGen, { seed: 1, count: 1 })[0]!.value);
expectType<ToolSpec>()(regenerate(toolSpecGen, "tpbt1_"));
// @ts-expect-error: seed is a number or a bigint
sample(toolSpecGen, { seed: "1", count: 1 });

// Only FilterTooMuch, DataTooLarge and TooSlow may be suppressed.
property(gen.int(0, 3), () => {}).check({
  suppressHealthChecks: ["FilterTooMuch", "DataTooLarge", "TooSlow"],
});
// @ts-expect-error: FlakyFailure cannot be suppressed
property(gen.int(0, 3), () => {}).check({ suppressHealthChecks: ["FlakyFailure"] });

// check() returns the report for a synchronous property and a Promise of it for an async one.
const report = property(gen.int(0, 3), () => {}).check({ seed: 1n });
expectType<"passed" | "failed">()(report.status);
// @ts-expect-error: there is no "ok" status
export const okStatus = report.status === "ok";
expectType<Promise<number>>()(property(gen.int(0, 3), async () => {}).check().then((r) => r.runs));

// checkProperty takes options first, then the same generators and callback.
checkProperty({ seed: 1n, failureDir: "none" }, gen.int(0, 3), (n) => {
  expectType<number>()(n);
});
expectType<Promise<number>>()(
  checkProperty({ seed: 1n }, gen.int(0, 3), async () => {}).then((r) => r.runs),
);

// gen.int needs both bounds or an options object; a bare number is ambiguous.
// @ts-expect-error the single-number form is ambiguous
gen.int(5);
// @ts-expect-error an options object cannot be mixed with positional bounds
gen.int({ min: 0 }, 10);
expectType<Gen<number>>()(gen.int());
expectType<Gen<number>>()(gen.int(0, 3));
expectType<Gen<number>>()(gen.int({ min: 0, max: 3, origin: 1 }));

