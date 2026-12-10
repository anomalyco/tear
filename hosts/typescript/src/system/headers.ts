import type { HeaderMap, HeaderValue } from "./protocol.ts";

/**
 * Web `Headers` as a message's header map: every `Set-Cookie` kept apart, in order
 * (`getSetCookie()`), and any other repeated header combined as `Headers` combines it.
 */
export function headerMapOf(h: Headers): HeaderMap {
  const out: Record<string, HeaderValue> = {};
  h.forEach((value, key) => {
    if (key !== "set-cookie") out[key] = value;
    else if (!(key in out)) {
      const all = h.getSetCookie();
      out[key] = all.length === 1 ? all[0]! : all;
    }
  });
  return out;
}

/** A message's header map as web `Headers`, every value appended in order. */
export function webHeaders(m: HeaderMap): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(m)) for (const one of headerValues(v)) out.append(k, one);
  return out;
}

/** A header's values, in order. */
export function headerValues(v: HeaderValue): readonly string[] {
  return typeof v === "string" ? [v] : v;
}

/**
 * Header `name`'s values (its name matched in any case), joined as `Headers.get` reads them: with
 * `; ` for `cookie`, `, ` for any other header. `undefined` if it isn't there.
 */
export function headerOf(m: HeaderMap, name: string): string | undefined {
  const target = name.toLowerCase();
  const values: string[] = [];
  for (const [k, v] of Object.entries(m)) if (k.toLowerCase() === target) values.push(...headerValues(v));
  return values.length === 0 ? undefined : values.join(target === "cookie" ? "; " : ", ");
}
