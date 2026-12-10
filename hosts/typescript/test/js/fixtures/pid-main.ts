/** A plain app that reads `process.pid` after a top-level await, while its host boots. */
await import("node:path");
export const pid = process.pid;
