import fs from "node:fs";
import path from "node:path";

/** Writes a deterministic JSON fingerprint when `TEAR_DST_FINGERPRINT_DIR` is set. */
export function recordFingerprint(name: string, data: unknown): void {
  const dir = process.env["TEAR_DST_FINGERPRINT_DIR"];
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  const safe = name.replace(/[^a-zA-Z0-9._-]+/g, "_");
  fs.writeFileSync(path.join(dir, `${safe}.json`), JSON.stringify(data, null, 2) + "\n");
}
