# Working in tear

Read these first, in order:
1. [PRINCIPLES.md](PRINCIPLES.md): what tear is for, and the rules everything follows.
2. [DETERMINISM.md](DETERMINISM.md): the 4 rings and 5-gate framework for deciding what is simulated natively vs. patched inside a host.
3. [Choosing a layer](web/book/src/content/docs/start/choosing-a-layer.mdx) in the book: which tool to use for what.
4. [docs/architecture/overview.md](docs/architecture/overview.md): how tear is built inside, before you change the code.
5. [docs/plans/](docs/plans/README.md): what we're building now. Active plans live in `docs/plans/`; finished ones are in [docs/plans/done/](docs/plans/done/) and everything deferred is in [docs/plans/unplanned/README.md](docs/plans/unplanned/README.md).
6. [docs/plans/STATUS.md](docs/plans/STATUS.md): where things stand: what's built, what's next, and decisions waiting on the user.

## Building from a plan

- **Plans state goals, not designs.** Design the APIs yourself, from the plan's goals and "done when" list and the code as it is now.
- **Don't port earlier implementations.** Don't use older code as a design source.
- **Every check must be seen to fail.** Tests include planted bugs the feature must catch, not only passing runs.
- **A feature ships complete:** tests, at least one example under `examples/`, updated docs in the book (`web/book/`; `web/book/scripts/check-docs.sh` checks its marked code blocks and every `tear` command it shows), and local checks and workspace configuration for anything new.
- **CI is a narrow check, not the full suite.** GitHub Actions runs the TypeScript host checks and Rust clippy; run every local check below before asking for a merge, and include their output. Don't add new GitHub Actions files for a feature.
- **Keep the property-testing spec stable.** `pbt/spec` conformance must stay at 100% in every language. Behaviour specific to tear's test engine belongs in `crates/tear-mbt-core`, not in tear-pbt.
- **Stay in scope.** Change only what the feature needs. If you find a problem outside it, report it instead of fixing it.
- **Don't edit the active plan on a feature branch.** The orchestrator marks features done when they're merged, and moves finished or abandoned plans to `docs/plans/done/` or `docs/plans/unplanned/` (see [docs/plans/README.md](docs/plans/README.md)).

## Choosing the right tool

- **Multi-step behaviour at a public surface (HTTP, CLI, IPC, or a host process):** a test that composes the real app as a host, lists the choices for the next step, sends the chosen action, receives its reply and checks it. Write it in TypeScript (`test({...})` in a `*.tear.ts` file), Rust (`tear_host::Host` and `Test`) or Swift (`TearHostApp` and `TearTest`). Choices read the real app; state is optional. Don't model internal services one by one.
  - **Local hosts** (`host({...})`) run apps in the test's own process; **process hosts** (`js()`, `effectHost()`, `browser()`, `cloudflare()`) run each app in its own and speak tear's JSON-lines host protocol, version 4.
  - **External services the app calls** (an LLM provider, say) are fake services: tear starts a local stand-in server, tells the host its address, and the test lists the calls the app opened and answers them by id.
- **Sequences of actions against anything stateful, including concurrent subsystems and stateful protocols inside one language:** the same tests, with concurrent steps (`concurrency`, or a host's `round` hook) and a host that lets tear choose its task order (`--schedule`).
- **Several apps that talk to each other:** one deterministic test (a `test({...})` over process hosts in `*.system.ts`): hosts, links, fake services, and one test that reads every node's snapshots and open calls through a driver process. A browser page is one host of the same shape, written as `test({ hosts: { ui: browser(...) } })` plus `mount` in `*.tear.tsx`.
- **Rules about single inputs (parsers, encoders, data structures, pure functions):** native property tests (`@anomaly/tear/pbt`, `tear-pbt` or `TearPBT`) in the project's existing test framework, with no shadow model. These libraries are pure property-based testing: no stateful suites, scheduler hooks or checks over time.
- **Sequential CRUD and regressions:** ordinary unit tests in `bun test`, `cargo test` or `swift test`.
- **Races between tasks or apps, or replaying a flaky native failure:** put the interleaving under tear's control: a host that schedules its own tasks (`@tear/host/effect`'s `EffectHostScheduler`, `tear_host::StepScheduler`, explored with `tear test --schedule`), or several apps as one deterministic system (`*.system.ts`).

## Rules for what goes into tear

- **Nothing app-specific.** Transports, protocols, codecs and helpers are generic. Code for one product lives in that product's repository or in `examples/`.
- **Only generic codecs:** HTTP, JSON, text and bytes, and server-sent events. Formats specific to one service are written by whoever needs them.
- **Reduce mocking.** Real code runs; only external services are stood in for, at the network boundary.
- **Viewer work** goes in `crates/tear-cli` (`recording.rs`, `view_cmd.rs`, `explore_view.rs`).

## Code map

- `skills/tear/`: the agent skill (`SKILL.md`), installed with `npx skills add` or loaded by OpenCode from the `skills/index.json` catalog. When you change the API, update the skill in the same change, and bump the skill's `version` in `skills/index.json` whenever its files change so OpenCode refreshes its cache.

- `crates/tear-mbt-core/`: the test engine (`TestInfo`, `Choice`, `FailureWire` in `test.rs`; `Need`/`Reply`/`HostAdapter`/`Run` in `run.rs`; one trial at a time in `guided/`; the choice tape and `tpbt1_` tokens in `tape.rs` and `tape_walk.rs`; step-framed shrinking in `shrink/`; host schedule strategies in `schedule/`; assertion diffs in `assert_diff.rs`; generator descriptions in `gen_desc.rs`; service codecs in `services/`; deterministic systems in `system/`). No I/O: it builds for `wasm32-unknown-unknown`.
- `crates/tear-run/`: tests on a real machine: the host protocol's tear side over a link (`host_link/`: a warm host process, or a host dialing in on a socket), native stand-in services (`services/`), a system's host processes and driver (`system/`), and batches, replays, shrinking and the live tree stepper (`test.rs`). Anything that touches processes, sockets, files, threads or the clock goes here, never in `tear-mbt-core`.
- `crates/tear-protocol/`: the wire between tear and the processes it drives, with no I/O: host-protocol version 4 frames and codecs (`wire.rs`), the driver protocol (`driver.rs`), host schedules (`schedule.rs`), `StepScheduler` (`step.rs`) and `TEAR_CHANNEL_FDS` (`channel.rs`). Cross-language tests hold `wire.rs` and the TypeScript codec to the same bytes.
- `crates/tear-host/`: the Rust host helper: the `Host` and `Test` traits, `World`, `Hosts`, `serve_tests`, `Choice`, `Failure` and `expect_eq!`, `g`/the `GenDesc` builder, and `parallel_round`.
- `crates/tear-det/`: Ring 0–2 natively deterministic execution: the shared clock and seed page, sandbox and network policy, embedded native shims, and the `tear det env|exec` launcher.
- `crates/tear-cli/`: the `tear` command (`test`, `export`, `pin`, `view`, `det`, `pbt`, `doctor`, `init`); human-readable output by default, `--json` for scripts. `tear test` is the runner for tests; property-based testing stays a library in each language's own runner.
- `pbt/spec/`: the property-testing spec, schemas, conformance fixtures, Python reference and `verify.ts`: the contract all three libraries are held to.
- `pbt/typescript/`, `crates/tear-pbt*/` and `pbt/swift/`: the three property-testing libraries, held to `pbt/spec`. `tear-pbt-core` is the engine with no I/O (one Phase 1–5 loop; a run asks its `RunEnv`, or its caller drives it as a `PropertyRun`) and `tear-pbt` is the one crate a Rust user adds: the core plus `#[tear_pbt::test]`, saved failures and `PBT_*` settings under `cargo test`. `@anomaly/tear/pbt` is a TypeScript binding over the same core: `tear-pbt-ffi` compiled to `pbt/typescript/src/core/tear_pbt.wasm` (see `docs/architecture/pbt-bindings.md`). `TearPBT` (Swift) is a binding over the same core: `tear-pbt-ffi` linked as a static library from `pbt/swift/Artifacts`. The test engine's host helpers (TypeScript, Swift, Kotlin, Rust and Blood) live apart from `pbt/`.
- `mbt/typescript/` (`@tear/mbt`): the TypeScript declaration `test`, the process-host `driver`, `reply.*` builders for fake services, the `*.tear.tsx` AST splitter, and `cli.ts`, which `tear test` runs for `describe`, `host`, `driver` and `system-host`.
- `crates/tear-host/`, `hosts/typescript/`, `hosts/browser/`, `hosts/cloudflare/`, `hosts/swift/`, `hosts/kotlin/`, `hosts/blood/`: host-protocol helpers and platform adapters for Rust, TypeScript, the browser, Cloudflare, Swift, Kotlin and Blood (`hosts/kotlin`: `tear-host`, a pure JVM library, and `tear-host-android`, the Compose/instrumentation adapter built only when an Android SDK is present) ([the host protocol](web/book/src/content/docs/reference/host-protocol.mdx)). `hosts/blood` is a smaller helper, for one test over one app; the root `workspace.blood` lists it and the examples that use it. They're part of the test engine, not property testing.
- `examples/`: standalone reference hosts and tests (`counter`, `git-index`, `stream-race`, `ledger`, `llm-chat`, `retry-backoff`, `fiber-race`, `rare-path-ts`, `query-cache-ts`, `replica-push-ts`, `db-gates-ts` (needs MySQL), `mysql-host-ts` (needs an unmodified mysqld via TEAR_MYSQLD), the systems `two-host-race`, `two-host-race-effect`, `browser-chat`, `node-http-race`, `ws-race`, `seat-booking`, `shell-runner`, and the component `component-app`), excluded from the root Cargo workspace and found by `tear test`. Keep new examples standalone; don't add them to the root `Cargo.toml`.
- `web/book/`: the book, the only user documentation, with `web/book/scripts/check-docs.sh` checking its code and commands.
- `docs/`: internal docs only. `docs/architecture/` has the internal overview; `docs/plans/` has active plans, `STATUS.md`, `done/`, `unplanned/` and `reviews/`.

## Local checks before committing

```sh
# 1. Rust formatting, lints and portable tests
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test -p tear-mbt-core -p tear-protocol -p tear-host -p tear-run
cargo test -p tear-pbt-core -p tear-pbt -p tear-pbt-macros -p tear-pbt-ffi
# The engines and the wire do no I/O: they build for WebAssembly with no system interface
cargo build -p tear-pbt-core -p tear-mbt-core -p tear-protocol --target wasm32-unknown-unknown
# The WebAssembly module @anomaly/tear/pbt ships matches its sources (rebuild with: bun run --cwd pbt/typescript build:wasm).
# The build is pinned to Rust 1.98.1: rustup toolchain install 1.98.1 --profile minimal --target wasm32-unknown-unknown
bun run --cwd pbt/typescript build:wasm --check
# The static libraries TearPBT links match their sources (rebuild with: bun pbt/swift/scripts/build-core.ts; needs the
# 1.98.1 toolchain's Linux and Apple targets, cbindgen 0.29.4 and llvm-objcopy, see the script)
bun pbt/swift/scripts/build-core.ts --check

# 2. Cross-language property-testing conformance (Python, TypeScript, Rust, Swift), using this checkout's CLI
cargo run -q -p tear-cli -- pbt verify

# 3. TypeScript and Swift test suites
bun run typecheck:pbt-ts && bun run test:pbt-ts && bun run test:vitest && bun run test:jest
swift test -j 2 --package-path pbt/swift

# 4. Every standalone example and the book's checked code and commands
#    (examples/ledger drives the Rust, TypeScript, Swift, Kotlin and Blood hosts; the Blood tests
#    skip by themselves without `blood`, or with TEAR_SKIP_BLOOD_HOST=1; set TEAR_SKIP_SWIFT_HOST=1
#     only where Swift isn't installed, and TEAR_SKIP_KOTLIN_HOST=1 where Java or a Gradle cache isn't
#     available — a Gradle build that can't run offline skips the Kotlin tests by itself)
for manifest in examples/*/Cargo.toml; do
  cargo test --manifest-path "$manifest"
done
bash web/book/scripts/check-docs.sh

# 4b. Host helpers, the ledger hosts and TypeScript tests
bun run typecheck:host-ts && bun run test:host-ts && bun run test:ledger-ts
# The database gates example needs MySQL 8: TEAR_MYSQL_URL=mysql://root:tear@127.0.0.1:3306/tear
bun run typecheck:db-gates-ts && bun run test:db-gates-ts
# The MySQL proxy example needs mysqld 8.4.3+: TEAR_MYSQLD=~/mysql84/usr/sbin/mysqld
#   (set LD_LIBRARY_PATH=~/mysql84/lib for the Oracle tarball)
bun run typecheck:mysql-host-ts && bun run test:mysql-host-ts
swift test -j 2 --package-path hosts/swift
swift test -j 2 --package-path examples/ledger/hosts/swift
# The Kotlin helper's JUnit suite (needs a JDK 17+ and a warm Gradle cache; the Android module
# builds only with an Android SDK, so it is off here)
(cd hosts/kotlin && ./gradlew -Ptear.android=false check)
# The Blood helper's tests (needs blood 0.0.19)
blood check && blood test

# The test API and the TypeScript tests: the library's suite, and the examples through tear test
bun run typecheck:mbt-ts && bun run test:mbt-ts
bun run typecheck:rare-path-ts && bun run test:rare-path-ts
bun run typecheck:retry-backoff-ts && bun run typecheck:fiber-race-ts && bun run test:fiber-race-ts
cargo test -p tear-cli --test test_cmd --test tcp_listen --test init_host --test ts_examples --test system_runner
```

Every kept test example's planted bug is found, shrunk and replayed by `tear test`, and its fixed variant passes:

```sh
tear test examples/counter --plant-bug     # exit 1: the bug, shrunk
tear test examples/counter --fixed         # exit 0
tear test examples/two-host-race/chat.system.ts --plant-bug --schedule pct --runs 20
```

## Working and host rules

- **Branches:** commit directly to `dev`, the default branch. When several builders work in parallel, each may use a short-lived branch off `dev`, merged into `dev` with a real merge commit (never a squash). Pull with `--rebase` before pushing, and never force-push. `main` and `master` are left alone.
- **Commits:** small and focused, pushed with `push`. Commit bodies end with `User decisions:` bullets, listing only choices the user made.
- **No worker task boards or session logs in git.**
- **Shared host:** use `swift -j 2`; never use `pkill`, `killall` or `pgrep -f` (signal by exact PID only).
- **Safety:** no real external network calls, and no live credentials, in fixtures. Never mention the internal codename.
