# The tear book: outline, ownership and style guide

This file coordinates the writers of the tear documentation book. Read all of it before writing.

## What we're making

A complete, beautifully designed documentation site ("the book") for tear: how to use every part of it, and **when** to use each part. Audience: engineers who want to test real products (TypeScript, Rust, Swift apps, HTTP services, apps that call LLMs) far more thoroughly than unit tests allow. They're smart and busy. They want to know what each tool is for, when to reach for it, and exactly how to use it, with examples that work.

- **Site:** Astro + Starlight, in `web/book/`. Not hosted yet: link to the pages on GitHub (`https://github.com/anomalyco/tear/blob/dev/web/book/src/content/docs/...`). The build keeps the base path `/tear-docs/`.
- **Pages:** `.mdx` files under `web/book/src/content/docs/`. The design builder owns everything outside that directory, plus `index.mdx` (the landing page).
- **Inspiration:** the OpenCode docs (opencode.ai/docs) and the OpenTUI docs: clear sidebar sections, short pages, an intro that says what something is and why, copyable examples, calm typography.

## The one test design

Every page describes the same design. Read `docs/plans/done/hosts-api.md` (which builds on `docs/plans/done/unified-tests.md`) before writing; these are the parts the book must agree on:

- **One test object.** A test composes **hosts** that run real apps, asks `choices` for what can happen now, records sends and service replies with `act`, receives each host reply in `reply`, and checks with `check` at quiet after every step. Choices may read the apps. There is no separate state machine to write and no second implementation: optional `state` is a small oracle the author updates, not a copy of the app.
- **One API in three languages.** TypeScript `test()` in `@tear/mbt` over `host({...})` or process hosts (`js()`, `effectHost()`, `browser()`, `cloudflare()`); Rust `tear_host::Host` and `Test` served by `serve_tests`; Swift `TearHostApp` and `TearTest` served by `serveTests`. The same fields, hooks and failures.
- **Local hosts** (`*.tear.ts`) drive apps in the test's process. **Process-host tests** (`*.system.ts`) drive several hosts through one switch, one virtual clock and one test. **Components** (`*.tear.tsx`) are a one-host test around one page, with `mount(root, ctx)`.
- **Fake services.** A test declares `services`; tear starts stand-in servers, reports every request as an **open call** in `w.calls`, and the test answers each call by id with a `ReplyPart` or a `reply.*` builder.
- **Runs and failures.** `tear test` runs trials from seeds, shrinks the first failure to the shortest sequence that still fails, and prints a `tpbt1_` **replay token** whose printed command reproduces it. Failure identities are `assert:{name}`, `assert:{name}@{path}`, `error:{phase}`, `known-bug:{name}` or a system built-in.
- **Known bugs.** `knownBug(name)` marks a step; `--masks skip` (default) ends the trial cleanly and counts it, `stop` also stops the batch, `run` fails with `known-bug:{name}`.
- **Watching and keeping bugs.** `--record` writes a recording that `tear view` plays; `tear view --explore` walks a live state tree; `tear export` / `tear pin` compile a token into a static Vitest, Jest or Bun regression test.
- **Property-based testing** is separate: `@anomaly/tear/pbt`, `tear-pbt` and `TearPBT` check rules about single inputs in the project's own test runner. Unit tests stay for sequential, example-based checks.

Vocabulary the book uses: **test**, **host**, **local host**, **process host**, **action**, **choice**, **generated value**, **send**, **reply**, **optional state**, **act**, **concurrency**, **round**, **check**, **observe**, **settle**, **trial**, **run**, **seed**, **replay token**, **shrinking**, **failure identity**, **known bug**, **mask**, **system**, **node**, **link**, **switch**, **virtual clock**, **fake service**, **open call**, **reply part**, **component**, **mount**, **driver**, **recording**, **explore**, **export**, **pin**.

## Sections, pages and owners

Paths are relative to `web/book/src/content/docs/`. Each writer owns exactly the files listed for them and nothing else. Pages are grouped by owner below; `astro.config.mjs` fixes the sidebar order.

### 1. Start here (`start/`): owner **Writer A**
- `start/introduction.mdx`: what tear is; the three layers (tests of real products, property-based testing, unit tests) and the one-line job of each; what a found bug looks like (a shrunk, replayable failure); principles in plain words (real code over mocks, nothing app-specific, every check must be seen to fail).
- `start/installation.mdx`: prerequisites per layer (Rust, Bun, Swift), building the `tear` CLI, `tear doctor`.
- `start/quickstart.mdx`: a 10-minute tour: `tear init`, a tiny `test()`, `tear test`, reading the failure, replaying the token.
- `start/choosing-a-layer.mdx`: the decision guide. A table and a decision tree: "I want to test X" → which tool, why, and what not to use. Worked scenarios: CRUD endpoint, concurrent cache, streaming chat app calling an LLM, a parser, a crash-recovery path, a flaky native race.
- `start/concepts.mdx`: the vocabulary in one page: test, action, choice, optional state, assertion, check, round, system, host, fake service, open call, replay token, failure identity, known bug, component. Each with a two-sentence definition and a link to its chapter.

### 2. Tests (`mbt/`): owner **Writer B** (core) and **Writer C** (advanced)
Writer B:
- `mbt/overview.mdx`: the loop in one page, what a test is and isn't, one worked example, what a found bug looks like, and how choices read the real app.
- `mbt/writing-tests.mdx`: `test()` in full: `hosts` (`host({ open, act, observe, settle, close, round, maxTrials })`), `choices` (exact and generated choices, weights, empty list), `act`, `reply`, `check`, optional `state`, assertions (`expect(actual, name).toEqual/toMatch`, `assert`, `fail`, `knownBug`), and the Rust and Swift traits. Build one test step by step.
- `mbt/systems.mdx`: deterministic systems: one test over process hosts (`*.system.ts`, `test({ hosts, links, services, horizonMs })`), route-keyed actions, keyed snapshots, the switch and its choice points, the global clock, `env` actions, per-stream `--schedule`, `--twice`, and pending sends with `allowPending`.
- `mbt/components.mdx`: one-file components: `test({ hosts: { ui: browser({...}) }, horizonMs })` plus `mount(root, ctx)`, the one supported shape, Bun.build and Vite builds, the cached build, and `--record` screenshots.
- `mbt/hosts.mdx`: hosts in any language: why a separate process, the host protocol in brief, the TypeScript, Rust and Swift helpers with full examples, `tear init --kind host`, the host lifecycle, stdout protection, limits and failure modes.
- `mbt/failures.mdx`: failure identity in depth: assertion names, diffs by JSON Pointer, variant changes, error phases, known bugs, how shrinking stays on its target, and how to read human and JSON output.
- `mbt/concurrency.mdx`: concurrent steps and host schedulers; a test's `concurrency`, `--concurrency`, a host's `round` hook, `--schedule` (`random`, `pct`, `pct:<depth>`, per stream), and how a deterministic system or scheduler makes a race reproducible.
- `mbt/guided-runs.mdx`: `tear test` runs: trials and `--runs`, seeds and `--seeds`, `--max-steps`, weights, `--keep-going`, shrinking, replay tokens, `--shrink`, `--twice`, and reading a batch with several failures.

Writer C:
- `mbt/external-services.mdx`: fake services: `services`, open calls and their JSON shape, `ReplyPart` and the `reply.*` builders, answering by call id, asserting on requests, streams that cross steps, and the chat walk-through.
- `mbt/adapters.mdx`: platform and runtime adapters: `js()` and what it intercepts, preloads, `builtins()`, `effect()`/`effectHost()`, the escape watch, `patchBuiltins` for mixed hosts, spawn services, the host contract and the built-in checks.
- `mbt/browser.mdx`: `@anomaly/tear-browser`: headless Chromium as one system node, virtual time, deterministic crypto, `fetch`/`EventSource`/`WebSocket`, iframes, workers, recording and limits.
- `mbt/cloudflare.mdx`: `@anomaly/tear-cloudflare`: the wrangler config, dynamic Durable Object nodes, input and output gates, alarms, eviction, `waitUntil`, isolates, KV, D1, Queues, hibernating WebSockets, and verification against `workerd` (`examples/cloudflare-probes`).
- `mbt/dst-runners.mdx`: `tear export` and the Vitest pool, Jest runner and Bun runner: what a generated test looks like, `openHost`/`openSystem`/`openComponent`, Rings 0–3, and pinning a suite.
- `mbt/visualizer.mdx`: `tear view` for recordings (player, frames, state, clock jumps, `--video`, `--info`) and `tear view --explore` for single-host tests, systems and components: the live tree, branches, hover previews and the failure node.

### 3. Property-based testing (`pbt/`): owner **Writer D**
- `pbt/overview.mdx`: when to use PBT instead of a tear test; one design, three native libraries; no second implementation of the code under test.
- `pbt/typescript.mdx`, `pbt/rust.mdx`, `pbt/swift.mdx`: install, first property, generators, framework adapters (bun test, Vitest, Jest; cargo test; XCTest / Swift Testing), runnable examples.
- `pbt/data-generation.mdx`: generators without a test runner: `sample` and `regenerate`, `check()` from a script and its report, labels, coverage requirements, per-generator edge bias, TypeScript types, depending on tear from another repository.
- `pbt/shrinking-and-replay.mdx`: choice-tape shrinking, replay tokens, the failure database (`.tear-failures/`), health checks.
- `pbt/spec.mdx`: the shared spec and conformance suite, `tear pbt verify`, for people extending the libraries.

### 4. Guides (`guides/`): owner **Writer F**
End-to-end tutorials, each solving one realistic problem from scratch, with all code shown. Each starts with "You'll build…" and "You'll need…".
- `guides/http-service.mdx`: test a small HTTP JSON service end to end with a test and a Rust host.
- `guides/typescript-app.mdx`: test a TypeScript app through a TypeScript host (the ledger), find and shrink a lost-update race in a concurrent round.
- `guides/llm-app.mdx`: test an app that streams from an LLM: fake services, streamed replies, cut connections, request assertions.
- `guides/flaky-race.mdx`: take a flaky native race and make it reproducible with a schedule tear controls (a host scheduler, or a deterministic system).
- `guides/regression-pins.mdx`: turn found bugs into pinned `tear.pins.json` regressions and a static test suite, with canaries.
- `guides/property-tests-in-an-existing-project.mdx`: add tear-pbt to an existing TypeScript (or Rust) project and its test runner.

### 5. Reference (`reference/`): owner **Writer G**
- `reference/cli.mdx`: every `tear` command and flag, exit codes, `--json`. Written from the `--help` output of the real binary and the source in `crates/tear-cli`. Replay commands use `--test <id>`.
- `reference/host-protocol.mdx`: the full spec of host protocol v4: describe/open/choices/act/reply/check/close, plus the driver's describe/open/choices/act/reply/check/close, requests and replies, `FailureWire`, schedules and decisions, limits, errors.
- `reference/rust-api.mdx`: the public Rust types and functions of `tear-host` (`Test`, `TestInfo`, `Ctx`, `Choice`, `Failure`, `expect_eq!`, `g`, `serve_tests`, `parallel_round`, `StepScheduler`) and the engine types a host author meets, each with a one-line description and signature.
- `reference/failure-identities.mdx`: every failure kind, its identity format and verdict.
- `reference/examples.mdx`: every kept example, its test ids, what it demonstrates, and the commands that find its bug and pass fixed.
- `reference/glossary.mdx`: alphabetical definitions of the vocabulary above.

### 6. Project (`project/`): owner **Writer G**
- `project/principles.mdx` (from `PRINCIPLES.md`, rewritten for readers), `project/contributing.mdx` (repo layout, local checks, how plans work), `project/roadmap.mdx` (what's done, what's next, known issues, from `docs/plans/`).

## Every page must have

1. Frontmatter: `title` and `description` (one sentence). Optionally `sidebar: { order: N }` for ordering within a section (use the order listed above, starting at 1).
2. An opening paragraph saying what the page covers.
3. A **"When to use this"** aside near the top, for every concept and feature page (not reference pages): `<Aside type="tip" title="When to use this">…</Aside>`, with concrete situations, plus "when not to" where it matters.
4. At least one complete, correct example. Every code sample must match the real code: check names and signatures in the source. Never invent APIs or flags. If something you'd like to document doesn't exist, don't document it.
5. A short "Next" list of links at the end.

## Style

- Plain, direct English. Short sentences. Active voice. Second person ("you").
- Explain *why* before *how*, briefly. Lead with the user's goal.
- Concrete over abstract: show real output (copied from real runs where you can).
- Code blocks have a language and, where useful, a `title="path/to/file"`.
- Use Starlight components only (import from `@astrojs/starlight/components`): `Aside`, `Card`, `CardGrid`, `LinkCard`, `Tabs`, `TabItem`, `Steps`, `Badge`, `FileTree`. Use `Tabs` for TypeScript / Rust / Swift variants.
- Links between pages: root-relative with the base, e.g. `/tear-docs/mbt/writing-tests/`.
- Don't mention internal tooling, old pre-unified test material, or deleted examples. The command is always `tear test`.
- Honest about limits: say what's not supported or not yet reliable.

## Sources of truth

The code (`crates/`, `pbt/`, `hosts/`, `examples/`), `PRINCIPLES.md`, `AGENTS.md`, the internal docs in `docs/` (`docs/architecture/overview.md`, `docs/plans/`). The book is the only user documentation. Walkthroughs should use the kept examples: `counter`, `git-index`, `stream-race`, `ledger`, `llm-chat`, `retry-backoff`, `fiber-race`, `rare-path-ts`, `query-cache-ts`, `replica-push-ts`, `two-host-race`, `two-host-race-effect`, `browser-chat`, `node-http-race`, `ws-race`, `seat-booking`, `chat-room`, `shell-runner` and `component-app`.

Build the CLI with `cargo build -p tear-cli` and run `target/debug/tear --help` or any command's `--help` for the exact flags.

## Rules for writers

- Write only your own files, with the `write`/`edit` tools.
- Read the code before documenting an API. You may run the built `tear` binary for `--help`, and `tear test` on a kept example to copy real output; don't run the whole workspace test suite.
- Before handing off, run the book's checks: `bash web/book/scripts/check-docs.sh` (marked code blocks and every `tear` command), `bun run --cwd web/book links` (internal links) and, when your change touches layout, `bun run --cwd web/book build`.
- Don't run the site; the design builder does that.
- Commit only your own files and push to the docs branch you were given. If the push is rejected, pull `--rebase` and retry.
- Never mention the internal codename.
