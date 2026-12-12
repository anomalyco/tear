# `tear-pbt` Normative Engine Specification (v1)

**Status:** Normative (Milestone M2.5, reduced to pure property-based testing by [D29](DECISIONS.md#d29) — see [DECISIONS.md](DECISIONS.md))  
**Target Packages:** `@anomaly/tear/pbt` (TypeScript), `tear-pbt` (Rust), `TearPBT` (Swift)

---

## Table of Contents

- **§1. Scope, Principles, and Conformance Model** *(in this file)*
  - §1.1 Purpose & Non-Goals
  - §1.2 RFC 2119 Normative Keywords
  - §1.3 Numeric & String Model Across Languages
  - §1.4 Determinism & Bit-for-Bit Conformance Guarantees
- **[§2. PRNG and Choice Tape](spec/02-prng-and-choices.md)**
  - §2.1 `SplitMix64` State and Transition
  - §2.2 Unbiased Bounded Draw `below(width)` and Full-Width Sentinel
  - §2.3 Sub-Seed Derivation (`derive_subseed`)
  - §2.4 `ChoiceAtom` Representation and Simplicity Rank
  - §2.5 Spans (`SpanKind`) and the Plain Choice Tape (`PlainTape`)
  - §2.6 Replay and Shrinking Draw Rules (Clamping, Under-Run, Over-Run)
- **[§4. Core Generators](spec/04-core-generators.md)**
  - §4.1 Exploration vs. Replay Rule & Invisible Edge-Case Bias
  - §4.2 `bool(p)`
  - §4.3 Signed & Unsigned 64-Bit Integers (`int`, `uint`, `origin`, Edge Bias)
  - §4.4 IEEE-754 `float64` Decomposition (Class, Sign, Exponent, Mantissa)
  - §4.5 `bytes` and `string` (Unicode Scalar Values & `data/char_table.json`)
  - §4.6 Collections: `array`, `set`, and `map` with Continuation Spans
  - §4.7 Combinators: `constant`, `oneOf`, `frequency`, `map`, `filter`, `flatMap`, `recursive`, `tuple`, `record`, `edges`, `label`
  - §4.8 Language-Specific Generators Outside Cross-Language Replay (UTF-16 Lone Surrogates)
- **[§5. Test Execution Loop, Profiles, and Targeting](spec/05-test-loop-and-profiles.md)**
  - §5.1 Five-Phase Execution Order (Examples → Failure DB → Random → Target → Shrink)
  - §5.2 Built-In Profiles (`pr`, `nightly`, `replay`) and Custom Overrides
  - §5.3 `assume` Filtering and Rejection Accounting
  - §5.4 Guided Hill-Climbing (`target(score, label)`)
  - §5.5 Drawing Values Without a Property (`sample`, `regenerate`)
- **[§6. Shrinking](spec/06-shrinking.md)**
  - §6.1 Canonical Shortlex Order Over Plain Tapes
  - §6.2 Fixed Pass Pipeline and Candidate Enumeration Order
  - §6.3 Termination, Fixpoint Detection, and Trial/Stall Budgets
  - §6.4 Failure Identity (`FailureOrigin`) and Multi-Bug Harvesting
  - §6.5 Confirmation Replay and Flaky-Failure Detection
- **[§7. Replay Token Format (`tpbt2_`, `tpbt1_` accepted)](spec/07-replay-tokens.md)**
  - §7.1 Prefix, Binary Header, Flags, and Versioning (and §7.1.1 the identity block)
  - §7.2 Unsigned LEB128 Tape Encoding
  - §7.3 CRC-32C (Castagnoli) Checksum and `base64url` Encoding
  - §7.4 Validation and Rejection of Malformed Tokens
  - §7.5 Replay Identity and Shape Checks
- **[§8. Failure Database, Health Checks, and Statistics](spec/08-failure-db-health-stats.md)**
  - §8.1 Failure Database Layout (`.tear-failures/<test-id>.jsonl`) and Lifecycle
  - §8.2 Health Checks and Exact Thresholds
  - §8.3 Statistics (`collect` / `label`) Aggregation and Table Format
  - §8.4 Coverage Requirements (`cover`)
- **[§12. Host Test-Framework Adapter Contract](spec/12-adapter-contract.md)**
  - §12.1 Environment Variables (`PBT_PROFILE`, `PBT_REPLAY`, `PBT_SEED`, `PBT_FAILURE_DIR`)
  - §12.2 Canonical Failure Report Sections
  - §12.3 Check Lifecycle and Exit Semantics in Host Runners
  - §12.4 Property Report
- **[§13. Conformance Runner Protocol & Fixture DSL](spec/13-runner-protocol.md)**
  - §13.1 JSON-Lines over `stdio` Request/Response Protocol
  - §13.2 Language-Neutral Generator, Predicate & Score DSL
  - §13.3 Tape vs. Value Equality Requirements Across Fixture Families

*Chapters §3 (stateful tapes), §9 (stateful semantics), §10 (scheduler hooks) and §11 (history and temporal monitors) were removed by [D29](DECISIONS.md#d29); the other chapters keep their numbers. Sequences of actions against a stateful system are model-based testing: `crates/tear-mbt-core` owns the stateful choice tape and temporal properties, and the TypeScript Effect scheduler hook is `@tear/host/effect`.*

---

## §1. Scope, Principles, and Conformance Model

### §1.1 Purpose & Non-Goals

`tear-pbt` is a property-based testing engine with integrated choice-sequence shrinking: it generates inputs, checks a property across them, and shrinks a failing input to a minimal one with a replay token. It ships for TypeScript (`@anomaly/tear/pbt`), Rust (`tear-pbt`), and Swift (`TearPBT`). All three share one engine, `tear-pbt-core` (TypeScript drives it as a WebAssembly module and Swift links it as a static library, [D30](DECISIONS.md#d30)). This spec and its fixtures are what every library is checked against.

**Fixed architectural boundaries:**
1. **Library, not test runner.** Each implementation plugs into native test frameworks (`bun test`, `vitest`, `jest`, `node --test`; `cargo test`; `Swift Testing`, `XCTest`).
2. **Pure properties.** A property is a function of generated inputs that passes or fails. Driving sequences of actions against a stateful system, interleaving tasks and checking temporal properties over a history are model-based testing (`tear mbt`), not part of these libraries.
3. **Minimal mocking.** Properties exercise real composed application code.

### §1.2 RFC 2119 Normative Keywords

The keywords **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**, **SHOULD**, **SHOULD NOT**, **RECOMMENDED**, and **MAY** in this specification are to be interpreted as described in RFC 2119.

### §1.3 Numeric & String Model Across Languages

To prevent cross-language drift:
- **64-bit unsigned arithmetic (`u64`):** All PRNG states, choice values, and choice widths are 64-bit unsigned integers in `[0, 2^64 - 1]`. TypeScript implementations MUST use `bigint` masked with `0xFFFFFFFFFFFFFFFFn` (never `number`) for 64-bit integer operations.
- **64-bit IEEE-754 floats (`f64`):** Floating-point generators and `target()` scores use standard IEEE-754 binary64 arithmetic (`number` in TypeScript, `f64` in Rust, `Double` in Swift).
- **JSON serialization of 64-bit integers:** Because `JSON.parse` in JavaScript loses precision above `2^53 - 1`, JSON interchange formats in schemas, fixtures, and `.tear-failures/` encode 64-bit integers that may exceed `2^53 - 1` as decimal strings (`"18446744073709551615"`) where specified by `schemas/`. Small bounded counts (such as array lengths) use JSON integers.
- **Unicode scalar values:** Core `string` generators count length and draw characters strictly in **Unicode scalar values** (`U+0000..=U+D7FF` and `U+E000..=U+10FFFF`). TypeScript UTF-16 code-unit length (`str.length`) and Swift extended grapheme cluster count (`str.count`) MUST NOT be used as the length metric of core `string` generators (use `Array.from(str).length` / code-point iteration in TypeScript and `str.unicodeScalars.count` in Swift).

### §1.4 Determinism & Bit-for-Bit Conformance Guarantees

Given the same seed (or a replay token) and an equivalent composition of core generators, all three implementations:
1. **MUST** draw identical `SplitMix64` outputs and `ChoiceAtom` sequences;
2. **MUST** materialize identical generated values (including edge-biased exploration draws);
3. **MUST** encode and decode byte-identical `tpbt2_` replay tokens (and decode `tpbt1_` tokens);
4. **MUST** shrink every deterministic conformance problem to the exact expected minimal value (and, where mandated in §13.3, the exact canonical minimal tape).
