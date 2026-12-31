// Loaded before tear's preloads: `util.getSystemErrorMap()` has Windows libuv's numbers, from
// `uv/errno.h`. Patched through `require`: Bun before 1.5 freezes a built-in's exports at its
// first `import`.
import { createRequire, syncBuiltinESMExports } from "node:module";

const util = createRequire(import.meta.url)("node:util") as typeof import("node:util");
util.getSystemErrorMap = () =>
  new Map([
    [-4040, ["ESRCH", "no such process"]],
    [-4078, ["ECONNREFUSED", "connection refused"]],
  ]);
syncBuiltinESMExports();
