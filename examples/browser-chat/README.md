# browser-chat

A planted race in a real web page, run as a deterministic two-node system: the page runs in
headless Chromium under `@anomaly/tear-browser`'s `browser()` platform, the chat server is a plain Bun
server under `js()` and `builtins()`. `app/` has no tear imports.

| File | What it is |
|---|---|
| `app/server.ts` | `Bun.serve`: `GET /events` (server-sent events: every message posted), `POST /messages` |
| `app/web/` | The page: `index.html`, `app.js` (`EventSource`, `fetch`, `setTimeout`, `Math.random`), `style.css`; planted bug `sse-duplicate` |
| `hosts/server.ts` | `js({ main })` |
| `hosts/web.ts` | `browser({ dir, url, act, observe })`: types into the page and clicks Send; reads the list |
| `chat.system.ts` | `test({ hosts, links, ... })`: says `hi` or `yo`, then checks both nodes at quiet |
| `wait-async.system.ts` | A second, one-page test: a worker polls with `Atomics.waitAsync` and a 50 ms timeout until the page notifies it; planted bug `wrong-cell` |
| `test/browser-chat.test.ts` | The real `tear test`: pass `--twice`, the race found, shrunk and replayed, `--record` and `tear view`; the polling test passes and its bug is found |

The test's optional state is the messages said, once each: `reply` appends each say when the
page answers it, and `check` compares it with the bare snapshots both nodes report at quiet
(the page's connection, messages and pending posts, and the server's stored messages). It also
asserts the say's reply in `reply`. No shadow page or server is modelled: the real page and the
real server are read.

**The race.** A message reaches the page two ways, both carrying the id the server gave it: in
the response to the page's own `POST /messages`, and as the room's server-sent event. The server
publishes the event before it answers, but they travel on different connections, so either can
arrive first. The buggy page adds the message from the response without checking whether its
event already arrived: when the switch delivers the event first, the message shows twice. The fix
adds a message only if its id isn't shown yet.

```sh
bun run typecheck
bun test                                                   # needs a tear (TEAR_BIN, target/, or PATH)
bun run test:tear                                          # the fixed app, 200 runs, the same exchanges twice
tear test chat.system.ts --schedule pct --runs 4 --twice   # the fixed app, the same exchanges twice
tear test chat.system.ts --plant-bug --schedule pct --runs 20
#   failed: assert:web-messages (assert)
#     check: expected [ 'hi' ], observed [ 'hi', 'hi' ]
#     expected: ["hi"]
#     observed: ["hi","hi"]
#     web/say {"web":{"kind":"say","text":"hi"}}   [switch 1]
#        state: {"said":["hi"]}
tear test chat.system.ts --plant-bug --schedule pct --runs 20 --record rec
tear view rec --video chat.mp4                             # the page's screenshots, as a video
tear test wait-async.system.ts --fixed --runs 3 --twice    # the worker wakes at +120 ms, the same twice
tear test wait-async.system.ts --plant-bug                 # the wrong cell is notified, so it keeps timing out
```

The failure shrinks to one step and one switch decision (the event before the POST's response),
and the replay command it prints reruns that one-step case. `--plant-bug` plants the test's
declared `bug` (`sse-duplicate`); `--fixed` runs the app without it.

The page's host process runs one headless Chromium (Playwright's `chromium-headless-shell`,
already installed under `~/.cache/ms-playwright`), reused by every trial in a fresh browser
context and closed when tear stops the host.
