/**
 * rare-path in TypeScript: one test composes the real upload store as a local host, offers the
 * actions it has now, sends the chosen one, receives the store's reply, and compares it with the
 * test's small oracle.
 *
 * The store's writes go through an asynchronous "disk", so its host awaits each action while tear
 * waits for the reply.
 */

import { type Choice, choice, expect, g, generated, host, test } from "@anomaly/tear/mbt";
import { UploadStore, type Status } from "./src/upload-store.ts";

/** The planted bug: aborting an upload with chunks also drops the last committed one. */
export const BUG = "abort_drops_commit";

export type Act =
  | { op: "Begin" }
  | { op: "Chunk"; bytes: string }
  | { op: "Commit" }
  | { op: "Abort" }
  | { op: "Status" }
  | { op: "Note"; text: string };

/** The optional oracle: what the app's status must say after each action. */
export interface Ref {
  committed: number;
  chunks: number;
}

/** The choices the app offers now, read from the app itself. */
export function uploadChoices(store: UploadStore): Choice<Act>[] {
  const out: Choice<Act>[] = [];
  const status = store.status();
  if (store.isOpen()) {
    if (status.chunks < 4) {
      out.push(generated("chunk", g.object({ op: "Chunk", bytes: g.alphanumeric() }), 10));
    }
    if (status.chunks > 0) {
      out.push(choice({ op: "Commit" }, 3));
    }
    out.push(choice({ op: "Abort" }));
  } else {
    out.push(choice({ op: "Begin" }, 3));
  }
  out.push(choice({ op: "Status" }, 10));
  out.push(generated("note", g.object({ op: "Note", text: g.alphanumeric() }), 10));
  return out;
}

/** Applies one action to the store; the caller asserts the reply it gives. */
export async function perform(store: UploadStore, a: Act): Promise<void> {
  switch (a.op) {
    case "Begin":
      store.begin();
      break;
    case "Chunk":
      store.chunk(a.bytes);
      break;
    case "Commit":
      await store.commit();
      break;
    case "Abort":
      await store.abort();
      break;
    case "Status":
      break;
    case "Note":
      store.note(a.text);
      break;
  }
}

/** The oracle's view after `a`: what the store's status must become. */
export function apply(ref: Ref, a: Act): void {
  switch (a.op) {
    case "Begin":
    case "Abort":
      ref.chunks = 0;
      break;
    case "Chunk":
      ref.chunks += 1;
      break;
    case "Commit":
      ref.committed += 1;
      ref.chunks = 0;
      break;
    case "Status":
    case "Note":
      break;
  }
}

/** The upload store as a local host: tear opens, drives and observes it in the test's process. */
export const uploadHost = host<UploadStore, Act, Status, Status>({
  open: (ctx) => new UploadStore(ctx.bug === BUG),
  async act(store, a) {
    await perform(store, a);
    return store.status();
  },
  observe: (store) => store.status(),
});

/** The test's hosts: the upload store under `store`. */
export type Hosts = { store: typeof uploadHost };

export default test<Act, Ref, Hosts>({
  id: "rare-path-ts",
  description: "uploads with a bug six steps deep behind a rare Abort",
  maxSteps: 24,
  bug: BUG,
  hosts: { store: uploadHost },

  state: () => ({ committed: 0, chunks: 0 }),
  choices: (w) => uploadChoices(w.apps.store),

  act(w, a) {
    apply(w.state, a);
    w.hosts.store.send(a);
  },

  reply(w, _sent, reply) {
    expect(reply as Status, "reply").toEqual({ committed: w.state.committed, chunks: w.state.chunks });
  },

  check(w) {
    expect(w.snapshots.store, "status").toEqual({
      committed: w.state.committed,
      chunks: w.state.chunks,
    });
  },
});
