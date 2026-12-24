/** Captures and compares the process state a `js()` trial can change, for the trial-state fixtures. */
import { isTearKey, sameDescriptor } from "../../../../src/system/process-state.ts";

export interface ProcessState {
  readonly globals: ReadonlyMap<PropertyKey, PropertyDescriptor | undefined>;
  readonly envRef: NodeJS.ProcessEnv;
  readonly env: ReadonlyMap<string, string>;
  readonly listeners: ReadonlyMap<PropertyKey, readonly Function[]>;
}

export function captureProcessState(): ProcessState {
  const globals = new Map<PropertyKey, PropertyDescriptor | undefined>();
  for (const key of Reflect.ownKeys(globalThis)) {
    if (isTearKey(key)) continue;
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  const envRef = process.env;
  const env = new Map<string, string>();
  for (const [key, value] of Object.entries(envRef)) if (value !== undefined) env.set(key, value);
  const listeners = new Map<PropertyKey, readonly Function[]>();
  for (const event of process.eventNames()) listeners.set(event, [...(process.rawListeners(event) as Function[])]);
  return { globals, envRef, env, listeners };
}

export function diffProcessState(before: ProcessState, after: ProcessState): string[] {
  const diffs: string[] = [];
  if (after.envRef !== before.envRef) diffs.push("process.env reference");
  for (const [key, value] of before.env) {
    if (after.env.get(key) !== value) diffs.push(`env ${key}: ${value} -> ${String(after.env.get(key))}`);
  }
  for (const key of after.env.keys()) if (!before.env.has(key)) diffs.push(`env +${key}`);
  for (const [key, descriptor] of before.globals) {
    const current = after.globals.get(key);
    if (current === undefined) diffs.push(`global -${String(key)}`);
    else if (descriptor !== undefined && !sameDescriptor(descriptor, current)) diffs.push(`global ~${String(key)}`);
  }
  for (const key of after.globals.keys()) if (!before.globals.has(key)) diffs.push(`global +${String(key)}`);
  for (const event of new Set([...before.listeners.keys(), ...after.listeners.keys()])) {
    const a = before.listeners.get(event) ?? [];
    const b = after.listeners.get(event) ?? [];
    if (a.length !== b.length || a.some((fn, i) => fn !== b[i])) diffs.push(`listeners ${String(event)}: ${a.length} -> ${b.length}`);
  }
  return diffs;
}
