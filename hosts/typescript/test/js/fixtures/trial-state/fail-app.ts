/** A main that leaves state behind and then fails, so `open` fails after its hooks and snapshot. */
const g = globalThis as unknown as { __failed?: boolean };
g.__failed = true;
process.env.FAILED_ENV = "1";
process.on("tear-test-fail", () => {});
throw new Error("failed open");
export {};
