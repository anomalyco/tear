export {
  type AdapterTestOptions,
  type DefaultTestCommand,
  type HostTestFn,
  type PropTestFn,
  type RunnableProperty,
  type RunnablePropertyInput,
  createPropTest,
} from "./adapters/shared.ts";

export {
  ChoiceAtom,
  type ChoiceAtomJson,
  type Span,
  type SpanJson,
  SpanKind,
  type SpanKindName,
  spanFromJSON,
  spanKindFromString,
  spanKindToString,
  spanToJSON,
} from "./engine/atom.ts";

export {
  type FailureOrigin,
  type FailureVerdict,
  type PropContext,
  TaggedPropertyFailure,
  UsageError,
  assume,
  collect,
  target,
} from "./engine/context.ts";

export { type CoverageResult, type CoverageStatus } from "./engine/coverage.ts";

export {
  FailureFile,
  type FailureDbEntry,
  detectWorkspaceRoot,
  resolveFailureDir,
  sanitizeTestId,
} from "./engine/failure-db.ts";

export {
  type BuiltinProfileName,
  type ProfileConfig,
  type ProfileName,
  type PropertyOptions,
  getProfileConfig,
  parseMaxRunsEnv,
  parseSeedString,
  registerProfile,
} from "./engine/profile.ts";

export {
  DEFAULT_MAX_VALUE_CHARS,
  type FailureReportDetails,
  type HealthCheckCode,
  HealthCheckError,
  type SuppressibleHealthCheckCode,
  PropertyFailureError,
  type SecondaryFailureSummary,
  formatFailureReport,
  formatValue,
  parseMaxValueChars,
  truncateValueText,
} from "./engine/report.ts";

export {
  type FailureSummary,
  type PropertyReport,
  type StatisticsEntry,
  type TargetBest,
} from "./engine/run-report.ts";

export { ChoiceSource, FilterRejectedError, OverrunAbortError } from "./engine/source.ts";
export { ChoiceRng } from "./core/prng.ts";

export { MAX_TAPE_ATOMS, MAX_TAPE_SPANS, PlainTape, type PlainTapeJson } from "./engine/tape.ts";

export {
  type DecodedToken,
  type DecodedTokenJson,
  type IdentityInput,
  type TokenIdentity,
  TOKEN_PREFIX,
  TOKEN_PREFIX_V1,
  TokenDecodeError,
  decodeToken,
  encodeToken,
  reencodeToken,
} from "./core/token.ts";

export { type CharsetName, codePointToRank, getCharsetDef, rankToCodePoint } from "./gen/char-table.ts";
export { type CharOptions, type LengthOptions, type StringOptions, type UniqueArrayOptions } from "./gen/collections.ts";
export {
  gen,
  type InferGenRecord,
  type InferGenTuple,
  type InferWeightedBranch,
  type OptionOptions,
  type RecursiveOptions,
  type WeightedBranch,
} from "./gen/combinators.ts";
export { type DateOptions } from "./gen/domain.ts";
export { CANONICAL_NAN_BITS, DBL_MAX, type Float64Options, MIN_SUBNORMAL, bitsToFloat64, float64ToBits } from "./gen/float64.ts";
export { type DrawFn, Gen } from "./gen/gen-core.ts";
export { type BigIntRangeOptions, type BoolOptions, I64_MAX, I64_MIN, type IntOptions, U64_MAX, U64_MIN } from "./gen/primitives.ts";

export { Property, checkProperty, property } from "./property.ts";
export { type Sample, SampleError, type SampleOptions, regenerate, sample } from "./sample.ts";

