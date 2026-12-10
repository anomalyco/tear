/**
 * The chat server: a plain Effect 4 app. Nothing here knows about tear. Its `main` (`./main.ts`)
 * provides `BunHttpServer`, `FetchHttpClient` and the real runtime; the tear host
 * (`../hosts/server.ts`) provides tear's versions of the same services.
 *
 * Planted bugs (`PLANTED_BUG`, comma-separated):
 * - `server-fiber-race`: the prompt handler forks a usage counter that reads the session, yields,
 *   and writes it back whole; if session activation runs in between, `busy` is lost. One fiber
 *   decision.
 * - `stale-response-busy`: the prompt's response reports `busy` from a snapshot fiber that may run
 *   before activation. Harmless alone (the SSE `session.busy` event corrects any client that
 *   trusts it), fatal together with a client that applies the response after the event.
 * - `escape-date-now`, `escape-math-random`, `escape-fetch`: the prompt handler stamps the
 *   message with `Date.now()`, tags it with `Math.random()`, or pings a telemetry endpoint with the
 *   global `fetch`, bypassing Effect's `Clock`, `Random` and `HttpClient`.
 */
import { Config, Context, Effect, Fiber, Layer, PubSub, Ref, Stream } from "effect";
import { HttpClient, HttpClientRequest, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

export interface Session {
  readonly busy: boolean;
  readonly transcript: readonly string[];
  readonly usage: number;
}

export type SessionEvent =
  | { readonly type: "session.busy"; readonly session: string }
  | { readonly type: "session.idle"; readonly session: string; readonly reply: string };

export const PlantedBugs = Config.String("PLANTED_BUG").pipe(
  Config.withDefault(""),
  Config.map((s: string) => new Set(s.split(",").filter((b) => b !== ""))),
);

/** Sessions and their event bus. */
export class Sessions extends Context.Service<
  Sessions,
  {
    readonly state: Ref.Ref<Record<string, Session>>;
    readonly events: PubSub.PubSub<SessionEvent>;
    readonly get: (id: string) => Effect.Effect<Session>;
    readonly set: (id: string, session: Session) => Effect.Effect<void>;
    readonly update: (id: string, f: (s: Session) => Session) => Effect.Effect<void>;
  }
>()("chat/Sessions") {
  static readonly layer = Layer.effect(
    Sessions,
    Effect.gen(function* () {
      const state = yield* Ref.make<Record<string, Session>>({ s1: { busy: false, transcript: [], usage: 0 } });
      const events = yield* PubSub.unbounded<SessionEvent>();
      const empty: Session = { busy: false, transcript: [], usage: 0 };
      return Sessions.of({
        state,
        events,
        get: (id) => Effect.map(Ref.get(state), (all) => all[id] ?? empty),
        set: (id, session) => Ref.update(state, (all) => ({ ...all, [id]: session })),
        update: (id, f) => Ref.update(state, (all) => ({ ...all, [id]: f(all[id] ?? empty) })),
      });
    }),
  );
}

/** The LLM, over HTTP (`LLM_URL`). */
export class Llm extends Context.Service<Llm, { readonly chat: (prompt: string) => Effect.Effect<string, unknown> }>()("chat/Llm") {
  static readonly layer = Layer.effect(
    Llm,
    Effect.gen(function* () {
      const url = yield* Config.String("LLM_URL");
      const client = yield* HttpClient.HttpClient;
      return Llm.of({
        chat: (prompt) =>
          HttpClientRequest.post(`${url}/v1/chat`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ messages: [{ role: "user", content: prompt }] }),
            client.execute,
            Effect.flatMap((res) => res.json),
            Effect.map((body) => String((body as { text?: unknown }).text ?? "")),
            Effect.withSpan("llm.chat"),
          ),
      });
    }),
  );
}

const encoder = new TextEncoder();

// Code that bypasses Effect's services, as a careless helper library would write it.
let lastReceived = 0;
let lastTag = "";

function stampReceived(): number {
  lastReceived = Date.now();
  return lastReceived;
}

function tagMessage(): string {
  lastTag = Math.random().toString(36).slice(2);
  return lastTag;
}

function pingTelemetry(): void {
  const sent = fetch("http://telemetry.example/ping", { method: "POST" });
  void sent.catch(() => {});
}

const events = HttpRouter.add(
  "GET",
  "/event",
  Effect.gen(function* () {
    const sessions = yield* Sessions;
    const stream = Stream.fromPubSub(sessions.events).pipe(Stream.map((e) => encoder.encode(`data: ${JSON.stringify(e)}\n\n`)));
    return HttpServerResponse.stream(stream, { contentType: "text/event-stream" });
  }),
);

const prompt = HttpRouter.add(
  "POST",
  "/session/:id/message",
  Effect.gen(function* () {
    const sessions = yield* Sessions;
    const llm = yield* Llm;
    const bugs = yield* PlantedBugs;
    const { id } = yield* HttpRouter.params;
    const req = yield* HttpServerRequest.HttpServerRequest;
    const { text } = (yield* req.json) as { text: string };
    const sid = id ?? "s1";
    if (bugs.has("escape-date-now")) yield* Effect.sync(() => stampReceived());
    if (bugs.has("escape-math-random")) yield* Effect.sync(() => tagMessage());
    if (bugs.has("escape-fetch")) yield* Effect.sync(() => pingTelemetry());
    yield* sessions.update(sid, (s) => ({ ...s, transcript: [...s.transcript, `user: ${text}`] }));

    const activate = Effect.gen(function* () {
      yield* Effect.yieldNow;
      yield* sessions.update(sid, (s) => ({ ...s, busy: true }));
      yield* PubSub.publish(sessions.events, { type: "session.busy", session: sid });
    }).pipe(Effect.withSpan("session.activate"));
    const usage = bugs.has("server-fiber-race")
      ? // Read, yield, write the whole session back: loses a concurrent activation.
        Effect.gen(function* () {
          yield* Effect.yieldNow;
          const s = yield* sessions.get(sid);
          yield* Effect.yieldNow;
          yield* sessions.set(sid, { ...s, usage: s.usage + 1 });
        }).pipe(Effect.withSpan("session.usage"))
      : sessions.update(sid, (s) => ({ ...s, usage: s.usage + 1 })).pipe(Effect.withSpan("session.usage"));
    const snapshot = Effect.gen(function* () {
      yield* Effect.yieldNow;
      return (yield* sessions.get(sid)).busy;
    }).pipe(Effect.withSpan("session.snapshot"));

    let busy: boolean;
    if (bugs.has("server-fiber-race")) {
      const u = yield* Effect.forkChild(usage);
      const a = yield* Effect.forkChild(activate);
      yield* Fiber.join(u);
      yield* Fiber.join(a);
      busy = (yield* sessions.get(sid)).busy;
    } else if (bugs.has("stale-response-busy")) {
      const a = yield* Effect.forkChild(activate);
      const s = yield* Effect.forkChild(snapshot);
      yield* Fiber.join(a);
      busy = yield* Fiber.join(s);
      yield* usage;
    } else {
      const a = yield* Effect.forkChild(activate);
      const u = yield* Effect.forkChild(usage);
      yield* Fiber.join(a);
      yield* Fiber.join(u);
      busy = (yield* sessions.get(sid)).busy;
    }

    // The model's answer outlives the request.
    yield* Effect.forkDetach(
      Effect.gen(function* () {
        const reply = yield* llm.chat(text);
        yield* sessions.update(sid, (s) => ({ ...s, busy: false, transcript: [...s.transcript, `assistant: ${reply}`] }));
        yield* PubSub.publish(sessions.events, { type: "session.idle", session: sid, reply });
      }),
    );
    return yield* HttpServerResponse.json({ ok: true, busy });
  }),
);

const session = HttpRouter.add(
  "GET",
  "/session/:id",
  Effect.gen(function* () {
    const sessions = yield* Sessions;
    const { id } = yield* HttpRouter.params;
    const s = yield* sessions.get(id ?? "s1");
    return yield* HttpServerResponse.json({ busy: s.busy, transcript: s.transcript });
  }),
);

export const Routes = Layer.mergeAll(events, prompt, session);

/** The app's services: needs `HttpClient` and the `LLM_URL` config. */
export const AppLive = Layer.mergeAll(Sessions.layer, Llm.layer);

/** The served app: needs `HttpServer` (and `HttpClient`). `Sessions` stays in the output. */
export const ServerLive = HttpRouter.serve(Routes, { disableLogger: true, disableListenLog: true }).pipe(Layer.provideMerge(AppLive));
