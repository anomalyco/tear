# Done: deterministic systems, Rings 0–2, and DST runners (Nov–Dec 2026)

*Status: **done** on `dev`. Supersedes the 23 Nov 2026 `deterministic-systems.md` design plan.*

## Goal

Make tear a cross-platform determinism engine for multi-node systems (servers, clients, Workers, Durable Objects, browsers, UI components) driven by one model, with tear controlling every network message, clock read, RNG draw, and scheduling decision across Linux, macOS, and Windows—replaying failures from `tpbt1_` tokens and compiling them into standalone Vitest, Jest, or Bun tests.

## What was delivered

- **Multi-node engine (`crates/tear-mbt-core/src/system/`) and host protocol v2 (`crates/tear-protocol`):**
  I/O-free `SystemRun` state machine, per-connection message switch (`fabric.rs`), static and
  dynamic nodes, link cuts/holds, global virtual clock `T` with quiet-horizon advances,
  engine-side fake services, keyed idle snapshots, merged temporal histories, and coarse-to-fine
  shrinking across actions and `switch` / `platform:<node>` / `runtime:<node>` streams. Single-node
  and multi-node hosts share protocol v2; v1 was removed.
- **Native OS determinism (`crates/tear-det`, `tear det`):** Rings 0–2 ([DETERMINISM.md](../../../DETERMINISM.md)) with `TearShm` shared memory, embedded C/Objective-C/C++ preload shims on Linux, macOS and Windows (Detours), portable `libm`, `sqlite3_tearsqlite_init`, virtual child PIDs, and OS network/filesystem sandboxing.
- **Platform and runtime adapters (`hosts/typescript`, `hosts/cloudflare`, `hosts/browser`):**
  - `@tear/host`: `PlatformAdapter` / `RuntimeAdapter` contract (`serveSystem`), shared hook table and escape detection (`unhooked-time`, `unhooked-traffic`), `js()` (Bun and Node.js HTTP/HTTPS/WebSocket/spawn), `builtins()`, and layer-based `effect()` / `effectHost()`.
  - `@anomaly/tear-cloudflare`: Workers and Durable Objects (input/output gates, `bun:sqlite` storage, alarms, eviction, KV, D1, Queues, hibernating WebSockets), verified against real `workerd` in `examples/cloudflare-probes`.
  - `@anomaly/tear-browser`: headless Chromium pages, subframes, popups, Web Workers and SharedWorkers on virtual time, seeded RNG and switch-routed networking (`examples/browser-chat`), plus Vite component testing (`examples/component-app`, `.tear-deps` cache).
- **Recording, replay viewer, pinning, export, and DST runners:**
  - `tear test --record <DIR>` and the image-first `tear view` player (`--info`, `--video`).
  - `runners/vitest`, `runners/jest`, and `runners/bun`: deterministic test pools and runners for Bun/Node/Vitest/Jest suites.
  - `tear pin` (`tear.pins.json`) and `tear export` (`--pins`, single-host, multi-host `openSystem`/`ReplaySwitch`, and `openComponent`) compiling `tpbt1_` tokens into standalone Vitest, Jest, or Bun regression tests.
  - `npm/`: prebuilt `@anomaly/tear` / `@anomaly/tear-cli-*` platform packages with embedded Ring-1 shims.
- **Examples and book:** `two-host-race`, `two-host-race-effect`, `ws-race`, `seat-booking`, `node-http-race`, `shell-runner`, `browser-chat`, `component-app`, `cloudflare-probes`, and the book's deterministic-systems chapters (`mbt/{systems,adapters,cloudflare,browser,components,dst-runners}.mdx`).
