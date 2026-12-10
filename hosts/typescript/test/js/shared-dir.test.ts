/**
 * A system trial's shared directory: every host's `open` names the same `sharedDir`, apart from
 * each host's own `dataDir`, and `js()`'s context (and an `effectHost`'s) hands it to the app.
 * Opened without one, as outside a system, it's the host's `dataDir`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { js, type JsContext } from "../../src/js/index.ts";
import { effectHost } from "../../src/effect/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { Driver } from "../effect-system/helpers.ts";
import { drive, ok } from "./helpers.ts";

type Act = { kind: "write"; text: string } | { kind: "read" };

let open: ReturnType<typeof drive>[] = [];
let trialDir = "";
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
  if (trialDir !== "") rmSync(trialDir, { recursive: true, force: true });
  trialDir = "";
});

function host(node: string) {
  const h = drive(
    js<{ ctx: JsContext }, Act>({
      runtime: builtins(),
      start: (ctx) => ({ ctx }),
      act: (app, a) => {
        const file = join(app.ctx.sharedDir, "note");
        if (a.kind === "write") {
          writeFileSync(file, a.text);
          return "written";
        }
        return readFileSync(file, "utf8");
      },
      observe: (app) => ({ sharedDir: app.ctx.sharedDir, dataDir: app.ctx.dataDir }),
    }),
    node,
  );
  open.push(h);
  return h;
}

describe("sharedDir", () => {
  test("two js() hosts of a trial share one directory, apart from their own dataDirs", async () => {
    trialDir = mkdtempSync(join(tmpdir(), "tear-shared-"));
    const shared = join(trialDir, "shared");
    for (const d of ["client", "server", "shared"]) mkdirSync(join(trialDir, d));
    const client = host("client");
    const server = host("server");
    ok(await client.open({ dataDir: join(trialDir, "client"), sharedDir: shared }));
    ok(await server.open({ dataDir: join(trialDir, "server"), sharedDir: shared }));
    const seen = [ok(await client.settle()).result, ok(await server.settle()).result];
    expect(seen).toEqual([
      { sharedDir: shared, dataDir: join(trialDir, "client") },
      { sharedDir: shared, dataDir: join(trialDir, "server") },
    ]);
    expect(ok(await client.act({ kind: "write", text: "from the client" })).result).toBe("written");
    expect(ok(await server.act({ kind: "read" })).result).toBe("from the client");
    // A restarted host (a respawned process) is handed the same directory, its file still there.
    await server.close();
    ok(await server.open({ dataDir: join(trialDir, "server"), sharedDir: shared, restart: true }));
    expect(ok(await server.act({ kind: "read" })).result).toBe("from the client");
  });

  test("opened without one, as outside a system, sharedDir is the host's dataDir", async () => {
    const h = host("solo");
    ok(await h.open({ dataDir: "/tmp/opencode/tear-solo" }));
    expect(ok(await h.settle()).result).toEqual({ sharedDir: "/tmp/opencode/tear-solo", dataDir: "/tmp/opencode/tear-solo" });
  });

  test("an effectHost's context and layers carry it too", async () => {
    const seen: Record<string, string> = {};
    const node = effectHost({
      env: (ctx) => {
        seen["ctx"] = ctx.sharedDir;
        return {};
      },
      layer: (tear) => {
        seen["layers"] = tear.sharedDir;
        return tear.runtime;
      },
      observe: () => Effect.succeed(0),
    });
    const d = new Driver(node, "server");
    try {
      const r = await d.open({ sharedDir: "/tmp/opencode/trial/shared" });
      if (!r.ok) throw new Error(r.error.message);
      expect(seen).toEqual({ ctx: "/tmp/opencode/trial/shared", layers: "/tmp/opencode/trial/shared" });
    } finally {
      await d.close();
    }
    const plain = new Driver(node, "server");
    try {
      const r = await plain.open();
      if (!r.ok) throw new Error(r.error.message);
      expect(seen).toEqual({ ctx: "/tmp/opencode", layers: "/tmp/opencode" });
    } finally {
      await plain.close();
    }
  });
});
