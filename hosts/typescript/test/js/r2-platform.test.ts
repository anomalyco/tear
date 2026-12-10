/** Review round 2 (review-sys-s1-v2.md): B2, SF1, SF3 and SF5's platform items. */
import { afterEach, describe, expect, test } from "bun:test";
import { js, rawNet } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { raw } from "../../src/system/index.ts";
import { T, URLS, drive, failed, json, ok } from "./helpers.ts";

type A = { kind: string };

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

describe("B2: drainOut never throws; request bodies settle inside the request", () => {
  function host() {
    const seen: string[] = [];
    return track(
      drive(
        js<{ seen: string[] }, A>({
          runtime: builtins(),
          start: () => ({ seen }),
          act: (app, a) => {
            if (a.kind === "unread-body") {
              void fetch("http://server.tear.test/first").catch(() => {});
              const body = new ReadableStream({ pull() {} }); // never closes
              fetch("http://server.tear.test/upload", { method: "POST", body, duplex: "half" } as RequestInit).catch((e: Error) => app.seen.push(`upload: ${e.name}`));
            }
            if (a.kind === "errored-body") {
              const body = new ReadableStream({ start: (c) => c.error(new Error("disk gone")) });
              fetch("http://server.tear.test/upload", { method: "POST", body, duplex: "half" } as RequestInit).catch((e: Error) => app.seen.push(`upload: ${e.message}`));
            }
            if (a.kind === "seen") return app.seen.splice(0);
            return "ok";
          },
          observe: (_app, ctx) => ({ inFlight: ctx.inFlight }),
        }),
        "client",
      ),
    );
  }

  test("a body that never ends fails the act as a defect, keeping the turn's other messages, and frees inFlight", async () => {
    const h = host();
    ok(await h.open());
    const r = failed(await h.act({ kind: "unread-body" }));
    expect(r.error.kind).toBe("defect");
    expect(r.error.message).toContain("POST http://server.tear.test/upload");
    expect(json(r.out).map((m: { kind: string; url: string }) => `${m.kind} ${m.url}`)).toEqual(["request http://server.tear.test/first"]);
    expect(ok(await h.settle()).result).toEqual({ inFlight: 1 });
    expect(ok(await h.act({ kind: "seen" })).result).toEqual(["upload: TypeError"]);
  });

  test("a body that errors rejects the fetch and sends nothing", async () => {
    const h = host();
    ok(await h.open());
    const r = ok(await h.act({ kind: "errored-body" }));
    expect(r.out).toEqual([]);
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    expect(ok(await h.act({ kind: "seen" })).result).toEqual(["upload: disk gone"]);
  });
});

describe("SF1: escapes are reported, cleared, and checked in observe", () => {
  function host() {
    const state = { observeEscapes: false };
    return {
      state,
      h: track(
        drive(
          js<typeof state, A>({
            runtime: builtins(),
            start: () => state,
            act: async (_app, a) => {
              if (a.kind === "uncaught") await fetch("http://evil.example/");
              if (a.kind === "rethrown") {
                try {
                  await fetch("http://evil.example/");
                } catch {
                  throw new Error("network failed");
                }
              }
              if (a.kind === "last") {
                try {
                  await fetch("http://evil.example/");
                } catch {}
              }
              return "ok";
            },
            observe: (app) => {
              if (app.observeEscapes) void fetch("http://evil.example/observe").catch(() => {});
              return {};
            },
          }),
          "client",
        ),
      ),
    };
  }

  test("an uncaught escape fails its act and doesn't poison the next one", async () => {
    const { h } = host();
    ok(await h.open());
    expect(failed(await h.act({ kind: "uncaught" })).error.kind).toBe("unhooked-traffic");
    expect(ok(await h.act({ kind: "noop" })).result).toBe("ok");
  });

  test("an escape the app rethrows as its own error still reports unhooked-traffic", async () => {
    const { h } = host();
    ok(await h.open());
    const r = failed(await h.act({ kind: "rethrown" }));
    expect(r.error.kind).toBe("unhooked-traffic");
    expect(r.error.message).toContain("evil.example");
  });

  test("a caught escape as the act's last thing fails through dispatcher.handle, and the warm host reopens", async () => {
    const { h } = host();
    ok(await h.open());
    expect(failed(await h.act({ kind: "last" })).error.kind).toBe("unhooked-traffic");
    ok(await h.open());
    expect(ok(await h.act({ kind: "noop" })).result).toBe("ok");
  });

  test("an escape during observe fails settle, not the next step", async () => {
    const { h, state } = host();
    ok(await h.open());
    state.observeEscapes = true;
    expect(failed(await h.settle()).error.kind).toBe("unhooked-traffic");
    state.observeEscapes = false;
    expect(ok(await h.act({ kind: "noop" })).result).toBe("ok");
  });
});

describe("SF3: options.quiet waits for work the adapters can't see", () => {
  test("an act whose app reports not-quiet replies once the app says it's quiet", async () => {
    const app = { pending: 0, done: false };
    const h = track(
      drive(
        js<typeof app, A>({
          runtime: builtins(),
          start: () => app,
          act: (a) => {
            a.pending++;
            // Work outside every hook tear has (a native callback, a worker reply).
            raw.setTimeout(() => {
              a.pending--;
              a.done = true;
            }, 20);
            return "started";
          },
          observe: (a) => ({ done: a.done }),
          quiet: (a) => a.pending === 0,
        }),
        "solo",
      ),
    );
    ok(await h.open());
    expect(ok(await h.act({ kind: "go" })).result).toBe("started");
    expect(ok(await h.settle()).result).toEqual({ done: true });
  });
});

describe("SF5: routes respect path segments; rawNet is stashed per process", () => {
  test("a base URL with a path matches its own segments only", async () => {
    const seen: string[] = [];
    const h = track(
      drive(
        js<null, { url: string }>({
          runtime: builtins(),
          start: () => null,
          act: (_app, a) => {
            fetch(a.url).catch((e: Error) => seen.push(e.name));
            return "ok";
          },
        }),
        "client",
      ),
    );
    ok(await h.open({ urls: { ...URLS, gw: "http://gw.tear.test/app" } }));
    const inside = ok(await h.act({ url: "http://gw.tear.test/app/x" }));
    expect(json(inside.out)).toMatchObject([{ kind: "request", to: "gw", url: "http://gw.tear.test/app/x" }]);
    expect(ok(await h.act({ url: "http://gw.tear.test/app" })).out.length).toBe(1);
    expect(failed(await h.act({ url: "http://gw.tear.test/apple" })).error.kind).toBe("unhooked-traffic");
  });

  test("a second copy of the intercept module reads the same originals", async () => {
    const h = track(drive(js({ runtime: builtins(), start: () => null }), "solo"));
    ok(await h.open());
    const dup = (await import(`../../src/js/intercept.ts?dup=${T}`)) as { rawNet: typeof rawNet };
    expect(dup.rawNet).toBe(rawNet);
  });
});
