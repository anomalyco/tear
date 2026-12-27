import { browser } from "@anomaly/tear-browser";
import { choice, expect, test } from "@anomaly/tear/mbt";

interface PollingPage {
  startPolling(notifyIndex: number): void;
  results: string[];
}

export default test({
  id: "wait-async-replay",
  maxSteps: 1,
  bug: "wrong-cell",
  hosts: {
    web: browser({
      crossOriginIsolated: true,
      files: {
        "index.html": `<!doctype html><script>
          var results = [];
          const worker = new Worker('/poll.js');
          worker.onmessage = ({ data }) => results.push(data);

          function startPolling(notifyIndex) {
            const cells = new Int32Array(new SharedArrayBuffer(8));
            worker.postMessage(cells);
            setTimeout(() => Atomics.notify(cells, notifyIndex), 120);
          }
        </script>`,
        "poll.js": `onmessage = async ({ data: cells }) => {
          const start = Date.now();
          for (let attempt = 0; attempt < 4; attempt++) {
            const outcome = await Atomics.waitAsync(cells, 0, 0, 50).value;
            postMessage(outcome + ' +' + (Date.now() - start));
            if (outcome === 'ok') return;
          }
        };`,
      },
      act: (page, index: number) => page.evaluate((i) => (globalThis as unknown as PollingPage).startPolling(i), index),
      observe: (page) => page.evaluate(() => (globalThis as unknown as PollingPage).results.slice()),
    }),
  },
  choices: (w) => [choice({ web: w.bug === "wrong-cell" ? 1 : 0 })],
  check(w) {
    if (w.step > 0) expect(w.snapshots.web, "polled").toEqual(["timed-out +50", "timed-out +100", "ok +120"]);
  },
});
