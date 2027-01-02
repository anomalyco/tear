/**
 * tear's own `process` listeners. Each is marked with whether tear still wants it, so restoring a
 * trial's listeners (`process-state.ts`) puts back one the app removed, but not one tear removed.
 * Imports nothing, so `record/` can use it without capturing the raw primitives.
 */
const WANTED = Symbol.for("@tear/host/listener");

type Listener = (...args: any[]) => void;

function mark(fn: Listener, wanted: boolean): void {
  (fn as unknown as Record<symbol, boolean>)[WANTED] = wanted;
}

export function addTearListener(event: string, fn: Listener, opts?: { once?: boolean }): void {
  mark(fn, true);
  if (opts?.once === true) process.once(event, fn);
  else process.on(event, fn);
}

export function removeTearListener(event: string, fn: Listener): void {
  mark(fn, false);
  process.off(event, fn);
}

/** Whether tear still wants its listener `fn`, or undefined for a listener that isn't tear's. */
export function tearWants(fn: Function): boolean | undefined {
  return Object.getOwnPropertyDescriptor(fn, WANTED)?.value as boolean | undefined;
}
