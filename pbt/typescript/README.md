# `@anomaly/tear/pbt`

TypeScript property-based testing for `tear`: generate inputs, check a property across them, and shrink a failure to a minimal input, with integrated choice-sequence shrinking, host test-framework adapters and cross-language `tpbt2_` replay tokens.

It ships as the `/pbt` subpath of the [`@anomaly/tear`](../../npm/tear/) package. In this repository it is the `@tear/pbt` workspace package in [`pbt/typescript`](.), which the repo's own tests import, and `npm/scripts/build-packages.ts` compiles into `@anomaly/tear/pbt`.

Generators, your property and the runner adapters are TypeScript. The engine behind them (the run loop, the PRNG, shrinking, tokens, saved failures, statistics, coverage and targeting) is `tear-pbt-core`, the same Rust code the Rust library uses, compiled to WebAssembly and shipped inside the package as `src/core/tear_pbt.wasm`: nothing to install or download, and `check()` stays synchronous for synchronous properties. `bun run build:wasm` rebuilds the module (`--check` verifies the committed one); see [`docs/architecture/pbt-bindings.md`](../../docs/architecture/pbt-bindings.md).

It is pure property-based testing. Sequences of actions against a stateful system, interleavings and rules over time are model-based testing (`tear-mbt-core`); the Effect scheduler hook that used to ship here is now `@anomaly/tear/host/effect` in [`hosts/typescript`](../../hosts/typescript).

`@anomaly/tear/pbt` is compiled ESM (`.js` with `.d.ts` declarations) plus that WebAssembly module, with **zero runtime dependencies** (optional peer dependencies for `vitest` and `@jest/globals`, used only when you import those adapters; `effect` is not a peer of the PBT library), implementing the normative specification in [`pbt/spec/SPEC.md`](../spec/SPEC.md).

---

## Subpath Exports

| Import Path | Purpose |
|---|---|
| `@anomaly/tear/pbt` | Generators (`gen.*`), `property`, `sample` / `regenerate`, `assume` / `collect` / `target`, profiles, the failure database, and the `tpbt2_` codec |
| `@anomaly/tear/pbt/bun` | `propTest` adapter for `bun test` |
| `@anomaly/tear/pbt/vitest` | `propTest` / `createVitestPropTest` adapter for Vitest |
| `@anomaly/tear/pbt/jest` | `propTest` / `createJestPropTest` adapter for Jest |
| `@anomaly/tear/pbt/node` | `propTest` / `createNodePropTest` adapter for Node.js's `node:test` |

Any other runner (Mocha, AVA, Deno) can be bound with `createPropTest(() => test, command)` from `@anomaly/tear/pbt` (see below).

---

## 1. Properties & Framework Adapters

`propTest(name, options?, prop)` executes all five engine phases inside a single framework test case:
1. Explicit `.example(...)` / `.xfailExample(...)` cases;
2. Persisted regressions in `.tear-failures/<test-id>.jsonl`;
3. Seeded random exploration with a 1-in-8 edge bias (on by default; `g.edges(false)` turns it off for one generator), extended in batches of 100 while a `cover` requirement is still uncertain;
4. Guided hill-climbing when `target(score, label?)` is called;
5. Confirmation replay + choice-sequence shrinking (harvesting up to 4 distinct secondary bugs), or the `InsufficientCoverage` check on pass.

A property callback may be `async`; each case is awaited before the next starts, with no control over how the awaited work interleaves.

```ts
import { expect } from "bun:test";
import { collect, gen, property, target } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun"; // or "@anomaly/tear/pbt/vitest" / "@anomaly/tear/pbt/jest"

propTest(
  "UTF-8 round-trip preserves arbitrary Unicode scalar strings",
  { profile: "pr" },
  property(gen.string({ minLength: 0, maxLength: 32, charset: "unicode" }), (s) => {
    const scalars = Array.from(s).length;
    collect(scalars === 0 ? "empty" : "non-empty");
    target(scalars, "scalar-length");
    expect(new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(s))).toBe(s);
  }).example(["\uD7FF\uE000\u{10000}"]),
);
```

All adapters support `propTest.skip`, `propTest.only`, and `propTest.todo`.

For a runner without an adapter, `createPropTest` from `@anomaly/tear/pbt` binds any function with the shape `test(name, fn, timeout?)` (and optional `skip` / `only` / `todo`), together with the command to print in a failure's replay line. That command is a string, or a `(testName) => string` builder when you want it scoped to the failing test, as the built-in adapters do:

```ts
import assert from "node:assert/strict";
import { createPropTest, gen, property } from "@anomaly/tear/pbt";
import { it } from "mocha";

const propTest = createPropTest(() => it, "npx mocha");
propTest("round-trips", property(gen.string(), (s) => assert.equal(decode(encode(s)), s)));

// Or build the command per test, so replaying touches only the property that failed.
const scoped = createPropTest(() => it, (testName) => `npx mocha --grep '^${testName}$'`);
```

`createPropTest`, `DefaultTestCommand`, `AdapterTestOptions`, `HostTestFn`, `PropTestFn`, `RunnableProperty` and `RunnablePropertyInput` are exported from `@anomaly/tear/pbt` for adapters like this; the per-runner modules re-export the types too (plus `NodeTestFn` and `NodeTestOptions` from `@anomaly/tear/pbt/node`, for `node:test`'s `test(name, options?, fn?)` shape).

---

## 2. Environment Variables & Replay

| Variable | Effect |
|---|---|
| `PBT_PROFILE` | `"pr"` (default), `"nightly"`, `"replay"`, or registered custom profile |
| `PBT_REPLAY` | `tpbt2_<base64url>` — runs only the decoded tape once with zero search/shrinking |
| `PBT_SEED` | Decimal or `0x` hex 64-bit master seed |
| `PBT_FAILURE_DIR` | Overrides `.tear-failures/` directory (`"none"` disables persistence) |
| `PBT_STATS` | `"1"` or `"true"` — prints `collect()` distribution tables on passing runs |
| `PBT_MAX_RUNS` | Positive integer — run count for every property, over the profile and `maxRuns` in code (ignored when replaying) |
| `PBT_MAX_VALUE_CHARS` | Characters printed per counterexample value, at full depth, before `… (N more characters)` (default `10000`, `0` = no limit; overrides the `maxValueChars` option) |

The replay command a `propTest` failure prints is scoped to that test with the runner's name filter, and to the file the test lives in where the runner can tell: `bun test './rle.test.ts' -t='decode\(encode\(s\)\) returns s$'`, `npx vitest run 'test/duration.tear.ts' -t='…'`, `NODE_OPTIONS=--experimental-vm-modules npx jest --runTestsByPath 'test/duration.test.ts' -t='…'`, or `node --import tsx --test --test-name-pattern='…$' 'checks/rates.node.ts'` (node repeats the loader, module and TypeScript flags the failing test process ran with, from the command line or `NODE_OPTIONS`). The filter is joined to its flag with `=`, so a property name starting with `-` is still a value, and the pattern is escaped and anchored at the end, so a multi-test file replays only the property that failed, and a property inside a `describe` block still matches (the runner's full name is "suite name"). The Jest command keeps the `NODE_OPTIONS` the failing run used, since ESM tests need `--experimental-vm-modules` there. Pass `testCommand` in the options to print a command of your own instead — needed when a Vitest project runs its properties under its own `--config`, or a Jest project runs them under its own `--config` or `--testMatch`, which neither runner passes down to the test process, so the printed command names the file and the project's default config rejects it loudly rather than passing without running it.

### Expected failures and throwaway runs

- **A property that fails today** (a known, unfixed bug): pass the runner's expected-failure function to the adapter, e.g. `createBunPropTest(test.failing)(name, { failureDir: "none" }, prop)`, `createVitestPropTest(test.fails)` or `createJestPropTest(test.failing)`. The test passes while the property fails and fails once the bug is fixed. It still searches and shrinks every run. For one known-bad input, use `.xfailExample(args)`.
- **Throwaway runs** (mutation testing, experiments): set `PBT_FAILURE_DIR=none` so one run's saved failure isn't replayed first in the next, and `PBT_MAX_RUNS=<n>` to change the run count.

---

## 3. Without a Test Runner: `sample`, Reports, Labels, Coverage and Edges

Generators also build data (corpora, fixtures) from a plain script. Nothing here needs `bun test`.

```ts
import { gen, property, regenerate, sample, type Gen } from "@anomaly/tear/pbt";

type Tool = { tool: "read"; lines: number } | { tool: "shell"; exit: number };
const tool: Gen<Tool> = gen.frequency([          // no casts: literal and union types are inferred
  [3, gen.record({ tool: gen.constant("read"), lines: gen.int(0, 3) }).label("tool:read")],
  [1, gen.record({ tool: gen.constant("shell"), exit: gen.int(0, 130).edges(false) }).label("tool:shell")],
]);

// 1. Draw values: each comes with a tpbt2_ token and its labels. Same seed, same values, every language.
const drawn = sample(tool, { seed: 20261120, count: 600 });
regenerate(tool, drawn[0]!.token); // the same value again

// 2. Check them: check() returns a report; failures still throw the printed report.
const report = property(tool, (t) => { if (t.tool === "shell" && t.exit < 0) throw new Error("bad exit"); })
  .cover("tool:shell", 10)   // >= 10% of runs, decided by a sequential Wilson-score test
  .check({ seed: 20261120, maxRuns: 600, failureDir: "none" });
report.runs; report.statistics; report.targets; report.coverage; report.neverHit; report.failure;
```

- **`sample(g, { seed, count })`** returns `{ value, token, labels }[]`: exactly the values Phase 3 of `property(g, …)` sees with that seed. `regenerate(g, token)` rebuilds a value and throws `SampleError` for a token from another generator.
- **`check()` / `run()`** return a `PropertyReport` (`status`, `seed`, `runs`, `rejected`, `statistics`, `targets`, `coverage`, `neverHit`, `failure`). On failure the thrown `PropertyFailureError` / `HealthCheckError` carries it as `err.propertyReport`, with `failure.counterexample`, `failure.args` and `failure.token`. An async callback makes `check()` return a `Promise`.
- **No option is required.** For scripts pass `seed` (a `number` or a `bigint`) for repeatable values, `maxRuns` (default 100), and `failureDir: "none"` so nothing is written to `.tear-failures/` in the current directory. `name` only labels the report.
- **Failure verdicts:** a thrown `TypeError`, `ReferenceError`, `RangeError` or `SyntaxError` (including subclasses) is a `Defect`, the code under test crashing; any other thrown value -- a plain `Error`, a string, or a failed `expect`/`assert` (and `cx.fail`) -- is `AssertionFailed`. The verdict is part of the failure's origin, so shrinking keeps the kind and never crosses between the two.
- **`gen.date({ min, max, allowInvalid })`** draws a `Date` from millisecond timestamps, shrinking toward the epoch (or the nearest bound); `allowInvalid` adds invalid Dates (`new Date(NaN)`). **`gen.url()`** draws a `URL` on `https://example.com/` with a generated path.
- **`gen.float64({ allowInfinity: true })`** draws `+Infinity` and `-Infinity` as classes of their own, even with finite bounds: infinity has no place in `[min, max]` to clamp to. Rust's `allow_infinity` and Swift's `allowInfinity` do the same.
- **`gen.wtf16String()`** shrinks each UTF-16 code unit toward `'a'` and the length toward `minLength`, so an empty tape draws `""` (or `"aaa…"` with a positive `minLength`). Under exploration, one draw in eight takes the edge pick, which is where lone surrogates come from.
- **Reports read domain values**: Dates print as ISO strings (`Invalid Date` when invalid), URLs as `URL("…")`, RegExps as `/source/flags`, Errors as `Name: message`, and every TypedArray or `DataView` by element. `gen.set` and `gen.map` compare them by value, so distinct Dates and URLs stay distinct.
- **`suppressHealthChecks`** turns off a health check you've judged wrong for one property. Only `FilterTooMuch`, `DataTooLarge` and `TooSlow` (the `SuppressibleHealthCheckCode` type) are accepted; any other code throws a `RangeError`.
- **`gen.record` defines every field as an own enumerable property**, so a shape can include `"__proto__"` (common in JSON and prototype-pollution properties) without changing the result's prototype. Write it as a computed key, `gen.record({ ["__proto__"]: gen.string() })`: a literal `"__proto__":` key sets the prototype of the shape object instead.
- **`checkProperty(opts, ...gens, fn)`** is the one-call form with options first: `checkProperty({ seed: 42n, maxRuns: 50, failureDir: "none" }, gen.int(0, 3), fn)` is `property(...).check(opts)`.
- **`gen.int(min, max)` is inclusive**: `gen.int(0, 3)` returns 0, 1, 2 or 3. `gen.int({ min, max })` is the options form. A bare `gen.int(5)` is rejected because it is ambiguous: pass both bounds or an options object.
- **A `minLength` without `maxLength`** raises a collection's default cap (`32` for `array` / `set` / `map` / `stringOf`, `64` for `string` / `bytes`) to at least `minLength`, so `gen.array(g, { minLength: 40 })` works; an explicit `maxLength` below `minLength` still throws.
- **`gen.option(g, { nil })`** draws the empty value once in five and `g`'s value the other four times, shrinking to the empty value; it is `null` by default, and `{ nil: undefined }` makes it `undefined`.
- **`gen.char({ charset })`** draws exactly one Unicode scalar value as a string, using the same charset table, 1-in-8 edge bias and shrink target (rank 0, `"a"`) as a string's characters.
- **`gen.stringOf(unit, { minLength, maxLength })`** joins the drawn `unit` strings; the bounds count units, and the default cap is `32` units like `gen.array`.
- **`gen.label(name, g)` / `g.label(name)`** counts `name` like `collect(name)` each time `g` is drawn.
- **`gen.uniqueArray(g, { minLength, maxLength, by })`** builds an array whose items are distinct by `by(item)` (or by the item itself), and **`gen.dictionary(k, v, opts)`** builds a `Record<string, V>` with distinct string keys.
- **`.cover(label, minPercent)`** (or `check({ cover: { label: pct } })`) fails with `InsufficientCoverage` unless the label is shown to reach the share (`0` = at least once); uncertain results run 100 more cases at a time, up to 100× `maxRuns` (spec §8.4).
- **`g.edges(false)`** turns the 1-in-8 edge bias off for every draw inside `g`; `edges(true)` inside re-enables it.

### Reading and writing saved failures

`FailureFile` is exported for tools that manage saved failures themselves (a custom store, a CI dashboard): `new FailureFile(testId, dir)` gives `.path` (`null` when saving is off), `.load()` and `.save(entries)`. A missing file loads as no entries; any other read error also loads as none but warns on `console.warn` rather than passing silently. `save()` writes the entries sorted by `origin` then `testId` (§8.1.3) whatever order you pass them in, and returns the path, or `null` with a `console.warn` when they can't be written or removed, so the property failure is still reported.

### Installing

```sh
npm install --save-dev @anomaly/tear     # or: bun add -d / pnpm add -D / yarn add -D @anomaly/tear
```

Then import from the subpaths above, for example `import { gen, sample } from "@anomaly/tear/pbt"` or `import { propTest } from "@anomaly/tear/pbt/bun"`. The package ships compiled ESM with type declarations, so no TypeScript transform is needed for it; Bun, Node.js, Vitest and Jest run it as it is.

---

## Verification

```sh
npx tsc --noEmit          # strict typecheck (src, test, smoke)
bun test                  # unit and adapter tests
bun run test:node         # the node:test adapter smoke test (Node 24+)
bun ../../pbt/spec/verify.ts --runner typescript   # 1955/1955 (100%) conformance across all 6 families
```
