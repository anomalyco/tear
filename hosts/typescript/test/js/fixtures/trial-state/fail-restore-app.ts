/** A main that breaks process.env unrecoverably and then fails, so restore throws too. */
const g = globalThis as unknown as { __failed?: boolean };
g.__failed = true;
Object.defineProperty(process, "env", { value: { BROKEN: "1" }, writable: false, configurable: false });
throw new Error("startup boom");
export {};
