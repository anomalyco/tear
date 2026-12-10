# @anomaly/tear-cloudflare

The `cloudflare()` platform adapter for [`@anomaly/tear`](https://www.npmjs.com/package/@anomaly/tear): deterministic emulation of Cloudflare Workers, Durable Objects (SQLite & KV storage, alarms, hibernation WebSockets), D1, KV, and Queues.

## Install

```sh
bun add -d @anomaly/tear @anomaly/tear-cloudflare effect
```

## Usage

```ts
import { cloudflare } from "@anomaly/tear-cloudflare";

export const edgeHost = cloudflare({
  wrangler: new URL("../wrangler.toml", import.meta.url),
});
```

## Requirements

- Peer dependencies: `@anomaly/tear` (`^0.1.0`) and `effect` (`^4.0.0`).
- Runs under Bun (uses `bun:sqlite` lazily when Durable Object SQL or D1 storage is opened).
