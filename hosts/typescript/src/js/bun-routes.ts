/** `Bun.serve`'s `routes`: matched and answered as Bun does. */

/** `false` sends the request on to `fetch`. For one method, it's as if the method weren't there. */
type Answer = ((this: unknown, req: Request, server: unknown) => unknown) | false;

export interface BunRoute {
  /** The path's parts: fixed, `:name`, or a last `*`. */
  readonly parts: readonly string[];
  /** `null`: any method. */
  readonly method: string | null;
  readonly answer: Answer;
  /** The path as Bun tells it from others: without the names of its parameters, but with that of its `*`. */
  readonly place: string;
  /** The most specific path goes first, and then the one Bun sets first. */
  readonly rank: string;
  /** Whether Bun routes WebSocket upgrades through this entry. */
  readonly upgrade?: boolean;
  /** Whether this entry applies only to WebSocket upgrades (Bun's `/*` upgrade fallback when `/*` is a `Response`). */
  readonly upgradeOnly?: boolean;
  /** Normalized tail after a non-final `*` that reserves `place` in Bun's router without answering itself. */
  readonly hold?: string;
}

interface CookieMap extends Iterable<string[]> {
  toSetCookieHeaders(): string[];
}
interface BunApi {
  readonly CookieMap: new (init: string | string[][]) => CookieMap;
  /** The value of a promise that has settled, else the promise. */
  peek<T>(promise: Promise<T>): T | Promise<T>;
  readonly hash: { xxHash64(data: ArrayBuffer): bigint };
}
const bun = () => (globalThis as unknown as { Bun: BunApi }).Bun;

const METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "CONNECT", "TRACE"];

/** The table by `rank`. A route tear can't serve (an HTML bundle, a file) throws `refuse(path)`. */
export function bunRoutes(table: object, refuse: (path: string) => Error): BunRoute[] {
  const routes: BunRoute[] = [];
  let hasRootHttp = false;
  let hasRootUpgrade = false;
  const add = (parts: string[], method: string | null, answer: Answer, value: unknown) => {
    // Part by part, a fixed one goes before a parameter, and that before `*`. Of the same shape, Bun
    // sets the handlers first, then each `false`, then each `Response`. A `*` before the last part
    // never matches, but still reserves its wildcard node in Bun's router.
    const star = parts.findIndex((p, i) => i < parts.length - 1 && p.startsWith("*"));
    const hold = star !== -1 ? parts.slice(star + 1).map((p) => (p.startsWith(":") ? ":" : p)).join("/") : undefined;
    const effective = hold !== undefined ? parts.slice(0, star + 1) : parts;
    const path = effective.map((p) => (p.startsWith("*") ? 2 : p.startsWith(":") ? 1 : 0)).join("");
    const kind = value instanceof Response ? 2 : value === false ? 1 : 0;
    const place = effective.map((p) => (p.startsWith(":") ? ":" : p)).join("/");
    routes.push({ parts: effective, method, answer, place, rank: `${path} ${kind}`, upgrade: kind === 0, hold });
  };
  for (const [path, value] of Object.entries(table) as [string, unknown][]) {
    if (value === undefined) continue;
    if (!path.startsWith("/")) throw new TypeError(`Invalid route ${JSON.stringify(path)}. Path must start with '/'`);
    if (/[^\0-\x7f]/.test(path)) throw new TypeError(`Invalid route ${JSON.stringify(path)}. Please encode all non-ASCII characters in the path.`);
    const parts = path.slice(1).split("/");
    const answer = answerOf(value);
    if (answer !== undefined) {
      // All but a handler get a route for HEAD too. For any method, `"/*": false` is Bun's own `/*` fallback, set last.
      if (typeof value !== "function") add(parts, "HEAD", answer, value);
      if (path === "/*" && value !== false) {
        hasRootHttp = true;
        if (typeof value === "function") hasRootUpgrade = true;
      }
      if (path !== "/*" || value !== false) add(parts, null, answer, value);
      continue;
    }
    const byMethod = (value ?? {}) as Record<string, unknown>;
    const methods = typeof value === "object" && value !== null ? METHODS.filter((method) => Object.hasOwn(value, method)) : [];
    if (methods.length === 0) throw refuse(path);
    for (const method of methods) {
      const value = byMethod[method];
      const answer = answerOf(value);
      if (answer === undefined && typeof value === "object" && value !== null) throw refuse(path);
      // Bun skips a method set to anything else.
      if (!answer) continue;
      add(parts, method, answer, value);
      if (method === "GET" && (!Object.hasOwn(byMethod, "HEAD") || !answerOf(byMethod["HEAD"]))) add(parts, "HEAD", answer, value);
    }
  }
  if (!hasRootHttp || !hasRootUpgrade) {
    routes.push({
      parts: ["*"],
      method: null,
      answer: false,
      place: "*",
      rank: "2 3",
      upgrade: !hasRootUpgrade,
      upgradeOnly: hasRootHttp,
    });
  }
  return routes.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
}

function answerOf(value: unknown): Answer | undefined {
  if (value instanceof Response) return fixed(value.clone());
  return typeof value === "function" || value === false ? (value as Answer) : undefined;
}

/** A `Response` given as a route: the same one each time, or a 304 to a client that has it. */
function fixed(kept: Response): Answer {
  const body = bun().peek<Blob & { name?: string }>(kept.clone().blob());
  if (body instanceof Promise) {
    // The stream may fail later.
    body.catch(() => {});
    throw new TypeError("Body must be fully buffered before it can be used in a static route");
  }
  // Bun makes no `etag` for an empty body, or for one read from disk: a `Bun.file`, whose name is its path.
  const tagged = body.size > 0 && (body.name === undefined || body instanceof File);
  return async (req) => {
    const res = kept.clone();
    if (tagged && !res.headers.has("etag")) res.headers.set("etag", `"${bun().hash.xxHash64(await body.arrayBuffer()).toString(16).padStart(16, "0")}"`);
    const fresh = res.status === 200 && (req.method === "GET" || req.method === "HEAD") && hasTag(req.headers.get("if-none-match"), res.headers.get("etag"));
    return fresh ? new Response(null, { status: 304, headers: res.headers }) : res;
  };
}

/** Whether an `if-none-match` header has `etag`, weak or not. A comma in quotes is part of a tag. */
function hasTag(header: string | null, etag: string | null): boolean {
  if (header === "*") return true;
  if (header === null || !etag) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\/\s*/, "").replace(/^"(.*)"$/, "$1");
  return (header.match(/(?:"[^"]*(?:"|$)|[^",])+/g) ?? []).map(bare).includes(bare(etag));
}

/** The answer of the route Bun picks for `req`, which gets its `params` and `cookies`; `false` if none matches. */
export function matchRoute(routes: readonly BunRoute[], req: Request, upgrade = false): Answer {
  const path = new URL(req.url).pathname.slice(1).split("/");
  // Bun keeps a route for each method and one for any at each place, and asks the first place. Setting
  // one again replaces it, and moves the place to the end if it has no other route or child node.
  // WebSocket upgrades share one slot for GET and any-method handlers, skipping Responses and `false`.
  const places = new Map<string, Map<string | null, BunRoute | null>>();
  for (const route of routes) {
    if (upgrade ? !route.upgrade : route.upgradeOnly) continue;
    if ((route.method !== null && route.method !== req.method) || paramsOf(route.parts, path) === null) continue;
    const place = places.get(route.place) ?? new Map<string | null, BunRoute | null>();
    const method = upgrade ? null : route.method;
    const slot = route.hold !== undefined ? `${method ?? ""}/${route.hold}` : method;
    if (place.delete(slot) && place.size === 0) places.delete(route.place);
    places.set(route.place, place.set(slot, route.hold !== undefined ? null : route));
  }
  let route: BunRoute | null | undefined;
  for (const place of places.values()) {
    route = upgrade ? place.get(null) : (place.get(req.method) ?? place.get(null));
    if (route) break;
  }
  if (!route?.answer) return false;
  bunRequest(req, paramsOf(route.parts, path)!);
  return route.answer;
}

function paramsOf(parts: readonly string[], path: readonly string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (const [i, part] of parts.entries()) {
    const at = path[i];
    if (at === undefined) return null;
    if (part.startsWith("*")) return i === parts.length - 1 ? params : null;
    if (part.startsWith(":")) {
      if (at === "") return null;
      params[part.slice(part.lastIndexOf(":") + 1)] = decoded(at);
    } else if (part !== at) return null;
  }
  return path.length === parts.length ? params : null;
}

/** Percent-decoded. A `%` that isn't an escape stays, as in Bun 1.5. */
function decoded(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString());
}

/** The cookies of the requests whose handler read them: what it changes goes out with the response. */
const cookiesOf = new WeakMap<Request, CookieMap>();

/** Makes `req` the `BunRequest` a route's handler gets. Its clones start with the cookies it has by then. */
function bunRequest(req: Request, params: Record<string, string>): Request {
  const clone = req.clone.bind(req);
  const cookies = () => {
    const known = cookiesOf.get(req);
    if (known !== undefined) return known;
    const made = new (bun().CookieMap)(req.headers.get("cookie") ?? "");
    cookiesOf.set(req, made);
    return made;
  };
  const cloned = () => {
    const copy = bunRequest(clone(), params);
    const known = cookiesOf.get(req);
    if (known !== undefined) cookiesOf.set(copy, new (bun().CookieMap)([...known]));
    return copy;
  };
  return Object.defineProperties(req, { params: { value: params }, cookies: { get: cookies }, clone: { value: cloned } });
}

/** `res` with a `set-cookie` for each change the handler made to `req.cookies`. */
export function withCookies(req: Request, res: Response): Response {
  const changed = cookiesOf.get(req)?.toSetCookieHeaders() ?? [];
  if (changed.length === 0) return res;
  const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
  for (const cookie of changed) out.headers.append("set-cookie", cookie);
  return out;
}
