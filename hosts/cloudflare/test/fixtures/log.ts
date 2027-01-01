/** What the fixture's objects did, in order (a module of its own: every isolate's copy of the Worker shares it). */
export const log: string[] = [];

/** What a test has `Probe` do with the hibernatable socket a `run` message reached. */
export const socketJob: { run(ws: { send(data: ArrayBuffer | ArrayBufferView): void }): void } = { run: () => {} };
