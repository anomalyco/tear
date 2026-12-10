/** A module the app loads twice, as two instances, by query (`./plugin.ts?v=a` and `?v=b`). */
export const url = import.meta.url;
export const state = { n: 0 };
