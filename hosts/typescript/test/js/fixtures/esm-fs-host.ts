/** A host process whose app uses callback `node:fs` through static ESM imports. */
import fsDefault, { close, open, read, readFile, readdir, stat } from "node:fs";
import { js } from "../../../src/js/index.ts";
import { builtins } from "../../../src/builtins/index.ts";

const call = <A>(fn: (cb: (err: NodeJS.ErrnoException | null, v: A) => void) => void) =>
  new Promise<A>((resolve, reject) => fn((err, v) => (err === null ? resolve(v) : reject(err))));

await js<null, { dir: string; file: string }>({
  runtime: builtins(),
  start: () => null,
  act: async (_app, a) => {
    const names = await call<string[]>((cb) => readdir(a.dir, cb));
    let size = 0;
    for (let i = 0; i < 3; i++) size += (await call<Buffer>((cb) => readFile(a.file, cb))).length;
    const fd = await call<number>((cb) => open(a.file, "r", cb));
    const buf = Buffer.alloc(1024 * 1024);
    const n = await call<number>((cb) => read(fd, buf, 0, buf.length, 0, cb));
    await call<void>((cb) => close(fd, (err) => cb(err, undefined)));
    const st = await call<import("node:fs").Stats>((cb) => stat(a.file, cb));
    const same = await call<boolean>((cb) => fsDefault.access(a.file, (err) => cb(null, err === null)));
    void fetch(`http://server.tear.test/esm/${names.length}/${size}/${n}/${st.size}/${same}`).catch(() => {});
    return "started";
  },
}).serve();
