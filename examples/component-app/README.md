# component-app

A small React 19 + Vite 7 notes app whose three components are each tested on their own by one
`*.tear.tsx` file. `src/` has no tear imports: the tests mount the real components in headless
Chromium, act on the page and read its DOM at quiet.

| File | What it is |
|---|---|
| `src/components/RichEditor.tsx` | Typing, undo/redo, a 300 ms debounced auto-save and a dirty indicator; planted bug `stale-dirty` |
| `src/components/AsyncSearchCombobox.tsx` | A 200 ms debounced `GET /api/search?q=...` with ArrowUp/ArrowDown/Enter; planted bug `stale-response` |
| `src/components/MultiStepModal.tsx` | A two-step validated dialog with Tab kept inside, Escape, and an optimistic `POST /api/submit`; planted bug `cancel-race` |
| `tests/editor.tear.tsx` | `test({ hosts: { ui: browser({...}) }, ... })` + `mount`; zero-config Bun.build, the dirty indicator is checked against the text and the saved text |
| `tests/combobox.tear.tsx` | The same shape with `services: ["search"]` and `build: "vite"`; the state remembers the searches sent and whose answer should show |
| `tests/modal.tear.tsx` | The same shape with `services: ["api"]` and `build: "vite"`; the state is the notes the page should show |
| `test/component-app.test.ts` | The declarations, the fixed runs twice, and each planted bug under the real `tear test` |

`browser()` only builds the host's description: importing a test file starts no page. `tear test`
builds the file and starts one browser host process, which mounts `mount(root, ctx)` with the
stand-in service URLs and the planted bug. The test's hooks read the page through the host's
snapshot and drive it through one `ui` host.

The choices read the real page: the editor offers undo when `canUndo` and a clock advance while the
save is dirty, the combobox offers the keys only when its list is showing and delivers each open
search call, and the modal offers the buttons and keys the dialog currently shows. The test's
optional `state` is kept only where it is the oracle: the combobox needs the last search sent to
know which answer should win, and the modal needs the notes (and the cancelled submit's call) to
know that a cancelled note must not come back. `act` records each send and service reply; `reply`
runs after quiet, so the combobox remembers the search a UI action opened and the modal reads the
row a submit click added. Both may update the state; `check` only reads it.

- **`stale-dirty`:** undo/redo moves the history but, in the buggy build, forgets to update the
  dirty flag and the pending save, so the page can show "Unsaved" (or save the wrong text) after
  the text is back to what was saved. The fixed build re-arms the save; the check asserts
  `dirty === (text !== saved)` on every step.
- **`stale-response`:** a search reply is applied even when a newer search is already out, so an
  older answer can replace a newer list. The fixed component compares the reply's id with the
  newest search; the check asserts the list and `data-query` match the newest answer that arrived
  from the newest search sent.
- **`cancel-race`:** cancelling while a submit is in flight removes the optimistic row, but the
  buggy build still lets the late answer add the note. The fixed build forgets the request; the
  check asserts the page's list is exactly the notes the test expects, so a cancelled note may not
  reappear.

```sh
bun run typecheck
bun run build                                  # the Vite demo app
bun test                                       # the declarations and the real tear tests (TEAR_BIN)
bun run test:tear                              # the fixed components, 100 runs each, the same twice
tear test tests/editor.tear.tsx --plant-bug --runs 20
tear test tests/editor.tear.tsx --runs 100 --twice
tear test tests/combobox.tear.tsx --plant-bug --runs 20
tear test tests/combobox.tear.tsx --runs 100 --twice
tear test tests/modal.tear.tsx --plant-bug --runs 200
tear test tests/modal.tear.tsx --runs 100 --twice
```

Each planted bug is found, shrunk to the shortest sequence (the modal's to open, title, next,
owner, submit, cancel and the late answer) and its printed `--replay` command reproduces it; the
fixed components pass, and `--twice` repeats the same exchanges. `bun test` finds a `tear` at
`TEAR_BIN`, `target/release/tear` or `target/debug/tear`, and skips the real runs without one.
