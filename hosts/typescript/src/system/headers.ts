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

/** The headers that make a request a WebSocket handshake: the receiver writes them itself. */
const HANDSHAKE = new Set(["upgrade", "connection", ...["key", "version", "extensions", "protocol", "accept"].map((k) => `sec-websocket-${k}`)]);

/** A WebSocket handshake's own headers (`authorization`, `cookie`), as a `ws-open` carries them. */
export function handshakeHeaders(h: Headers): { headers?: HeaderMap } {
  const own = Object.entries(headerMapOf(h)).filter(([k]) => !HANDSHAKE.has(k));
  return own.length === 0 ? {} : { headers: Object.fromEntries(own) };
}

/** A message's header map as web `Headers`, every value appended in order. */
export function webHeaders(m: HeaderMap): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(m)) for (const one of headerValues(v)) out.append(k, one);
  return out;
}

/** The subprotocols a `sec-websocket-protocol` header's value lists. */
export function protocolsOf(value: string | null | undefined): string[] {
  return (value ?? "").split(",").map((p) => p.trim()).filter((p) => p !== "");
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
