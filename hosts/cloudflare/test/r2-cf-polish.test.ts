import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeSystemReply, resetTearShmCache } from "@tear/host/system";
import { installHooks, uninstallHooks } from "@tear/host";
import { decodeStructured, deserializeStructured, serializeStructured } from "../src/codec.ts";
import { cloudflare } from "../src/index.ts";
import { ShmSlots } from "../src/shm.ts";
import { Rig, T0 } from "./helpers.ts";

const dirs: string[] = [];
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tear-cf-r2-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Round-2 Cloudflare polish", () => {
  test("codec preserves typed-array subarray byteOffset, byteLength, and underlying buffer", () => {
    const ab = new ArrayBuffer(16);
    const full = new Uint8Array(ab);
    for (let i = 0; i < 16; i++) full[i] = i + 10;
    const sub = new Uint8Array(ab, 4, 6);
    const dv = new DataView(ab, 2, 8);
    const i32 = new Int32Array(ab, 4, 2);

    const rtSub = deserializeStructured(serializeStructured(sub)) as Uint8Array;
    expect(rtSub).toBeInstanceOf(Uint8Array);
    expect(rtSub.byteOffset).toBe(4);
    expect(rtSub.byteLength).toBe(6);
    expect(rtSub.buffer.byteLength).toBe(16);
    expect([...rtSub]).toEqual([14, 15, 16, 17, 18, 19]);

    const rtDv = deserializeStructured(serializeStructured(dv)) as DataView;
    expect(rtDv).toBeInstanceOf(DataView);
    expect(rtDv.byteOffset).toBe(2);
    expect(rtDv.byteLength).toBe(8);
    expect(rtDv.buffer.byteLength).toBe(16);

    const rtI32 = deserializeStructured(serializeStructured(i32)) as Int32Array;
    expect(rtI32).toBeInstanceOf(Int32Array);
    expect(rtI32.byteOffset).toBe(4);
    expect(rtI32.length).toBe(2);
    expect(rtI32.buffer.byteLength).toBe(16);

    // S2 #11: pooled Node Buffer must NOT serialize its 8 KiB / 64 KiB pool slab or process-global byteOffset.
    const pooled = Buffer.from("hi");
    const encoded = serializeStructured(pooled);
    expect(encoded.length).toBeLessThan(128);
    const rtBuf = deserializeStructured(encoded) as Uint8Array;
    expect(rtBuf.byteOffset).toBe(0);
    expect(rtBuf.byteLength).toBe(2);
    expect(rtBuf.buffer.byteLength).toBe(2);
    expect(Buffer.from(rtBuf).toString("utf8")).toBe("hi");
  });

  test("default DO observe() safely encodes BigInt, cycles, Map, and Set without crashing protocol JSON encoding", async () => {
    const dir = makeDir();
    const worker = join(dir, "worker.ts");
    writeFileSync(
      worker,
      [
        "export class Box {",
        "  state: any;",
        "  constructor(state: any) { this.state = state; }",
        "  async fetch() {",
        "    const cyc: any = { name: 'root' };",
        "    cyc.self = cyc;",
        "    await this.state.storage.put('big', 12345678901234567890n);",
        "    await this.state.storage.put('cyc', cyc);",
        "    await this.state.storage.put('m', new Map([['k', new Set([1, 2])]]));",
        "    return new Response('ok');",
        "  }",
        "}",
        "export default {",
        "  async fetch(req: Request, env: any) {",
        "    const stub = env.BOX.get(env.BOX.idFromName('a'));",
        "    return stub.fetch(req);",
        "  }",
        "};",
      ].join("\n"),
    );

    const rig = new Rig(
      cloudflare({
        main: worker,
        bindings: [{ name: "BOX", className: "Box" }],
      }),
    );
    try {
      await rig.open();
      await rig.act("worker", { path: "/" });
      await rig.run();
      const doNode = rig.nodes.find((n) => n.startsWith("do:Box/"))!;
      expect(doNode).toBeDefined();
      const obs = await rig.d.handle(99, { op: "settle", node: doNode, nowNs: rig.T });
      expect(obs.ok).toBe(true);
      if (obs.ok && "result" in obs) {
        const encoded = encodeSystemReply(obs);
        expect(encoded).toContain("12345678901234567890");
        const snap = obs.result as { kv: Record<string, unknown> };
        expect(decodeStructured(snap.kv["big"])).toBe(12345678901234567890n);
        const decodedCyc = decodeStructured(snap.kv["cyc"]) as { name: string; self: unknown };
        expect(decodedCyc.self).toBe(decodedCyc);
      }
    } finally {
      await rig.close();
    }
  });

  test("ShmSlots uses 1 slot per DO when runtime and sqlEnv share the unified key", () => {
    const dir = makeDir();
    const shmPath = join(dir, "test.shm");
    const buf = Buffer.alloc(4096);
    buf.writeBigUInt64LE(0x5445415253484d33n, 0);
    writeFileSync(shmPath, buf);

    const prev = process.env["TEAR_SHM_PATH"];
    process.env["TEAR_SHM_PATH"] = shmPath;
    try {
      const shm = ShmSlots.open()!;
      expect(shm).not.toBeNull();
      // 31 distinct DOs should all fit in pinned slots 1..31 without spilling (1 slot per DO).
      for (let i = 0; i < 31; i++) {
        shm.enter(`do:Box/n${i}@0`, BigInt(i + 1), T0);
        shm.withNode(`do:Box/n${i}@0`, BigInt(i + 1), T0, () => {});
        shm.leave();
      }
      const pinnedSize = (shm as unknown as { pinned: Map<string, number> }).pinned.size;
      expect(pinnedSize).toBe(31);
      shm.close();

      // S1 #8: ShmSlots.open() must still find the SHM file AFTER installHooks() hides TEAR_SHM_PATH from process.env!
      const holder = {};
      installHooks(holder);
      try {
        expect("TEAR_SHM_PATH" in process.env).toBe(false);
        const shmHidden = ShmSlots.open();
        expect(shmHidden).not.toBeNull();
        shmHidden!.close();
      } finally {
        uninstallHooks(holder);
        resetTearShmCache();
      }
    } finally {
      if (prev === undefined) delete process.env["TEAR_SHM_PATH"];
      else process.env["TEAR_SHM_PATH"] = prev;
    }
  });
});
