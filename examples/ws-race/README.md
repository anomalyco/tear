# ws-race

A planted WebSocket race in a plain Bun chat room, run as a deterministic two-node system under
the `js()` platform and `builtins()` runtime. `app/` has no tear imports.

| File | What it is |
|---|---|
| `app/server.ts` | `Bun.serve`: `GET /ws` (a WebSocket: presence updates and chat), `POST /join`, `POST /leave`; a lobby bot that follows the first person in and the last one out |
| `app/client.ts` | `new WebSocket(…)` + `fetch`; planted bug `ws-stale-presence` |
| `hosts/client.ts` | `js({ … })`: the client's actions (`join`, `leave`, `say`) and the view the test reads |
| `hosts/server.ts` | `js({ … })`: the room's snapshot |
| `room.system.ts` | `test({ hosts, links, choices, reply, check })`: the test reads the client's view for choices, expects each send's acknowledgement, and holds the client and the room to the same presence and chat at quiet |
| `test/ws-race.test.ts` | Both orders of the race in process, then the real `tear test` |

The test's hosts are the two `js()` hosts and its link lets the client reach the room. `choices` reads
the client's real view, `reply` holds every send to the client's `{ sent: true }`, and `check` compares
the two snapshots at quiet.

**The race.** Presence reaches the client two ways, both carrying the room's revision: in the
response to `POST /join` (or `/leave`), and as the room's WebSocket updates. Joining an empty
room makes two changes: the user (in the response, and an update) and, right after, the lobby
bot (an update only). The buggy client applies whatever arrives last; when the bot's update is
delivered before the join's response, the older response wins and the client shows a room
without the bot. The fix applies a presence only if its revision is newer.

```sh
bun run typecheck
bun test                                   # in process, then the real tear test if one is found
tear test room.system.ts --plant-bug --schedule pct
#   failed: assert:presence-agrees (assert)
#     client/join {"client":{"kind":"join"}}   [switch 1]
#   replay: tear test room.system.ts --test ws-room --plant-bug --replay <token>
tear test room.system.ts --schedule pct --runs 200   # the fixed app
tear test room.system.ts --twice --runs 20           # the same exchanges twice
```

The example is a root workspace: `bun install` at the repository root links `@anomaly/tear`
(`workspace:*`), which Bun and `tear test` resolve through.


### A `ws` server that decides who may connect

The same in-band WebSocket transport runs a `ws` package's connection verifier before
opening a socket. For example, the application can decide which feeds are available:

```ts
import { WebSocketServer } from "ws";

const server = new WebSocketServer({
  port: 3000,
  verifyClient(info, done) {
    const feed = new URL(info.req.url!, "http://localhost").searchParams.get("feed");
    done(feed === "public", 403);
  },
});

server.on("connection", socket => socket.send("welcome"));
```

A `js()` client opening `ws://server.tear.test/?feed=public` receives the welcome
message; a different feed receives a reset without ever opening. A callback verifier
can also wait for another deterministic event before calling `done`. The wire
does not carry arbitrary request headers, so this example deliberately does not
simulate authentication via cookies or real credentials.

For an application that owns its HTTP upgrade handling, use `noServer` and hand
the accepted request to the server instead. The upgrade listener itself must
decide synchronously; a callback verifier inside `ws` may still wait for a
deterministic event.

```ts
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const http = createServer();
const wss = new WebSocketServer({ noServer: true });
http.on("upgrade", (req, socket, head) => {
  if (req.url !== "/public-feed") {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws, request) =>
    wss.emit("connection", ws, request));
});
wss.on("connection", socket => socket.send("welcome"));
http.listen(3000);
```

The test can deliver both paths and assert that the rejected path never receives
a `ws-accept` or welcome message.
