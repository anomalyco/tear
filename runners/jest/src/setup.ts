// Jest setupFilesAfterEnv hook for @tear/jest-runner.
// Intentionally pure JS-compatible TypeScript (zero TS-only syntax) so Jest's VM
// runtime executes it natively under both ESM and CJS with `transform: {}`.
// When TearJestEnvironment.handleTestEvent manages lifecycle (jest-circus), this
// file is an idempotent no-op and works cleanly with `injectGlobals: false`.

if (
  typeof beforeEach === "function" &&
  typeof afterEach === "function" &&
  (!globalThis.__tearDstHooks || !globalThis.__tearDstHooks.lifecycleManaged)
) {
  beforeEach(() => {
    const hooks = globalThis.__tearDstHooks;
    if (!hooks || hooks.lifecycleManaged) return;
    const state = typeof expect !== "undefined" && typeof expect.getState === "function"
      ? expect.getState()
      : {};
    const fullName = state.currentTestName || "(anonymous)";
    hooks.beginTest(fullName, state.testPath);
  });

  afterEach(() => {
    const hooks = globalThis.__tearDstHooks;
    if (!hooks || hooks.lifecycleManaged) return;
    return hooks.endTest();
  });
}
