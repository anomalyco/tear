/**
 * The chat client, in two flavours. Neither knows about tear.
 *
 * - `ChatClient`: pure Effect. It follows the server's `/event` SSE stream on a scoped fiber and
 *   posts prompts with `HttpClient`.
 * - `MixedClient`: a UI shell written as plain code (it batches events and re-renders on a plain
 *   `setTimeout` 10 ms flush, and submits with the global `fetch`), fed by the same Effect SSE
 *   subscription. Under tear it needs `effect({ patchBuiltins: true })`.
 *
 * Planted bugs (`PLANTED_BUG`, comma-separated):
 * - `response-clobbers-sse`: the prompt's response handler sets `busy = false`, clobbering the
 *   `session.busy` event when the event arrives first. One switch decision.
 * - `stale-response-busy`: the response handler trusts the response's `busy` over the events.
 */
import { Config, Context, Effect, Layer, Ref, Stream } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { SessionEvent } from "./server.ts";

export interface ClientView {
  readonly busy: boolean;
  readonly transcript: readonly string[];
  /** Prompts sent and not yet answered. */
  readonly inFlight: number;
}

export const ClientBugs = Config.String("PLANTED_BUG").pipe(
  Config.withDefault(""),
  Config.map((s: string) => new Set(s.split(",").filter((b) => b !== ""))),
);

/** What the response of a prompt does to `busy`. */
export function busyAfterResponse(bugs: ReadonlySet<string>, body: { busy: boolean }): boolean {
  if (bugs.has("response-clobbers-sse")) return false;
  if (bugs.has("stale-response-busy")) return body.busy;
  return true;
}

export function applyEvent(view: ClientView, e: SessionEvent): ClientView {
  return e.type === "session.busy"
    ? { ...view, busy: true }
    : { ...view, busy: false, transcript: [...view.transcript, `assistant: ${e.reply}`] };
}

/** Follows an SSE stream of JSON events, calling `onEvent` for each. */
export const followEvents = (url: string, onEvent: (e: SessionEvent) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const res = yield* client.get(url);
    let buffer = "";
    yield* res.stream.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.gen(function* () {
          buffer += text;
          let at = buffer.indexOf("\n\n");
          while (at !== -1) {
            const frame = buffer.slice(0, at);
            buffer = buffer.slice(at + 2);
            for (const line of frame.split("\n")) {
              if (line.startsWith("data: ")) yield* onEvent(JSON.parse(line.slice(6)) as SessionEvent);
            }
            at = buffer.indexOf("\n\n");
          }
        }),
      ),
    );
  });

export class ChatClient extends Context.Service<
  ChatClient,
  {
    readonly submit: (text: string) => Effect.Effect<{ submitted: boolean }, unknown>;
    readonly view: Effect.Effect<ClientView>;
  }
>()("chat/ChatClient") {
  static readonly layer = Layer.effect(
    ChatClient,
    Effect.gen(function* () {
      const server = yield* Config.String("SERVER_URL");
      const bugs = yield* ClientBugs;
      const client = yield* HttpClient.HttpClient;
      const view = yield* Ref.make<ClientView>({ busy: false, transcript: [], inFlight: 0 });
      yield* Effect.forkScoped(followEvents(`${server}/event`, (e) => Ref.update(view, (v) => applyEvent(v, e))));
      const submit = (text: string) =>
        Effect.gen(function* () {
          yield* Ref.update(view, (v) => ({ ...v, inFlight: v.inFlight + 1, transcript: [...v.transcript, `user: ${text}`] }));
          const res = yield* HttpClientRequest.post(`${server}/session/s1/message`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ text }),
            client.execute,
          );
          const body = (yield* res.json) as { busy: boolean };
          yield* Ref.update(view, (v) => ({ ...v, inFlight: v.inFlight - 1, busy: busyAfterResponse(bugs, body) }));
          return { submitted: true };
        });
      return ChatClient.of({ submit, view: Ref.get(view) });
    }),
  );
}

/**
 * The mixed client's UI shell: plain code. Events are batched and rendered on a 10 ms
 * `setTimeout` flush; prompts go out on the global `fetch`.
 */
export class MixedClient {
  view: ClientView = { busy: false, transcript: [], inFlight: 0 };
  renders = 0;
  private pending: SessionEvent[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly server: string,
    readonly bugs: ReadonlySet<string>,
  ) {}

  onEvent(e: SessionEvent): void {
    this.pending.push(e);
    if (this.flushTimer === null) this.flushTimer = setTimeout(() => this.flush(), 10);
  }

  flush(): void {
    this.flushTimer = null;
    for (const e of this.pending) this.view = applyEvent(this.view, e);
    this.pending = [];
    this.renders += 1;
  }

  async submit(text: string): Promise<{ submitted: boolean }> {
    this.view = { ...this.view, inFlight: this.view.inFlight + 1, transcript: [...this.view.transcript, `user: ${text}`] };
    const res = await fetch(`${this.server}/session/s1/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const body = (await res.json()) as { busy: boolean };
    this.view = { ...this.view, inFlight: this.view.inFlight - 1, busy: busyAfterResponse(this.bugs, body) };
    return { submitted: true };
  }
}

export class Mixed extends Context.Service<Mixed, MixedClient>()("chat/Mixed") {
  /** The UI shell, fed by an Effect SSE subscription. */
  static readonly layer = Layer.effect(
    Mixed,
    Effect.gen(function* () {
      const server = yield* Config.String("SERVER_URL");
      const ui = new MixedClient(server, yield* ClientBugs);
      yield* Effect.forkScoped(followEvents(`${server}/event`, (e) => Effect.sync(() => ui.onEvent(e))));
      return Mixed.of(ui);
    }),
  );
}
