/** `Bun.serve`'s `routes`: matched and answered as Bun does. */

/** `false` sends the request on to `fetch`. For one method, it's as if the method weren't there. */
type Answer = ((this: unknown, req: Request, server: unknown) => unknown) | false;

export interface BunRoute {
  /** The path's parts: fixed, `:name`, or a last `*`. */
  readonly parts: readonly string[];
  /** `null`: any method. */
  readonly method: string | null;
  readonly answer: Answer;
}

interface CookieMap {
  toSetCookieHeaders(): string[];
}
interface BunApi {
  readonly CookieMap: new (header: string) => CookieMap;
  readonly hash: { xxHash64(data: ArrayBuffer): bigint };
}
const bun = () => (globalThis as unknown as { Bun: BunApi }).Bun;

const METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "CONNECT", "TRACE"];

/** The table in the order Bun tries it. A route tear can't serve (an HTML bundle, a file) throws `refuse(path)`. */
export function bunRoutes(table: object, refuse: (path: string) => Error): BunRoute[] {
  const routes: BunRoute[] = [];
  for (const [path, value] of Object.entries(table) as [string, unknown][]) {
    if (value === undefined) continue;
    if (!path.startsWith("/")) throw new TypeError(`Invalid route ${JSON.stringify(path)}. Path must start with '/'`);
    const parts = path.slice(1).split("/");
    const answer = answerOf(value);
    if (answer !== undefined) {
      routes.push({ parts, method: null, answer });
      continue;
    }
    const byMethod = (value ?? {}) as Record<string, unknown>;
    const methods = METHODS.filter((method) => byMethod[method] !== undefined);
    if (methods.length === 0) throw refuse(path);
    for (const method of methods) {
      const answer = answerOf(byMethod[method]);
      if (answer === undefined) throw refuse(path);
      if (answer === false) continue;
      routes.push({ parts, method, answer });
      if (method === "GET" && !byMethod["HEAD"]) routes.push({ parts, method: "HEAD", answer });
    }
  }
  // Part by part, a fixed one goes before a parameter, and that before `*`. Then a route for one
  // method goes before one for any, and the last one set wins.
  const rank = (r: BunRoute) => r.parts.map((p) => (p.startsWith("*") ? 2 : p.startsWith(":") ? 1 : 0)).join("") + (r.method === null ? " b" : " a");
  return routes.reverse().sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0));
}

function answerOf(value: unknown): Answer | undefined {
  if (value instanceof Response) return fixed(value.clone());
  return typeof value === "function" || value === false ? (value as Answer) : undefined;
}

/** A `Response` given as a route: the same one each time, with an `etag`, or a 304 to a client that has it. */
function fixed(kept: Response): Answer {
  return async (req) => {
    const res = kept.clone();
    const body: Blob & { name?: string } = await kept.clone().blob();
    // Bun gives a file no `etag`.
    if (body.size === 0 || body.name !== undefined) return res;
    if (!res.headers.has("etag")) res.headers.set("etag", `"${bun().hash.xxHash64(await body.arrayBuffer()).toString(16).padStart(16, "0")}"`);
    const bare = (tag: string) => tag.trim().replace(/^W\//, "").replaceAll('"', "");
    const known = (req.headers.get("if-none-match") ?? "").split(",").map(bare);
    const fresh = res.status === 200 && (req.method === "GET" || req.method === "HEAD") && (known.includes("*") || known.includes(bare(res.headers.get("etag")!)));
    return fresh ? new Response(null, { status: 304, headers: res.headers }) : res;
  };
}

/** The answer of the first route that matches `req`, which gets its `params` and `cookies`; `false` if none does. */
export function matchRoute(routes: readonly BunRoute[], req: Request): Answer {
  const path = new URL(req.url).pathname.slice(1).split("/");
  for (const { parts, method, answer } of routes) {
    if (method !== null && method !== req.method) continue;
    const params = paramsOf(parts, path);
    if (params === null) continue;
    if (answer !== false) bunRequest(req, params);
    return answer;
  }
  return false;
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

/** Makes `req` the `BunRequest` a route's handler gets. */
function bunRequest(req: Request, params: Record<string, string>): Request {
  const clone = req.clone.bind(req);
  const cookies = () => {
    const known = cookiesOf.get(req);
    if (known !== undefined) return known;
    const made = new (bun().CookieMap)(req.headers.get("cookie") ?? "");
    cookiesOf.set(req, made);
    return made;
  };
  return Object.defineProperties(req, { params: { value: params }, cookies: { get: cookies }, clone: { value: () => bunRequest(clone(), params) } });
}

/** `res` with a `set-cookie` for each change the handler made to `req.cookies`. */
export function withCookies(req: Request, res: Response): Response {
  const changed = cookiesOf.get(req)?.toSetCookieHeaders() ?? [];
  if (changed.length === 0) return res;
  const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
  for (const cookie of changed) out.headers.append("set-cookie", cookie);
  return out;
}
