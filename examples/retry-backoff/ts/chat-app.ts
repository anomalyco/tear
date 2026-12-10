/**
 * The chat app of `src/main.rs`, in TypeScript: it streams a model's reply over Server-Sent
 * Events and retries a call dropped before any text once, after a 500 ms backoff.
 *
 * Planted bug (`orphanRow`): an interrupt during the backoff stops the retry but leaves the
 * reply's entry unfinished.
 */

import type { Entry } from "./retry.types.ts";

export const BACKOFF_MS = 500;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Phase = "idle" | "requesting" | "backingOff";
type Outcome = { kind: "ended" } | { kind: "broken"; gotText: boolean };

export class ChatApp {
  entries: Entry[] = [];
  phase: Phase = "idle";
  /** Whether the current attempt has seen the response head and may stream. */
  streaming = false;
  /** Bumped on every send and interrupt, so a stale reply leaves the app alone. */
  private runId = 0;
  /** Bumped on every change, for settling. */
  private version = 0;
  private abort: AbortController | undefined;

  constructor(
    private readonly llm: string,
    private readonly orphanRow: boolean,
  ) {}

  send(prompt: string): void {
    if (this.phase !== "idle") {
      throw new Error("busy");
    }
    this.entries.push({ text: "", finished: null });
    this.phase = "requesting";
    this.version++;
    void this.reply(prompt, ++this.runId);
  }

  interrupt(): boolean {
    if (this.phase === "idle") {
      return false;
    }
    const duringBackoff = this.phase === "backingOff";
    this.runId++;
    this.abort?.abort();
    this.phase = "idle";
    this.streaming = false;
    if (!(this.orphanRow && duringBackoff)) {
      this.entries.at(-1)!.finished = "aborted";
    }
    this.version++;
    return true;
  }

  stop(): void {
    this.runId++;
    this.abort?.abort();
  }

  private async reply(prompt: string, runId: number): Promise<void> {
    for (const n of [0, 1]) {
      if (n === 1) {
        this.phase = "backingOff";
        this.streaming = false;
        this.version++;
        await sleep(BACKOFF_MS);
        if (runId !== this.runId) {
          return;
        }
        this.phase = "requesting";
        this.version++;
      }
      const outcome = await this.attempt(prompt, n, runId);
      if (outcome === null) {
        return;
      }
      if (outcome.kind === "broken" && !outcome.gotText && n === 0) {
        continue;
      }
      this.entries.at(-1)!.finished = outcome.kind === "ended" ? "done" : "error";
      this.phase = "idle";
      this.streaming = false;
      this.version++;
      return;
    }
  }

  /** One call, streaming the reply into the last entry; `null` if the run was interrupted. */
  private async attempt(prompt: string, n: number, runId: number): Promise<Outcome | null> {
    const abort = new AbortController();
    this.abort = abort;
    this.streaming = false;
    let gotText = false;
    try {
      const res = await fetch(`${this.llm}/v1/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt, attempt: n }),
        signal: abort.signal,
      });
      if (runId !== this.runId) {
        return null;
      }
      this.streaming = true;
      this.version++;
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (runId !== this.runId) {
          return null;
        }
        if (done) {
          return { kind: "ended" };
        }
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trimEnd();
          buf = buf.slice(nl + 1);
          if (line.startsWith("data: ")) {
            const delta = (JSON.parse(line.slice(6)) as { delta?: string }).delta;
            if (typeof delta === "string") {
              this.entries.at(-1)!.text += delta;
              this.version++;
              gotText = true;
            }
          }
        }
      }
    } catch {
      return runId === this.runId ? { kind: "broken", gotText } : null;
    }
  }

  /**
   * Waits until the app stops changing, or is backing off: the retry is a scheduled call, so the
   * test may act inside the window instead of waiting it out.
   */
  async quiet(): Promise<void> {
    const cap = performance.now() + 3000;
    let last = this.version;
    let quietSince = performance.now();
    while (performance.now() < cap) {
      await sleep(2);
      if (this.phase === "backingOff") {
        return;
      }
      if (this.version !== last) {
        last = this.version;
        quietSince = performance.now();
        continue;
      }
      if (performance.now() - quietSince >= 30) {
        return;
      }
    }
  }

  snapshot(): { entries: number; busy: boolean; backingOff: boolean } {
    return { entries: this.entries.length, busy: this.phase !== "idle", backingOff: this.phase === "backingOff" };
  }
}
