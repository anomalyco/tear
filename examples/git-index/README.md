# git-index: a git staging index as a Rust test host

A test that drives the real `git` CLI against an isolated repository. Each trial opens a fresh
`TempDir`, writes `note.txt`, runs `git init` and stages the file, so no trial can see another.

`--plant-bug` turns on `same-size-stage`: `Stage` skips `git add` when the file's byte length
equals the length it last staged, so an edit of the same size never reaches the index.

## The app

`GitIndex` wraps one repository and runs every operation as a real `git` subprocess with a
clean environment (`GIT_CONFIG_NOSYSTEM=1`, `HOME` inside the temporary directory).

- **`Edit { text }`:** writes the working tree file.
- **`Stage`:** `git add -- note.txt`, unless the planted bug skips it.
- **`CheckoutIndex`:** `git checkout -- note.txt`, restoring the working tree from the index.
- **`Inspect`:** replies with the index content (`git show :note.txt`) and the working file.

## The test (`GitTest`)

- **choices** read the real repository: `edit` (a generated short text), `Inspect`, and, while
  the index and the working tree disagree, `Stage` and `CheckoutIndex`.
- **act** performs the action and updates the oracle (`GitIndexState`: the staged and working
  contents). `Inspect` asserts its reply against the oracle.
- **check** runs at quiet after open and every step: `git show :note.txt` must equal the oracle's
  staged text, the working file its working text, and no `.git/index.lock` may be left behind.
- **observe** reports `{ staged, working }` to recordings and the viewer.

The oracle is what catches the planted bug: after an edit of the same size as the last staged
one, `Stage` leaves the index at the old text. tear shrinks it to `Edit { text: "beta" }, Stage`
and the printed token replays it.

## Running

```sh
cargo test --manifest-path examples/git-index/Cargo.toml   # the test's own unit tests
tear test examples/git-index --runs 100                    # the fixed app: passes
tear test examples/git-index --plant-bug --runs 100        # found, shrunk and replayed
```

`--plant-bug` plants the declared bug; `--bug-name same-size-stage` names it explicitly. The
replay command tear prints reruns the shrunk failure and exits 1.
