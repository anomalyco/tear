# @anomaly/tear

Deterministic simulation testing (DST), model-based testing (MBT), property-based testing (PBT), and the prebuilt native `tear` CLI binary (with embedded Ring-1 deterministic shims) for Linux, macOS, and Windows — no Rust toolchain required.

## Install

```sh
bun add -d @anomaly/tear
# or
npm install -D @anomaly/tear
```

Optional platform adapters:

```sh
bun add -d @anomaly/tear-browser     # Playwright/Chromium browser() & *.tear.tsx components
bun add -d @anomaly/tear-cloudflare  # Cloudflare Workers / Durable Objects emulator
```

The `tear` bin is a Node.js launcher, so running it directly requires Node.js 18+ on `PATH`, even when installed with Bun. On a Bun-only machine, run it with `bunx --bun tear` or `bun --bun x tear`, or install the standalone `tear` binary instead (see the repository README).

## CLI usage

```sh
bunx --bun tear --version
npx tear det env --engine node --seed 7 --json
```

Set `TEAR_BIN=/path/to/tear` to override the bundled platform binary.

## Subpath exports

| Import | Purpose |
| --- | --- |
| `@anomaly/tear` | `resolveTearBinaryPath`, `platformPackageName`, `PLATFORMS` |
| `@anomaly/tear/pbt` | Property-based testing (`gen`, `property`, `checkProperty`) + `/pbt/bun`, `/pbt/vitest`, `/pbt/jest`, `/pbt/node` |
| `@anomaly/tear/mbt` | Writing tests: `test`, `host`, `env`, `service`, `choice`, `g`, `expect`, `assert`, `knownBug`, `reply` |
| `@anomaly/tear/host` | Test runtime, generators and adapters (`/host/test`, `/host/gen`, `/host/js`, `/host/builtins`, `/host/effect`, `/host/system`, `/host/record`) |
| `@anomaly/tear/host/db` | Database scheduling: `mysqlServer` (an owned MySQL server behind a gated proxy), `postgresServer` (an owned PostgreSQL server behind a gated proxy), `dbGates` and `gateMysql2` |
| `@anomaly/tear/dst` | DST runtime (`dst`, `openTest(test)` over local hosts, `openSystem`, `openComponent`) |
| `@anomaly/tear/bun` | Bun `bun test` DST runner (`preload = ["@anomaly/tear/bun/preload"]` in `bunfig.toml`) |
| `@anomaly/tear/vitest` | Vitest 5 custom DST pool (`tearPool()`) |
| `@anomaly/tear/jest` | Jest custom DST runner (`createJestDstPreset()`) |

## MySQL host

`mysqlServer()` from `@anomaly/tear/host/db` starts an unmodified `mysqld` 8.4.3+ behind a wire-protocol proxy and makes every statement a choice point, so `tear test --schedule random` (or `pct`) explores the order concurrent transactions reach InnoDB, then shrinks and replays the failing order. Point `TEAR_MYSQLD` at the server binary; no running database is needed.

```ts
import { mysqlServer } from "@anomaly/tear/host/db";
import { host } from "@anomaly/tear/mbt";
import { createConnection, createPool } from "mysql2/promise";

// One server per host process; `setup` builds the template every trial's database is cloned from.
const db = mysqlServer({
  setup: async ({ url }) => {
    const c = await createConnection(url);
    await c.query("CREATE TABLE accounts (id VARCHAR(16) PRIMARY KEY, balance INT NOT NULL)");
    await c.end();
  },
});

export const app = host({
  async open() {
    const trial = await db.trial(); // a fresh database; seed it with trial.query(...)
    return { trial, pool: createPool({ uri: trial.url }) }; // the app connects through the gated proxy
  },
  scheduler: (app) => app.trial.gates,
  // act, observe, close (close the trial, then end the pool): see the example
});
```

```sh
TEAR_MYSQLD=/path/to/mysqld npx tear test bank.tear.ts --schedule random --runs 100
```

See [examples/mysql-host-ts](https://github.com/anomalyco/tear/blob/dev/examples/mysql-host-ts/README.md) for a complete test: the host, the planted bug it finds, and the stuck-lock behaviour.

## Supported CLI platforms

| Platform | Package |
| --- | --- |
| Linux x64 (glibc) | `@anomaly/tear-cli-linux-x64` |
| Linux arm64 (glibc) | `@anomaly/tear-cli-linux-arm64` |
| macOS arm64 | `@anomaly/tear-cli-darwin-arm64` |
| macOS x64 | `@anomaly/tear-cli-darwin-x64` |
| Windows x64 | `@anomaly/tear-cli-win32-x64` |
| Windows arm64 | `@anomaly/tear-cli-win32-arm64` |
