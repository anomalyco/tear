import { state } from "./state.ts";

state.loads += 1;

export const bump = (): number => ++state.count;
export const seen = () => ({ count: state.count, loads: state.loads });
