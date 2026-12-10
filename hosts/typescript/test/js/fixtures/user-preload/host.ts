/** Reports what the user preload saw, and that tear's preloads ran after it. */
const g = globalThis as unknown as Record<string | symbol, unknown>;
console.log(JSON.stringify({ user: g["__userPreload"] ?? null, tear: g[Symbol.for("@tear/host/preload/deterministic")] !== undefined }));

export {};
