/**
 * rare-path with its planted bug triaged: the base test over the same upload store, except that
 * an Abort dropping a commit is filed as `abort_drops_commit` instead of failing the run.
 *
 * Under the default `--masks skip` the trial ends cleanly and the bug is counted; under
 * `--masks run` it fails with the identity `known-bug:abort_drops_commit` and shrinks.
 */

import { knownBug, test } from "@anomaly/tear/mbt";
import base, { BUG, type Act, type Ref } from "./rare-path.tear.ts";
import type { Status } from "./src/upload-store.ts";

export default test({
  ...base,
  id: "rare-path-triaged-ts",
  description: "uploads with the abort bug filed as a known bug",

  reply(w, sent, reply) {
    const status = reply as Status;
    if (sent.action.op === "Abort" && status.committed < w.state.committed) {
      knownBug(BUG);
    }
    base.reply?.(w, sent, status);
  },
});
