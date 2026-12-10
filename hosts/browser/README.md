# @anomaly/tear-browser

The `browser()` platform adapter for [`@anomaly/tear`](https://www.npmjs.com/package/@anomaly/tear): runs a web app or `*.tear.tsx` component in headless Chromium as one node of a deterministic system.

## Install

```sh
bun add -d @anomaly/tear @anomaly/tear-browser
```

## Features

- Virtual clock, timers, and seeded randomness inside the page (including subframes and popups).
- Serves static files or Vite component builds at `http://<node>.tear.localhost/` with no port bound.
- Routes `fetch`, `XMLHttpRequest`, `EventSource`, and `WebSocket` through tear's deterministic switch; unhooked traffic fails deterministically.
- Records page screenshots as a `frame-series` under `tear test --record`.
- Reuses one headless Chromium per host process with a fresh browser context per trial.

## Usage

```ts
import { browser } from "@anomaly/tear-browser";

export const webHost = browser({
  dir: new URL("../app/web", import.meta.url),
  act: (page, a: { say: string }) => page.fill("#text", a.say).then(() => page.click("#send")),
  observe: (page) => page.locator("#log li").allTextContents(),
});
```
