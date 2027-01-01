# Determinism

How `tear` decides **where** to make any API, runtime behavior, or contributor PR deterministic: **natively around/below the process (Rings 0–2)** vs. **patched inside the host (Ring 3)**.

Read this alongside [PRINCIPLES.md](PRINCIPLES.md) before proposing or reviewing any determinism change.

---

## 1. The Four Layers (Rings 0–3)

From the outside (the OS around the process) to the inside (code running alongside the app). Lower means closer to the OS and covers more APIs automatically without per-API monkey-patching.

- **Rings 0–2 (Native)** run *around* or *below* the runtime before app code executes. They own **ambient physics**—giving every API and language one consistent, repeatable world driven by shared state (`TEAR_SHM`: virtual clock `T`, seed `S`, identity, network jail).
- **Ring 3 (In-Host)** runs *inside* the runtime alongside app code. It owns **active control, causal semantics, and proven engine walls**—where `tear` needs to reorder races (`--schedule`), inject structured faults, know turn boundaries, or work around internals the OS never sees.

| Layer | Ring | When & where it runs | What it does | Examples |
|---|---|---|---|---|
| **OS Sandbox & Launch Env** | **Ring 0** | **Before** the process starts (configured by `tear-run`) | Kernel isolation, namespaces, sandbox policies, and env vars so the app never sees the real machine. | • **Linux:** `unshare` (net/mount/PID/UTS/user namespaces), canonical `/tear/{data,src}` mounts, ASLR off (`ADDR_NO_RANDOMIZE`), `PR_SET_TSC`<br>• **macOS:** Seatbelt (`sandbox_init` denying non-loopback network)<br>• **Windows:** Job Object, zero-admin AppContainer / Firewall<br>• **All OS:** `TZ=UTC`, `LC_ALL=C`, `OPENSSL_ia32cap=0:0` |
| **In-Process Native Shim** | **Ring 1** | **Loaded at process startup**, below the runtime (C shared library injected before `main()`) | Intercepts OS/libc/Win32 calls and reads `TEAR_SHM` (a shared 4 KB page holding virtual clock `T`, seed `S`, and virtual PIDs). Runs faster than real syscalls. | • **Linux:** `libtear_det.so` (`LD_PRELOAD` + `[vdso]` patch + `SECCOMP_RET_TRAP` + `LD_AUDIT`)<br>• **macOS:** `libtear_det.dylib` (`DYLD_INSERT_LIBRARIES` + `RAND_set_rand_method` + ObjC swizzle)<br>• **Windows:** `tear_det.dll` (Detours inline hooks + `G_OSSL`)<br>• Covers clocks, entropy, `stat`/`readdir`/`mkdtemp`, C SQLite, portable `libm`, threadpool serialization, native sockets & timers |
| **Stock Engine Flags & Browser Compositor** | **Ring 2** | **CLI flags / built-in knobs** passed to unmodified stock runtimes | Built-in determinism controls already shipped by V8, JavaScriptCore, Swift, Chromium, and `ffmpeg`—zero patching required. | • **Node:** `--predictable --predictable-gc-schedule --random-seed=S --hash-seed=S`, `UV_THREADPOOL_SIZE=1`<br>• **Bun:** `BUN_JSC_forceWeakRandomSeed=1`, single-thread JIT/GC, GC timer off<br>• **Swift:** `SWIFT_DETERMINISTIC_HASHING=1`<br>• **Browser:** `chrome-headless-shell` + CDP `VirtualTimePolicy` + `BeginFrame` + SwiftShader + `ffmpeg -threads 1 -bitexact` |
| **In-Host Patching & Control** | **Ring 3** | **Inside the runtime** (`hosts/typescript`, `hosts/browser`, `hosts/cloudflare`, or Rust/Swift host SDKs) | Monkey-patches and host adapters in the app's own language. Used **only** for active control/exploration and proven Gate-3 engine walls. | • **Control:** `--schedule` choice points (`EffectHostScheduler`, `AsyncBoundaryScheduler`, DO gates), in-band network switch, JS timer queue (`.unref()`), turn quiescence, escape-watch JS stack traces<br>• **Proven engine walls:** `memoryUsage().heapUsed`, `WeakRef`, `fs.watch`, Browser `TimeClamper` / BoringSSL `rdrand` / iframe `DetWorker` |

**Limit: statically linked programs on Linux.** Ring 1 gets into a process through the dynamic loader, so it can't load into a statically linked program (Go tools, `esbuild`, `busybox`, a static musl build). tear refuses those (Gate 4 below): `tear det exec` won't start one, and a process running under the shim gets `ENOTSUP` from `execve`, each with a message that names the program. The second check is part of the shim's seccomp trap, so where that trap can't be installed, as under Docker's default seccomp profile, such a child still runs on the real clock.

---

## 2. Core Principle: Physics Below, Control & Semantics Inside

1. **Ambient physics belongs natively below the process.** The virtual clock `T` must advance in lockstep across every API and language (`Date.now()`, `Intl`, `Temporal`, `performance.now()`, `fs.stat.mtime`, SQLite `datetime('now')`, native Rust/Swift clocks). Patching physics one JS API at a time leaks around every sibling API and native library.
2. **Active control belongs inside the host.** Whenever `tear` needs to explore races (`--schedule`), hold/cut/inject protocol faults, separate multiple logical nodes inside one process, respect `.unref()`, detect turn quiescence, or print source-mapped JS call sites on escapes, an OS shim alone is not enough—control lives in Ring 3.

---

## 3. The 5-Gate Decision Tree

To decide where any nondeterministic API, bug, or PR (**API `X`**) belongs, walk these 5 gates **in order** and stop at the first gate that matches:

```text
Any nondeterministic API, bug, or contributor PR ("API X")
 │
 ├─► GATE 1 · CONTROL & EXPLORATION
 │   Does tear need to REORDER races (--schedule), HOLD/CUT/INJECT
 │   protocol faults, separate multiple nodes in 1 PID, respect .unref()
 │   or turn quiescence, or capture JS call-site stack traces on X?
 │     YES ──► RING 3 (In-Host Patch / SDK)
 │             + pair with Ring-0/1 backstop if bypassable
 │     NO  ──► continue
 │
 ├─► GATE 2 · NATIVE PHYSICS (Default for Clock, Seed & Repeatability)
 │   Does X only need repeatability or lockstep stepping with virtual
 │   clock T / seed S / canonical identity, AND does X cross an OS
 │   syscall or C library boundary ON EVERY INVOCATION (or is the host
 │   strictly 1-node cold-per-trial with no watch-mode requirement)?
 │     YES ──► PUSH AS LOW AS POSSIBLE:
 │             Ring 0 (OS Sandbox) -> Ring 1 (Native Shim)
 │             -> Ring 2 (Engine Flags / Browser CDP).
 │             DO NOT monkey-patch X in JS.
 │     NO  ──► continue
 │
 ├─► GATE 3 · PROVEN ENGINE / C++ WALL (Strictly Guarded Exception)
 │   Does empirical evidence prove X hits one of the 4 walls below
 │   (0 syscalls, un-trappable hardware/C++ internals, cached user-space
 │   state across nodes, or async kernel coalescing)?
 │     YES ──► MINIMAL RING 3 SHIM (empirical proof required in PR)
 │     NO  ──► continue
 │
 ├─► GATE 4 · VIRTUALIZE OR REFUSE LOUDLY (Never Silently Leak)
 │   Does X involve true unscheduled OS-thread concurrency (SharedArrayBuffer
 │   + blocking Atomics.wait) or unvirtualizable hardware (WebRTC, WebGPU,
 │   live AudioContext, inspector, raw FFI)?
 │     • Cleanly virtualizable without breaking app semantics?
 │       YES ──► RING 3 VIRTUALIZATION (e.g. Browser iframe DetWorker,
 │               Atomics.waitAsync)
 │       NO  ──► REFUSE EXPLICITLY (structured escape failure w/ call site)
 │
 └─► GATE 5 · CROSS-PLATFORM HONESTY
     Bar: 100% same-OS, same-engine determinism (Linux, macOS, Windows,
     Browser). Cross-OS font/pixel/ULP parity is NOT required.
     Every PR must state how X is handled across all 4 targets.
```

---

### Deep Dive on Gate 3: The 4 Proven Engine / C++ Walls

Gate 2 is the default rule (*never monkey-patch ambient physics in JS*). **Gate 3 is the strictly guarded escape hatch** for when Gate 2 physically cannot reach `X`. Without a strict bar here, contributors take shortcuts in JS and slowly rebuild a brittle per-API patch layer.

Gate 3 opens **only** when a PR provides empirical proof (syscall trace, disassembly, or a minimal repro under Rings 0–2) of one of these **4 concrete walls**:

1. **Zero-syscall engine internals** — The runtime computes the result purely in its own RAM and never makes an OS call, so Ring 1 has nothing to intercept.
   - *Examples:* `process.memoryUsage().heapUsed` / `heapTotal` (V8/JSC internal heap structs), `WeakRef` / `FinalizationRegistry` (internal GC heuristics).
2. **Un-trappable hardware instructions or C++ internals inside the runtime** — The runtime bypasses OS APIs via raw CPU instructions or adds internal C++ jitter/limitations.
   - *Examples:*
     - **Chromium BoringSSL `rdrand`:** `chrome-headless-shell` executes raw `rdrand` instructions and races internal Mojo threads, bypassing `getrandom`/`[vdso]`/`/dev/urandom`.
     - **Blink C++ `TimeClamper`:** Even with CDP VirtualTime frozen, Blink adds random ±0.1 ms Spectre jitter in C++ before returning `performance.now()` and ticking CSS `@keyframes`.
     - **macOS Chromium `BeginFrameControl`:** Chromium on macOS rejects `HeadlessExperimental.beginFrame` as unsupported.
3. **Process-once seeding / user-space state cached across logical boundaries** — A runtime or C library crosses the OS/flag boundary *once* at startup to seed an in-memory cache or PRNG, then serves all later calls from RAM with zero syscalls (breaking per-node slot swaps, warm multi-trial `--seed` replay, and C-level watch counters).
   - *Examples:* OpenSSL/BoringSSL user-space CTR-DRBG and V8/JSC `--random-seed` across warm trials; SQLite's internal `sqlite3Prng` across multi-DO `TEAR_SHM` seed swaps (solved cleanly via a tiny C SQLite extension `sqlite3_tearsqlite_init` reading `TEAR_SHM` per call).
4. **Asynchronous kernel coalescing** — The OS sees the operations, but the kernel merges or splits events on real-time scheduling boundaries before delivering them to user space.
   - *Example:* `fs.watch` (`inotify` / `FSEvents` / `ReadDirectoryChangesW`), where two rapid writes may arrive as 1 merged event on Run 1 and 2 separate events on Run 2.

**How maintainers apply Gate 3 in PR review:**
- If a PR patches a physics API in JS without proving one of these 4 walls (for example patching `Intl`, `Temporal`, `File.lastModified`, or `os.uptime` in JS), **redirect the PR to Gate 2 (Rings 0–2)**.
- If it *does* prove a Gate-3 wall, accept the **smallest possible Ring-3 shim** with an inline comment naming the exact wall—so if the runtime fixes it upstream, we know we can delete the shim.

---

## 4. Quick Comparison Matrix: Native (Rings 0–2) vs. In-Host (Ring 3)

| Property of API `X` | Put in **Native (Rings 0–2)** | Put in **In-Host (Ring 3)** |
|---|---|---|
| **Clock reading** (`Date`, `Intl`, `Temporal`, `performance.now`, `stat.mtime`, SQLite `now`) | **YES** — single source of truth in `TEAR_SHM->realtime_ns` advances every API & language together *(Note: C-level watch counters must inspect main-thread `CLOCK_REALTIME` only, never `CLOCK_MONOTONIC`, which V8/JSC synchronous GC tracers read on the main thread)* | Only for proven Gate-3 bugs (Blink `TimeClamper`) or watch-mode JS stack traces |
| **Entropy / PRNG / Crypto / Hash seeds** | **YES** — OS hooks + `OPENSSL_ia32cap=0:0` + engine flags cover JS, `node:vm`, SQLite, Rust, Swift | Only where hardware `rdrand` bypasses OS (Browser BoringSSL) or user-space PRNG caches across nodes |
| **Active race exploration (`--schedule`)** | No — Ring 1 gives *one* repeatable order, not arbitrary schedule choices | **YES** — `EffectHostScheduler`, `AsyncBoundaryScheduler`, DO gates, switch |
| **Timers & `.unref()` / multi-node `evict`** | Native hosts (Rust/Swift `TEAR_SHM->next_timer_ns`) & Browser (CDP `VirtualTime`) | **YES** for Node/Bun/CF (OS loops cannot see JS `.unref()` or per-node `evict`) |
| **Network fault injection & SSE chunks** | Ring-0 egress jail (zero leaks) + Ring-1 socket switch for Rust/Swift/C | **YES** for JS/Browser in-band switch (zero TLS pain, exact SSE chunks, multi-node DOs) |
| **Filesystem metadata, dir sort, `ENOSPC`/`EIO`** | **YES** — covers JS `fs` AND C SQLite WAL recovery identically | Only `fs.watch` (kernel `inotify` coalesces) and `AsyncBoundaryScheduler` ordering |
| **Zero-syscall engine internals** (`heapUsed`, `WeakRef`, `process.exit`) | Impossible — OS never sees them | **YES** — minimal Gate-3 guard/virtualization |
| **Unvirtualizable escapes** (`RTCPeerConnection`, `Atomics.wait`, `_kill`) | Ring-0 jail catches network/process escapes | **YES** — explicit Gate-4 refusal with JS stack trace |

---

## 5. The 5 PR Evaluation Tests

Every PR that makes an API deterministic—or proposes moving an API between Native and In-Host—is evaluated against these 5 tests:

1. **The Sibling-Bypass Test (*"Are you patching too high?"*)**
   - Can an app reach the same nondeterminism via a sibling API (`Intl` no-arg, `Temporal.Now`, `Date.prototype.constructor`, `node:vm`, `bun:sqlite`, `node:timers`, `Bun.fetch`, native addon)?
   - *Rule:* If a JS patch plugs only one API for an OS/C physics leak, reject the JS patch and fix it in Rings 0–2. Regex source-text rewriting (e.g. rewriting `Bun.fetch` in an `onLoad` hook) is also rejected—it misses destructuring/computed/named imports, corrupts string literals, and breaks CommonJS exports.
2. **The Control-Justification Test (*"Why does Ring 3 earn its keep?"*)**
   - Every Ring-3 addition must cite one exact justification: **(a)** `--schedule` interleaving or fault injection, **(b)** causal semantics (`.unref()`, quiescence, multi-node `evict`, watch stack trace), **(c)** one of the 4 empirically proven Gate-3 walls, or **(d)** explicit Gate-4 refusal.
   - *Rule:* No Ring-3 code without (a)–(d) and proof that Rings 0–2 cannot cover it.
3. **The Unified Clock & Seed Test**
   - When `env.advance(+1h)` runs, do `Date.now()`, `performance.now()`, `Intl`, `fs.stat.mtime`, SQLite `datetime('now')`, and Browser animations all move by `+3,600,000 ms` in lockstep from `TEAR_SHM`? When seed `S` changes, does `X` change deterministically?
   - *Rule:* Never introduce a disconnected second virtual clock or ad-hoc PRNG that can drift from `TEAR_SHM`.
4. **The Planted-Bug & No-Silent-Leak Test**
   - Does the PR ship a planted nondeterminism or race test that **fails without the fix** and passes `--twice` with 0 diffs on the target OS(es)? And if `X` hits a real OS/hardware wall, does `tear` fail loudly or document it explicitly in the platform limits list?
   - *Rule:* Silent leaks are never accepted.
5. **The Cross-Ring Deadlock & Starvation Test**
   - Does restricting clocks, threadpools, futexes, or networking in Rings 0–2 deadlock, starve, or spin Ring-3 host code or runtime helper threads (e.g. host IPC reads sharing a 1-thread worker pool, `FUTEX_WAIT_BITSET` virtual `abstime` spins, `CLONE_NEWNET` blocking TCP CDP, or two schedulers waiting on each other)?
   - *Rule:* Every Ring 0–2 restriction must be tested end-to-end with open host IPC channels, idle waits >1.2 s, and worker-pool `fs`/`crypto` calls inside `act`.
