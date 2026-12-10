/** The app's entry: its state lives in a module of its own, imported statically. */
import { state } from "./state.ts";

state.loads += 1;

export function bump(): number {
  return ++state.count;
}

export function seen(): { count: number; loads: number; mainUrl: string } {
  return { count: state.count, loads: state.loads, mainUrl: import.meta.url };
}

/** The plugin by two queries (one with a fragment): two instances, each keeping its URL. */
export async function plugins(): Promise<{ urls: string[]; v: (string | null)[]; hashes: string[]; distinct: boolean }> {
  const spec = "./plugin.ts";
  const a = (await import(`${spec}?v=a#top`)) as typeof import("./plugin.ts");
  const b = (await import(`${spec}?v=b`)) as typeof import("./plugin.ts");
  a.state.n += 1;
  const urls = [a.url, b.url].map((u) => new URL(u));
  return { urls: [a.url, b.url], v: urls.map((u) => u.searchParams.get("v")), hashes: urls.map((u) => u.hash), distinct: a.state !== b.state && b.state.n === 0 };
}
