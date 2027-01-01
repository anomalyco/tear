/** Finds the Ring-1 library (`cargo build -p tear-det`) for the tests that preload it. */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const NAME = process.platform === "darwin" ? "libtear_det.dylib" : "libtear_det.so";

/** `TEAR_DET_LIB`, or the newest build under `CARGO_TARGET_DIR` and `target/`; null when it isn't built. */
export function findDetLib(): string | null {
  if (process.env["TEAR_DET_LIB"]) return process.env["TEAR_DET_LIB"];
  const builds = [process.env["CARGO_TARGET_DIR"], join(import.meta.dir, "../../../target")]
    .filter((root): root is string => root !== undefined && existsSync(root))
    .flatMap((root) => [...new Bun.Glob(`{debug,release}/build/tear-det-*/out/${NAME}`).scanSync({ cwd: root, absolute: true })]);
  // Cargo keeps old builds beside the current one.
  return builds.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}
