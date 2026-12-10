/** The engine this process runs on. */
export const engine = (): string => (typeof Bun === "undefined" && process.versions.node !== undefined ? "node" : "bun");
