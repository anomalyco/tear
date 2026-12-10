import { state } from "./state.ts";

state.count++;
export const count = () => state.count;
