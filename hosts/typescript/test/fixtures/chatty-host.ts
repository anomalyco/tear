import { writeSync } from "node:fs";
import { host, serveTests, type Test } from "../../src/index.ts";

// Output while modules load, before serveTests() runs.
console.log("import-time log");
await Bun.write(Bun.stdout, "import-time Bun.stdout\n");

const app = host<Record<string, never>, string, string>({
  async open() {
    console.log("console.log chatter");
    console.info("console.info chatter");
    console.dir({ dir: "console.dir chatter" });
    console.table([{ table: "console.table chatter" }]);
    process.stdout.write("process.stdout.write chatter\n");
    writeSync(1, "fs.writeSync(1) chatter\n");
    await Bun.write(Bun.stdout, "Bun.stdout chatter\n");
    return {};
  },
  act: (_app, action) => action,
});

const t1: Test<string, undefined, { app: typeof app }> = {
  kind: "tear-test",
  id: "t1",
  hosts: { app },
  choices: () => [],
  act(w, action) {
    w.hosts.app.send(action);
  },
};
await serveTests([t1]);
