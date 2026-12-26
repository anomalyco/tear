# TearHost for Blood

`hosts/blood` is the [Blood](https://github.com/anomalyco/blood) helper for tear's JSON-lines host protocol ([the host protocol](../../web/book/src/content/docs/reference/host-protocol.mdx)). It lets a Blood app be driven by `tear test`: tear picks the steps, shrinks failures and replays them, and this package answers it.

It is a small host. One test object drives one app inside the host process. [What it doesn't do](#not-supported) is listed below.

## Requirements

- Blood 0.0.19 (`#5e13f0cd`). Blood is pre-alpha and doesn't keep backward compatibility, so other versions may not build this package.
- Linux. It hasn't been tried anywhere else.
- A `tear` built from the same checkout.

## Install

The package is named `tear`. In a package outside this repository, depend on it through git, at a revision that has it:

```blood
Package {
    name: "counter"
    src: "."
    entry: "counter.main"
    ffi: Ffi { symbols: ["unsetenv"] }
    deps: [Dep { name: "tear", source: .Git { url: "https://github.com/anomalyco/tear", branch: "dev", path: "hosts/blood" }, allow_ffi: true, caps: [.Env, .Stdio, .Net] }]
}
```

Then run `blood pkg lock`, which a build needs after a git dependency is added.

Blood gives an external package no access by default. `caps` is what the helper needs to reach tear; add `.Scheduler` if your test uses `tear.parallel_round`. The `ffi` line and `allow_ffi` are for the one C function the helper calls, `unsetenv`, which keeps the app's child processes from seeing tear's channel variables.

Inside this repository, the root `workspace.blood` lists the package and its users, which depend on it by path.

## Minimal example

Put this in `counter.blood`, beside that `package.blood` (and run `blood pkg lock`):

```blood
namespace counter;

layer CounterTest: tear.Test {
    let count: std.sync.Mutex<u64> = std.sync.Mutex.new<u64>(zero())

    fn info() -> tear.Info {
        tear.Info { id: "counter", description: "adds to a counter", max_steps: 10, bug: .None, host: "counter" }
    }
    fn open(ctx: tear.Ctx) fails { tear.Failure } {
        count.with({ mut c => { c = 0 } })
    }
    fn choices() -> Vec<tear.Choice> fails { tear.Failure } { [tear.Choice.generated("add", tear.g.int(1, 9))] }
    fn act(mut w: tear.World, action: str) -> str fails { tear.Failure } {
        let n: u64 = tear.decode(action)?
        let now = count.with({ mut c => {
            c += n
            c
        } })
        std.json.encode(now)
    }
    fn check(w: tear.World) fails { tear.Failure } {
        if count.with({ mut c => c }) > 40 { fail tear.Failure.assert("small", "the count is over 40") }
    }
}

fn zero() -> u64 { 0 }

fn main() -> u8 needs { std.sys.Env, std.sys.Stdio, std.sys.Net, std.sys.Unix, std.os.Libc } {
    provide { tear.Sys, CounterTest } { tear.serve() }
}
```

```sh
blood build counter.main -o build/counter
tear test --host ./build/counter --runs 100   # fails on purpose: assert:small
```

A test is a layer of the `tear.Test` service. Its `let` holds the state of one trial: the app, and whatever the test remembers about it.

- `info`, `open`, `choices` and `act` are required. `round`, `reply`, `check`, `snapshot`, `state` and `close` are optional.
- **One process serves every trial**, and the layer lives as long as the process, so `open` must reset everything the last trial left. `close` runs after every trial that `open` began, even a failed one, and when tear hangs up.
- **Values cross as JSON text.** `tear.decode` reads an action and `std.json.encode` writes replies, snapshots and state.
- **Failures.** `fail tear.Failure.assert(name, message)`, `tear.Failure.mismatch(name, expected, observed)` and `tear.Failure.known_bug(name)` are reported as structured assertion failures. `tear.expect_eq(name, observed, expected)` compares two values as JSON and refuses a `null` on either side, because Blood writes NaN and infinity as `null`.
- **Traps.** A Blood trap (an index out of range, say) ends the host process. Tear reports `error:act` with `host exited with exit status: 101 before replying`, and the trap message appears under `host output`.
- **Events and choices.** `w.emit(name, data)` records a history entry. `tear.g.*` builds generator descriptions, and `.weight(n)` weights a choice.

## Rounds

A test whose `info` sets `concurrency: .Some(n)`, with `n` at least 2, may get several actions in one step. They reach `round` instead of `act`, and `w.acts` in `reply` says how many the step had. The default `round` runs them one at a time through `act`, which finds no races. `tear.parallel_round` runs them as separate tasks:

```blood
    fn round(mut w: tear.World, actions: Vec<str>) -> Vec<str> fails { tear.Failure } {
        tear.parallel_round(actions, { a => try { answer(app, a)? } })?
    }
```

Here `answer` is the app's own function from an action to its reply. The layer declares `needs { std.tasks.Tasks }`, and `main` provides `std.tasks.PoolTasks` beside the test, so the tasks run on real threads. [The ledger example](../../examples/ledger/hosts/blood) is a complete one.

- Replies come back in the order of the actions. Every action finishes even if one fails, and the first failure in that order is reported for the whole round.
- The closure runs on other threads. What it captures must be shareable between them (a `std.sync.Mutex`, an atomic or plain values), and it can't touch `World`: collect events in the app and emit them after `parallel_round` returns.
- Hold a lock for each read or write, not for the whole action, or the actions can't overlap and no race can show.
- Threads don't run in a fixed order. A race that depends on timing may not fail every time, and a replay of it may pass.

## Channel

`tear.serve` picks the channel from the environment: the descriptors in `TEAR_CHANNEL_FDS`, else a loopback address in `TEAR_CHANNEL_ADDR`, else a socket path or loopback address in `TEAR_SOCKET` (with `TEAR_SOCKET_TOKEN` in the hello), else stdin and stdout for driving it by hand. It removes those variables and marks inherited descriptors close-on-exec, so an app's child processes don't get the channel. On the descriptor channel, the app's own stdout stays free for logs.

## Not supported

Tear gets a protocol error naming each of these:

- eviction (`evict`)
- delivering messages to the app (`turn` with `deliver`)
- stand-in services, their URLs and their calls
- several hosts or nodes, and drivers

Also missing, compared with the Rust and Swift helpers:

- more than one test in a host
- commands from the test: there is no `send`, service reply or environment change, so the test calls the app itself
- process hosts and hosts composed by name
- a scheduler: `schedules` is ignored, as the protocol allows, apart from a round's size, so a replay can't make threads run in the same order again
- a virtual clock or app timers: a `turn` for timers is answered and does nothing, and `settle` doesn't wait for background work
- starting and stopping servers or other child processes for the app
- `verify` labels
- `tear init` and `tear doctor` support

## Build and test

From the repository root:

```sh
blood check
blood test
```

The Rust suite [`examples/ledger/tests/blood_host.rs`](../../examples/ledger/tests/blood_host.rs) runs the ledger host through the real `tear`.
