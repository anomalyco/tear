/** Types the test and the app share. */

import type { ReplyPart } from "@anomaly/tear/mbt";

export interface Entry {
  text: string;
  /** `null` while the reply is unfinished; `done`, `error` or `aborted` after. */
  finished: string | null;
}

/** What the test may do to the app: send a prompt, interrupt, or read the transcript. */
export type ChatAction = { op: "Send"; text: string } | { op: "Interrupt" } | { op: "Read" };

/** One part of a reply for the open LLM call, addressed by its call id. */
export type LlmAction = { call: string; part: ReplyPart };

/** What the test may do: act on the app, or answer the LLM call it holds open. */
export type Act = { chat: ChatAction } | { llm: LlmAction };

/** The app's answer to one action. */
export type Obs = "Accepted" | "Interrupted" | "NothingToInterrupt" | { entries: Entry[]; busy: boolean };

/** What the app shows at quiet. */
export interface Snapshot {
  entries: number;
  busy: boolean;
  backingOff: boolean;
}

/** The oracle: what the app's transcript must say, kept by the test and updated with each step. */
export interface Oracle {
  /** Each entry's finished status, in order. */
  finished: (string | null)[];
  busy: boolean;
  /** The attempt the open call belongs to: 0 is the first, 1 the retry. */
  attempt: 0 | 1;
  /** Whether the open attempt has streamed text. */
  text: boolean;
  /** Whether the last interrupt found the app busy. */
  interrupted: boolean;
}
