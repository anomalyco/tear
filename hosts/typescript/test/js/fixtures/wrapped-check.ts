/**
 * Run with `--preload @tear/host/preload --preload @tear/host/preload-builtins` (a mixed `effectHost`'s
 * preloads): static ESM imports of `node:fs` and `node:net` must see the wrapped built-ins.
 */
import { readdir } from "node:fs";
import { connect } from "node:net";
import { createRequire } from "node:module";
import { unwrapped } from "../../../src/system/hooks.ts";

const require = createRequire(import.meta.url);
const fs = require("node:fs") as Record<string, unknown>;
const net = require("node:net") as Record<string, unknown>;
console.log(
  JSON.stringify({
    fsWrapped: unwrapped(readdir) !== readdir,
    fsSame: readdir === fs["readdir"],
    netSame: connect === net["connect"],
  }),
);
