# A chat room on Cloudflare

A Worker and one `Room` Durable Object per room, written the way Cloudflare's docs write them
(`app/worker.ts`, no tear imports): `Room` extends `DurableObject` from `cloudflare:workers`, the
Worker calls its `join` method, and both read `env` from the same import. A fake `profiles`
service answers the room's `fetch`.

```sh
tear test examples/chat-room/room.system.ts --runs 100 --schedule random --twice
tear test examples/chat-room/room.system.ts --plant-bug
bun run typecheck && bun test   # test/tear.test.ts runs tear (TEAR_BIN)
```

The room has `MAX_MEMBERS` places. The planted bug, `check-before-fetch`, looks for a free place
before it fetches the profile and not again afterwards. A Durable Object takes other calls while
it waits for a `fetch`, so three people can all find a place in a room for two
(`assert:over-limit`).

`app/` has a `tsconfig.json` of its own, with Cloudflare's types in place of Bun's. `app/env.d.ts`
is what `wrangler types` would generate, plus the two entries the test adds.
