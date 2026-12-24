/** Run 2 arms and fails only if run 1's global was cleared; a leak hides the failure. */
const g = globalThis as unknown as { __armed?: boolean };
const armed = Math.random() < 0.5;
g.__armed ??= armed;
export const snapshot = () => ({ armed: g.__armed! });
