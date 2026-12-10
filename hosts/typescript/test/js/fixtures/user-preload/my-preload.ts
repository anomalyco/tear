/** A host's own preload: it must run before tear's (no raw primitives captured yet). */
const g = globalThis as unknown as Record<string | symbol, unknown>;
g["__userPreload"] = { ranBeforeTear: g[Symbol.for("@tear/host/preload/deterministic")] === undefined };

export {};
