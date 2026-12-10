# shell-runner

A plain job runner whose subprocesses run through tear's switch: `js({ spawn: "shell" })` turns
`Bun.spawn` and `node:child_process` `spawn` and `execFile` into `POST http://shell.tear.test/spawn`
requests to a fake `shell` service the test answers. No real process ever starts. `app/` has no
tear imports.

| File | What it is |
|---|---|
| `app/runner.ts` | Runs build jobs with `Bun.spawn` (reading its streams) and test jobs with `child_process.spawn` (`data` events) into each job's log; cancels with `kill("SIGTERM")`; a 30 s timeout per job (`setTimeout`); the version with `promisify(execFile)`. Planted bug `leaked-timeout` |
| `hosts/runner.ts` | `js({ spawn: "shell", … })`: the app's actions and the runner's snapshot |
| `runner.system.ts` | The test: `test({ hosts: { runner }, links: { runner: ["shell"] }, services: ["shell"], horizonMs: 0 })`; `choices` read the runner's snapshot and the shell calls it has open, and each answer is addressed to its call id; `act` sends to the host or answers a call; `reply` checks the host's answer and keeps each job's outcome; `check` catches a finished job changing its mind |
| `test/shell-runner.test.ts` | The test's own hooks in process, the runner host behind its dispatcher, then the real `tear test`: the fixed runner, the planted bug found, shrunk and replayed, and the spawn refused without the link (`test/unlinked.system.ts`) |

**The bug.** Every job arms a 30 s timeout that kills it with `SIGTERM` and marks it timed out.
The fixed runner clears it when the job ends; the buggy one forgets, so 30 s after a job that
already finished, the timeout still fires and the job shows as timed out. Each `act` locks in
what the quiet before it showed, so `check` fails when a succeeded job turns timed out.

`horizonMs: 0` keeps the clock still at quiet: time moves only when the test chooses
`env/advance`, so it knows exactly when every job's timeout is due.

```sh
bun run typecheck
bun test                                    # in process, then the real tear test if one is found
tear test runner.system.ts --plant-bug --seed 2
#   failed: assert:job-j1-status (assert)
#     check: expected 'succeeded', observed 'timed-out'
#     runner/run {"runner":{"kind":"run","job":"build"}}
#     shell {"shell":{"call":"shell#1","part":{…}}}
#     env/advance {"env":{"kind":"advance","by":{"ms":30000}}}
tear test runner.system.ts --runs 200 --twice   # the fixed runner, the same twice
```

Like `ws-race`, the example is a root workspace: `bun install` at the repository root links
`@anomaly/tear` (`workspace:*`).
