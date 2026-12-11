# `tear-pbt` Normative Specification & Conformance Suite

This directory (`pbt/spec/`) is the **single shared source of truth** for `tear`'s property-based testing library across all three native implementations:

| Language | Package | Target Frameworks | Implementation Path |
|---|---|---|---|
| **TypeScript** | `@anomaly/tear/pbt` | `bun test`, `vitest`, `jest`, `node --test` | `pbt/typescript/` |
| **Rust** | `tear-pbt` | `cargo test` | `crates/tear-pbt/` |
| **Swift** | `TearPBT` | `Swift Testing`, `XCTest` | `pbt/swift/` |

Every shared algorithm, binary wire format, simplicity ordering, state machine, and edge-case rule is specified here and checked by language-neutral JSON fixtures. The engine itself is written once, in `crates/tear-pbt-core`: Rust uses it directly, TypeScript drives it as a WebAssembly module and Swift links it as a static library, both through the C ABI of `crates/tear-pbt-ffi` (see [`docs/architecture/pbt-bindings.md`](../../docs/architecture/pbt-bindings.md)). The fixtures hold every library, and the glue each one keeps, to the same results; the `loop` family runs whole properties through each library's own entry point.

---

## Directory Layout

```text
pbt/spec/
├── README.md                  # This overview and verification guide
├── SPEC.md                    # Master specification index, TOC, and §1 Conformance Model
├── DECISIONS.md               # Ambiguity, divergence and scope decision log
├── API.md                     # Cross-language naming, ergonomics, and adapter contract
├── runners.json               # Configured language conformance runners
├── verify.ts                  # Bun conformance harness (JSON-lines over stdio)
├── spec/                      # Normative chapters referenced by SPEC.md
│   ├── 02-prng-and-choices.md
│   ├── 04-core-generators.md
│   ├── 05-test-loop-and-profiles.md
│   ├── 06-shrinking.md
│   ├── 07-replay-tokens.md
│   ├── 08-failure-db-health-stats.md
│   ├── 12-adapter-contract.md
│   └── 13-runner-protocol.md
├── data/
│   └── char_table.json        # Normative simplicity-ordered Unicode scalar table
├── schemas/                   # JSON Schemas (Draft 2020-12) for tapes, tokens & fixtures
├── reference/                 # Executable Python 3 (stdlib-only) fixture generator & self-check
└── fixtures/                  # Deterministic committed conformance vectors
    ├── prng/                  # SplitMix64 next_u64, below(width), and sub-seed vectors
    ├── generators/            # Seeded & taped generator outputs (including edge bias)
    ├── tokens/                # tpbt2_ binary round-trips (identity included), tpbt1_ compatibility, and malformed-token rejections
    ├── targeting/             # Guided target(score, label) Phase 4 mutation & archive trajectories
    ├── shrinking/             # Shrinking-challenge benchmark suites in the fixture DSL
    └── coverage/              # §8.4 coverage decisions (checked by each language's tests, not verify.ts)
```

---

## Authority Hierarchy

1. **`SPEC.md` + `spec/*.md` + `data/char_table.json`** are normative.
2. **`schemas/*.schema.json`** formalize the exact JSON shapes defined by the spec.
3. **`API.md`** governs public naming and what is fixed vs. idiomatic per language.
4. **`reference/`** (Python 3 standard library only) exists solely to generate `fixtures/` and verify internal consistency. Python is intentionally not one of the three target languages so implementations are written from `SPEC.md`, not translated line-by-line. **Whenever `reference/` disagrees with `SPEC.md`, `SPEC.md` wins.**

---

## Running Verification

Prerequisites: `bun` (`>= 1.1`) and `python3` (`>= 3.10`, standard library only). No heavy native builds are required to check the spec itself.

```sh
# 1. Regenerate data tables and deterministic fixtures (and check git diff is clean)
python3 -m pbt.spec.reference.gen_fixtures --check

# 2. Run the conformance suite across all configured runners in runners.json
bun pbt/spec/verify.ts

# 3. Run a single runner or fixture family
bun pbt/spec/verify.ts --runner python-reference --family shrinking
```

Runners whose binary or entry point does not yet exist on disk are reported as `NOT IMPLEMENTED` (not as failures) until their milestone lands; `python-reference` MUST pass 100% at all times.
