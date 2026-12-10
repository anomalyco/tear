import { type ActOutcome, type Schedule, serveSystem } from "../../src/system/index.ts";
import { MemoryPlatform, MemoryRuntime } from "../system/memory.ts";

console.log("app chatter on stdout");

class EnvPlatform extends MemoryPlatform {
  override async act(node: string, action: unknown, schedule: Schedule | undefined): Promise<ActOutcome> {
    if ((action as { kind?: string }).kind === "env") {
      return { kind: "done", result: { channel: process.env["TEAR_CHANNEL_FDS"] ?? null } };
    }
    return super.act(node, action, schedule);
  }
}

const runtime = new MemoryRuntime();
await serveSystem(new EnvPlatform(runtime), runtime);
