# Principles

What tear is for, and the rules that govern how tests and tear itself are built. [AGENTS.md](AGENTS.md) holds the day-to-day work; [docs/plans/](docs/plans/README.md) holds what we're building next.

These rules describe tear's design. Deferred work is listed in [docs/plans/unplanned/README.md](docs/plans/unplanned/README.md).

## 1. Three testing layers, each in its place

1. **Layer 1: tests that drive real apps (`crates/tear-mbt-core`, Rust).** Anything stateful, tested with sequences of actions. One test object composes **hosts** (each one opens, drives and observes one real app), lists the choices for the next step, sends the chosen action, receives each reply, and checks assertions and invariants at quiet. Choices may read the real apps, so what is legal is decided from what the apps show, not from a separate description kept in step with it.
   - **State is optional.** A test may keep a reference state that its author updates with each action and compares against the app; it may also keep none and check the app directly. The state lives with the test and never replaces the app as the thing under test.
   - **The product can be in any language.** A host process drives it over tear's JSON-lines protocol.
   - **External services the product calls are fake services.** The test lists the calls the app opened, answers them by id, and may stream a reply or cut the connection.
   - **Several apps that talk to each other are one deterministic system** (`*.system.ts`): tear is their only network, clock and scheduler. One browser page is a one-host test (`*.tear.tsx`).
   - **The app is always opened.** tear does not run a test against a model in memory, and there is no second implementation to keep in step.
2. **Layer 2: property-based testing (`@anomaly/tear/pbt`, `tear-pbt`, `TearPBT`).** Pure properties: generate inputs, check a rule across them, and shrink a failure to a minimal input. For parsers, encoders, data structures and pure functions, in the product's own language and existing test runner. Sequences of actions against a stateful system are Layer 1, not here. **Never a shadow model of the system under test.**
3. **Layer 3: unit tests (the project's own framework).** Sequential CRUD, validation and single-example regressions belong in plain unit tests. tear adds nothing.

## 2. Real code over simulation

4. **Reduce mocking to external boundaries.** Run real composed application code, real storage and real parsers. Stand in only for what sits outside the system (LLM providers, OAuth, payment, upstream services), at the network boundary.
5. **Nothing app-specific in tear.** Transports, protocols, codecs and helpers are generic. tear ships only generic codecs (HTTP, JSON, text and bytes, server-sent events); a format specific to one service is written by whoever needs it.
6. **Verify findings at the public surface.** A failure found in an isolated subsystem is a strong lead; confirm its user-visible impact through the real product's public surface.
7. **Test at the surface where the behaviour lives.** Library harnesses can't observe routing, process lifecycles or UI focus; test those at the surface that owns them.

## 3. Determinism, shrinking and evidence

8. **Every source of nondeterminism is an explicit input.** Clocks, timers, random bytes, schedules, message order and external replies are controlled explicitly: ambient physics natively around and below the process (Rings 0–2), and task scheduling and fault injection inside the host (Ring 3). See [DETERMINISM.md](DETERMINISM.md) for the 5-gate decision framework.
9. **Shrinking keeps failures distinct.** Each step's choices are recorded on their own, so shrinking one step never shifts the next. Failures with different identities are always kept apart, and distinct failures found while shrinking are kept separately. An identity names a symptom (a shrink target and triage bucket), not a root cause.
10. **Portable replay.** Every failure prints a replay token that reproduces it exactly. `tear export` turns a token into a standalone regression test that replays concrete actions, so the suite is a normal test in your runner.
11. **Repeatability is measured, not assumed.** Measure replay rates over fixed seed batches with exact time, and report any remaining nondeterminism honestly rather than hiding it.
12. **Every check must be seen to fail.** Validate assertions and harnesses against planted bugs. A check that passes both with the bug planted and with it fixed is not checking anything.

Every test example under `examples/` ships with a planted bug you can switch on:

```sh
tear test examples/counter --plant-bug   # FAIL: assert:reply, shrunk to 3 steps
tear test examples/counter --fixed       # PASS
```

## 4. Building tear

13. **Property-testing logic lives once, in the Rust core, held to one spec.** `tear-pbt-core` (no I/O; it builds for WebAssembly) runs every library's loop, shrinking, tokens and saved failures: Rust uses it directly, `@anomaly/tear/pbt` drives it through an embedded WebAssembly module and Swift's `TearPBT` links it as a static library through the same C ABI. Each language keeps only its generators, the property and its test-runner glue. `pbt/spec` (the spec, schemas and conformance fixtures) stays the contract every library is checked against. (Layer 1's host processes are a different thing: they're how tests reach products in other languages.)
14. **Plans state goals; builders design.** A plan says what to build and what "done" means. The design comes from those goals and the current code, not from porting earlier implementations.
15. **Explicit state machines.** Represent lifecycle phases as one enum whose variants hold only that phase's state, not loose booleans or nullable fields.
16. **Exact identity and typed authoring.** Failures are named by identity, and shrinking targets them. Test code is typed in each host language (TypeScript generics, Rust traits, Swift protocols); the engine and the host protocol speak JSON so a test can drive a host in any language.
17. **Iterate fast and keep negative results.** Change APIs directly without compatibility shims, regenerate fixtures in the same commit, and record failed hypotheses alongside what worked.
