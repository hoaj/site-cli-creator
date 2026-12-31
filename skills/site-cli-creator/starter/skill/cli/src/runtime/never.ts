// site.never: requests this CLI must never send, whatever a command, a Contract or --confirm says
// (SPEC §6). The runtime refuses a matching request before it leaves (call, every fetch the Client
// makes, the hooks' ctx.fetch), check refuses a registry holding one and aborts it in a trigger,
// regen refuses the Contract, and tests/never-sent.test.ts fails the plugin's CI.
import { ContractError, type Surface } from "./envelope";
import { stripNoise, topLevelDefinitions } from "./graphql";
import { onSiteDomain, siteDomain } from "./hosts";
import type { Method, Operation } from "./operation";
import type { Auth, Env, Fetch, NeverRule, Site } from "./site";

const METHODS: string[] = ["GET", "POST", "PUT", "PATCH", "DELETE"] satisfies Method[];
const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;
const HOST_NAME = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i;
/** A path segment that stands for exactly one segment, the Contract's path-variable spelling. */
const SEGMENT = /^:[A-Za-z_][A-Za-z0-9_]*$/;

/** Problems with site.never, for siteProblems. */
export function neverListProblems(list: unknown): string[] {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return ["never must be a list of { method?, host?, path, except?, why } or { graphql, why }"];
  const out: string[] = [];
  list.forEach((raw, i) => {
    const at = `never[${i}]`;
    if (!raw || typeof raw !== "object") return out.push(`${at} must be { method?, host?, path, except?, why } or { graphql, why }`);
    const r = raw as Record<string, unknown>;
    if (typeof r.why !== "string" || r.why.trim() === "") out.push(`${at} needs a why: what the request does and why the CLI never sends it`);
    const hasPath = r.path !== undefined;
    const hasGraphql = r.graphql !== undefined;
    if (!hasPath && !hasGraphql) return out.push(`${at} needs a path or a graphql name`);
    if (hasPath && hasGraphql) return out.push(`${at} takes a path or a graphql name, not both`);
    const pathOnly = hasGraphql ? ["method", "host", "except"].find((key) => r[key] !== undefined) : undefined;
    if (pathOnly) return out.push(`${at}.${pathOnly} goes only with a path: a graphql entry matches every request that carries the name`);
    if (hasPath && !(typeof r.path === "string" && r.path.startsWith("/"))) out.push(`${at}.path must start with /`);
    else if (hasPath && /[?#]/.test(r.path as string)) out.push(`${at}.path is a URL path only: no ? or # (the query string and fragment are never matched)`);
    if (r.method !== undefined && !(typeof r.method === "string" && METHODS.includes(r.method))) out.push(`${at}.method must be GET, POST, PUT, PATCH or DELETE`);
    if (r.host !== undefined && !(typeof r.host === "string" && HOST_NAME.test(r.host))) out.push(`${at}.host must be a host name such as www.example.com: no scheme, port, path or *`);
    if (r.except !== undefined && !Array.isArray(r.except)) out.push(`${at}.except must be a list of paths, each starting with /`);
    else if (Array.isArray(r.except)) {
      r.except.forEach((e, j) => {
        if (!(typeof e === "string" && e.startsWith("/"))) out.push(`${at}.except[${j}] must start with /`);
        else if (/[?#]/.test(e)) out.push(`${at}.except[${j}] is a URL path only: no ? or # (the query string and fragment are never matched)`);
      });
    }
    if (hasGraphql && !(typeof r.graphql === "string" && GRAPHQL_NAME.test(r.graphql))) out.push(`${at}.graphql must be a GraphQL operation name`);
  });
  return out;
}

/**
 * How a rule is named in messages, help and SKILL.md: `POST /api/order/place*`, `/api/x` (any method),
 * `POST /1/indexes/:index on search.example.com`, `POST /* except /api/search`, `GraphQL PlaceOrder`.
 */
export function neverRuleLabel(rule: NeverRule): string {
  if (rule.graphql !== undefined) return `GraphQL ${rule.graphql}`;
  const host = rule.host ? ` on ${rule.host}` : "";
  const except = rule.except?.length ? ` except ${rule.except.join(", ")}` : "";
  return `${rule.method ? `${rule.method} ` : ""}${rule.path}${host}${except}`;
}

export const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const globs = new Map<string, RegExp>();

/** A path glob as a RegExp over a whole path: `*` is any run of characters, `/` included; a whole `:name` segment is one segment (`[^/]+`); case-insensitive. Compiled once. */
function globRe(path: string): RegExp {
  let re = globs.get(path);
  if (!re) {
    const segments = path.replace(/\/+$/, "").split("/");
    re = new RegExp(`^${segments.map((s) => (SEGMENT.test(s) ? "[^/]+" : s.split("*").map(escapeRegExp).join(".*"))).join("/")}/?$`, "i");
    globs.set(path, re);
  }
  return re;
}

/**
 * A request path as a server may read it: percent-escapes decoded (an encoded `/` included), repeated
 * slashes collapsed and `.`/`..` segments resolved, so a variable holding `x/../../order/place` does
 * not walk past a rule. With `keepSlash` an encoded `/` stays encoded inside its segment, as a server
 * that splits before it decodes reads it.
 */
function normalPath(pathname: string, keepSlash = false): string {
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const p = keepSlash ? pathname.split(/(%2f)/i).map((s, i) => (i % 2 ? s : decode(s))).join("") : decode(pathname);
  const segments: string[] = [];
  for (const segment of p.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment !== "." && segment !== "") segments.push(segment);
  }
  return `/${segments.join("/")}${segments.length > 0 && p.endsWith("/") ? "/" : ""}`;
}

const methodMatches = (rule: NeverRule, method: string) => !rule.method || rule.method === method.toUpperCase();
const nameMatches = (rule: NeverRule, names: string[]) => rule.graphql !== undefined && names.some((n) => n.toLowerCase() === rule.graphql!.toLowerCase());
/** A host name as DNS reads it: lower-case, one trailing dot dropped (`search.example.com.` is `search.example.com`). */
const bareHost = (host: string) => host.toLowerCase().replace(/\.$/, "");
const originHost = (site: Site) => (URL.canParse(site.origin) ? bareHost(new URL(site.origin).hostname) : "");
/** The effective origin's host under SITE_CLI_TEST=1 with SITE_CLI_ORIGIN (effectiveOrigin in site.ts, which never.ts cannot import: site.ts imports never.ts), else undefined. */
const testOriginHost = (env: Env) => {
  const origin = env.SITE_CLI_TEST === "1" ? env.SITE_CLI_ORIGIN : undefined;
  return origin && URL.canParse(origin) ? bareHost(new URL(origin).hostname) : undefined;
};
const hostMatches = (rule: NeverRule, hosts: string[]) => rule.host === undefined || hosts.includes(bareHost(rule.host));
const pathMatches = (rule: NeverRule, path: string) => globRe(rule.path!).test(path) && !(rule.except ?? []).some((e) => globRe(e).test(path));
/** A path rule holds when it matches any form of the path, with no except entry covering that same form. */
const ruleMatches = (rule: NeverRule, method: string, hosts: string[], paths: string[], names: string[]) =>
  rule.path !== undefined ? methodMatches(rule, method) && hostMatches(rule, hosts) && paths.some((p) => pathMatches(rule, p)) : nameMatches(rule, names);

/**
 * The root fields of every mutation in a GraphQL document, aliases resolved: `placeOrder` in
 * `mutation X { done: placeOrder(cartId: $c) { id } }`. A client names its operation as it likes, so
 * a rule must also see what the mutation does. Fragment spreads at the root are not followed.
 */
function mutationRootFields(query: string): string[] {
  const code = stripNoise(query);
  const out: string[] = [];
  const token = /(\.\.\.\s*(?:on\s+)?|@)?([_A-Za-z][_0-9A-Za-z]*)(\s*:)?/y;
  let depth = 0;
  let parens = 0;
  let top = "";
  let inMutation = false;
  for (let i = 0; i < code.length; ) {
    const ch = code[i]!;
    if (ch === "(") parens++;
    else if (ch === ")") parens = Math.max(0, parens - 1);
    else if (parens > 0) {
      // arguments and variable definitions: no fields
    } else if (ch === "{") {
      if (depth === 0) {
        inMutation = /\bmutation\b/.test(top);
        top = "";
      }
      depth++;
    } else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0) top += ch;
    else if (depth === 1 && inMutation && /[_A-Za-z.@]/.test(ch)) {
      token.lastIndex = i;
      const m = token.exec(code);
      if (m) {
        if (!m[1] && !m[3]) out.push(m[2]!); // a field; `alias:` is skipped, its field comes next
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
  return out;
}

/**
 * The names a GraphQL document carries: its operationName, every definition's name in its query, and
 * every mutation's root fields.
 */
function graphqlNames(doc: unknown): string[] {
  if (!doc || typeof doc !== "object") return [];
  const d = doc as { operationName?: unknown; query?: unknown };
  const names: string[] = [];
  if (typeof d.operationName === "string") names.push(d.operationName);
  if (typeof d.query === "string") {
    for (const def of topLevelDefinitions(stripNoise(d.query))) if (def.name) names.push(def.name);
    names.push(...mutationRootFields(d.query));
  }
  return names;
}

const rules = (site: Site): NeverRule[] => (Array.isArray(site.never) ? site.never : []);

/** The operation names a JSON text carries (a document or a batch); [] when it is no JSON. */
function jsonNames(text: string): string[] {
  try {
    const parsed = JSON.parse(text);
    return (Array.isArray(parsed) ? parsed : [parsed]).flatMap(graphqlNames);
  } catch {
    return [];
  }
}

/**
 * The operation names a request body carries: JSON (a document or a batch), else a form's fields
 * (`operationName`, `query`, and a multipart request's `operations` JSON) or a raw GraphQL document.
 */
function bodyNames(body: string): string[] {
  const json = jsonNames(body);
  if (json.length > 0) return json;
  const form = new URLSearchParams(body);
  const operations = form.get("operations");
  return [
    ...graphqlNames({ operationName: form.get("operationName") ?? undefined, query: form.get("query") ?? undefined }),
    ...(operations ? jsonNames(operations) : []),
    ...graphqlNames({ query: body }),
  ];
}

/**
 * The rule a request breaks, if any: a path rule by method and path, on the rule's host (one trailing
 * dot ignored; any host without one; a request to the test origin under SITE_CLI_ORIGIN counts as on
 * the origin's host) and not on a path an except entry covers; a GraphQL rule by any operation name the
 * request carries (a JSON body or batch, a form body, a raw GraphQL body, or a GET's query string).
 */
export function forbiddenRequest(site: Site, req: { method: string; url: string; body?: string }, env: Env = process.env): NeverRule | undefined {
  const list = rules(site);
  if (list.length === 0) return undefined;
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return undefined;
  }
  const paths = [normalPath(url.pathname), normalPath(url.pathname, true)];
  const host = bareHost(url.hostname);
  const hosts = host === testOriginHost(env) ? [host, originHost(site)] : [host];
  // Names are read only when a GraphQL rule needs them: most requests are no GraphQL.
  const names: string[] = [];
  if (list.some((r) => r.graphql !== undefined)) {
    const op = url.searchParams.get("operationName");
    if (op) names.push(op);
    const query = url.searchParams.get("query");
    if (query) names.push(...graphqlNames({ query }));
    if (req.body) names.push(...bodyNames(req.body));
  }
  return list.find((r) => ruleMatches(r, req.method, hosts, paths, names));
}

/**
 * The rule an Operation's declared request breaks, if any, on the host it is sent to: its rest.host when it
 * names one (#263), else the origin's. A REST template matches
 * when the rule's glob covers the template as written (`/api/orders/*` and `/api/orders/:x` cover
 * `/api/orders/:id`); an except entry that covers the template lets it pass. A template that only
 * some variables fill to a forbidden path (`/api/order/:step` with step "place") is left to the
 * runtime, which checks the request it builds: refusing it here would refuse every read of
 * `/api/order/:id` as well. A GraphQL Operation is a POST to site.graphqlPath carrying its name and
 * every definition in its query.
 */
export function forbiddenOperation(site: Site, op: Operation): NeverRule | undefined {
  const list = rules(site);
  const hosts = [originHost(site)];
  if (op.graphql !== undefined) {
    const names = [op.name, ...graphqlNames({ query: op.graphql })];
    const path = site.graphqlPath ?? "/graphql";
    return list.find((r) => ruleMatches(r, "POST", hosts, [path], names));
  }
  if (!op.rest) return undefined;
  const { method, path, host } = op.rest;
  return list.find((r) => ruleMatches(r, method, typeof host === "string" ? [bareHost(host)] : hosts, [path], []));
}

const describeRule = (rule: NeverRule) => `${neverRuleLabel(rule)} (${rule.why})`;

/** One line per Operation whose declared request site.never forbids. */
export function neverProblems(site: Site, operations: Operation[]): string[] {
  return operations.flatMap((op) => {
    const rule = forbiddenOperation(site, op);
    return rule ? [`${op.name} matches site.never ${describeRule(rule)}`] : [];
  });
}

/** A token of TypeScript source, comments left out: a string or template literal (`text` without its quotes), a regex literal, a word or one punctuation character. */
type Token = { kind: "string" | "regex" | "word" | "punct"; text: string; at: number; end: number };

/** Words after which a `/` opens a regex literal, not a division (as it does after any punctuation but `)` and `]`: after a block's `}` it starts a statement). */
const BEFORE_REGEX = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "instanceof", "yield", "await"]);

/** Where the string or template literal that opens at `i` ends (after its closing quote). A template's `${…}` may hold strings and braces. */
function literalEnd(text: string, i: number): number {
  const quote = text[i]!;
  for (let j = i + 1; j < text.length; j++) {
    const ch = text[j]!;
    if (ch === "\\") j++;
    else if (ch === quote) return j + 1;
    else if (ch === "\n" && quote !== "`") return j;
    else if (quote === "`" && ch === "$" && text[j + 1] === "{") {
      for (let depth = 0, k = j + 1; k < text.length; k++) {
        const c = text[k]!;
        if (c === '"' || c === "'" || c === "`") k = literalEnd(text, k) - 1;
        else if (c === "{") depth++;
        else if (c === "}" && --depth === 0) {
          j = k;
          break;
        }
      }
    }
  }
  return text.length;
}

/** Where the regex literal that opens at `i` ends (after its flags). */
function regexEnd(text: string, i: number): number {
  let inClass = false;
  for (let j = i + 1; j < text.length; j++) {
    const ch = text[j]!;
    if (ch === "\\") j++;
    else if (ch === "\n") return j;
    else if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      let k = j + 1;
      while (k < text.length && /[a-z]/i.test(text[k]!)) k++;
      return k;
    }
  }
  return text.length;
}

/** The tokens of a source text, so the CI scan reads its string literals and not its comments, regexes or other text. */
function tokens(text: string): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < text.length; ) {
    const ch = text[i]!;
    const prev = out[out.length - 1];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (text.startsWith("//", i) || text.startsWith("/*", i)) {
      const close = text.indexOf(text[i + 1] === "/" ? "\n" : "*/", i + 2);
      i = close === -1 ? text.length : close + (text[i + 1] === "/" ? 0 : 2);
      continue;
    }
    let kind: Token["kind"] = "punct";
    let end = i + 1;
    if (ch === '"' || ch === "'" || ch === "`") {
      kind = "string";
      end = literalEnd(text, i);
    } else if (ch === "/" && (!prev || (prev.kind === "punct" && !")]".includes(prev.text)) || (prev.kind === "word" && BEFORE_REGEX.has(prev.text)))) {
      kind = "regex";
      end = regexEnd(text, i);
    } else if (/[\w$]/.test(ch)) {
      kind = "word";
      while (end < text.length && /[\w$]/.test(text[end]!)) end++;
    }
    const closed = kind === "string" && end - 1 > i && text[end - 1] === ch;
    out.push({ kind, text: kind === "string" ? text.slice(i + 1, closed ? end - 1 : end) : text.slice(i, end), at: i, end });
    i = end;
  }
  return out;
}

const isPunct = (t: Token | undefined, chars: string) => t?.kind === "punct" && chars.includes(t.text);

/**
 * The request paths a source text names: each string literal that is a path, or a URL or a template
 * whose origin (a scheme and host, or a leading `${…}`) is taken off, cut at `?` or `#`, with no space
 * in it outside a `${…}`. `at` is where the literal stands. A URL's host is kept; a path or a template
 * led by `${…}` has none (the origin's). Comments, regexes, other text and a
 * literal like `//host`, `../lib/x` or a message with a path in it name none.
 */
function sourcePaths(toks: Token[]): { path: string; at: number; host?: string }[] {
  const out: { path: string; at: number; host?: string }[] = [];
  for (const t of toks) {
    if (t.kind !== "string") continue;
    const origin = /^[a-z][a-z0-9+.-]*:\/\/([^/]*)/i.exec(t.text);
    const rest = (origin ? t.text.slice(origin[0].length) : t.text).replace(/^(?:\$\{[^}]*\})+/, "");
    if (!rest.startsWith("/") || rest.startsWith("//")) continue;
    const path = rest.split(/[?#]/)[0]!;
    if (!/\s/.test(path.replace(/\$\{[^}]*\}/g, ""))) out.push({ path: path.replace(/\/{2,}/g, "/"), at: t.at, host: origin ? hostOf(origin[1]!) : undefined });
  }
  return out;
}

/** The host name of a URL literal's authority; undefined when a `${…}` is in it. */
const hostOf = (authority: string) =>
  authority.includes("${") || !URL.canParse(`http://${authority}`) ? undefined : bareHost(new URL(`http://${authority}`).hostname);

const METHOD = /^(GET|POST|PUT|PATCH|DELETE)$/i;
/** How far from a path a quoted method may stand to be that request's method (a Contract's rest, a fetch's init). */
const METHOD_REACH = 200;

/** The method a path in source is sent with: the nearest quoted method within METHOD_REACH, else GET (fetch's default). */
function methodNear(toks: Token[], at: number): string {
  let best: { method: string; distance: number } | undefined;
  for (const t of toks) {
    if (t.kind !== "string" || !METHOD.test(t.text)) continue;
    const distance = Math.abs(t.at - at);
    if (distance <= METHOD_REACH && (!best || distance < best.distance)) best = { method: t.text.toUpperCase(), distance };
  }
  return best?.method ?? "GET";
}

/**
 * Whether a source text names GraphQL `name`: in a string literal after `query`, `mutation` or `subscription`, or as a
 * quoted operationName value (an object's, or in a literal that holds a JSON body).
 */
function namesGraphql(toks: Token[], name: string): boolean {
  const n = escapeRegExp(name);
  const inLiteral = new RegExp(`\\b(?:query|mutation|subscription)\\s+${n}(?![\\w$])|\\boperationName["']?\\s*:\\s*["'\`]${n}["'\`]`, "i");
  const isName = (t: Token | undefined) => t?.kind === "string" && t.text.toLowerCase() === name.toLowerCase();
  return toks.some(
    (t, i) => (t.kind === "string" && inLiteral.test(t.text)) || (t.text === "operationName" && t.kind !== "regex" && isPunct(toks[i + 1], ":") && isName(toks[i + 2])),
  );
}

/**
 * One line per source file that names a request site.never forbids, matched as the runtime would,
 * in its string literals only (a comment, a regex or a division names no request):
 * - a path rule: a request path a literal holds (sourcePaths), on the rule's host (a literal URL's
 *   host, else the origin's), that the rule's glob covers and none of its except entries, the same
 *   anchored, case-insensitive glob the runtime uses (`*` covers `:id` and `${id}` written in a
 *   template, and `/*` every path), and for a rule with a method, sent with that method: the quoted
 *   method nearest to it, else GET. So a GET of /api/cart next to a POST /api/cart rule, or a POST of
 *   another path in the same file, is no match;
 * - a GraphQL rule: its name after `query`, `mutation` or `subscription`, or quoted as an
 *   operationName, case-insensitive. A field or a path holding the same word is no match.
 * A best effort before release: the runtime refuses every real request either way.
 */
export function neverInSource(site: Site, files: { path: string; text: string }[]): string[] {
  const list = rules(site);
  const home = originHost(site);
  return files.flatMap((f) => {
    const toks = tokens(f.text);
    const paths = sourcePaths(toks);
    return list
      .filter((rule) => {
        if (rule.path === undefined) return namesGraphql(toks, rule.graphql!);
        return paths.some((p) => hostMatches(rule, [p.host ?? home]) && pathMatches(rule, p.path) && (!rule.method || methodNear(toks, p.at) === rule.method));
      })
      .map((rule) => `${f.path} names ${describeRule(rule)}`);
  });
}

/**
 * A request site.never forbids, refused before it left. A bug in the plugin (a Contract or a command
 * that should not exist), so main reports it with exit 1; its message names only the rule.
 */
export class NeverSent extends ContractError {
  readonly rule: NeverRule;
  /** The Operation whose own request it was; undefined for a hook's request or a redirect hop. */
  readonly operation?: string;
  /**
   * `called`: the request of a WebMCP Operation's tool once called (webmcp.ts), which may have sent others first; for a
   * write the Client marks it not sent again.
   */
  constructor(rule: NeverRule, operation?: string, called = false) {
    super(
      called
        ? `${operation}'s tool made a request site.never forbids (${neverRuleLabel(rule)}: ${rule.why}). That request was not sent, but the tool had already run and may have sent others.`
        : `${operation ?? "A request"} is a request site.never forbids (${neverRuleLabel(rule)}: ${rule.why}), so nothing was sent.`,
    );
    this.name = "NeverSent";
    this.rule = rule;
    this.operation = operation;
  }
}

/** A request body as text, for matching: strings, forms, FormData's text fields, Blobs and buffers. A stream is not read. */
async function bodyText(body: RequestInit["body"], request: Request | undefined): Promise<string | undefined> {
  if (body === undefined || body === null) return request ? request.clone().text().catch(() => undefined) : undefined;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof FormData) {
    const fields: [string, string][] = [];
    body.forEach((v, k) => typeof v === "string" && fields.push([k, v]));
    return new URLSearchParams(fields).toString();
  }
  if (body instanceof Blob) return body.text();
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
  return undefined;
}

const MAX_HOPS = 20;
const GUARDED = Symbol("site.never guard");
const isGuarded = (f: Fetch) => (f as { [GUARDED]?: true })[GUARDED] === true;

/** Headers that describe a body: dropped when a redirect turns the request into a GET, as fetch does. */
const BODY_HEADERS = ["content-type", "content-length", "content-encoding", "content-language", "content-location"];


/**
 * The headers a redirect hop from `from` to `next` goes without, as fetch's: a hop to another origin without
 * `authorization` and `proxy-authorization`; one off the site's domain (`domain`, siteDomain), or from https to
 * http, also without the cookie. guardFetch and the Client's fetchFollowing (site.redirectHosts) both drop them.
 */
export function hopDrops(from: URL, next: URL, domain: string): string[] {
  if (next.origin === from.origin) return [];
  const auth = ["authorization", "proxy-authorization"];
  return !onSiteDomain(domain, next.hostname) || (from.protocol === "https:" && next.protocol !== "https:") ? [...auth, "cookie"] : auth;
}

/** `to` (a fetch that only adds headers around `from`) is as guarded as `from` is, so guardFetch leaves it as it is. */
export function keepGuard(from: Fetch, to: Fetch): Fetch {
  if (isGuarded(from)) Object.defineProperty(to, GUARDED, { value: true });
  return to;
}

/**
 * A fetch that refuses what site.never forbids: the Client wraps every fetch it makes with it (the
 * Operations', the hooks' ctx.fetch, login.refresh.renew's). Redirects are followed by hand, as fetch
 * would follow them, so every hop is checked before it is sent:
 * - 303 (but after HEAD), and 301/302 after a POST, go on as a GET without the body or its headers;
 * - a hop to another origin goes without `authorization`, as fetch's; one off the site's domain, or
 *   from https to http, also without the cookie;
 * - a caller's own `redirect: "manual"` or "error" is kept (the Client's fetchFollowing).
 * The answer is fetch's: `redirected` and `url` set after a redirect, a TypeError after 20 hops or
 * on a 307/308 that would resend a stream body, every hop's body cancelled, the request's signal kept.
 * `onRefuse` hears of each refusal, even one the caller then catches. `origin` is the effective one
 * (its domain keeps the session's headers). A fetch already guarded is returned as it is.
 */
export function guardFetch(site: Site, fetch: Fetch, onRefuse?: (refused: NeverSent) => void, origin: string = site.origin): Fetch {
  if (rules(site).length === 0 || isGuarded(fetch)) return fetch;
  const refuse = (req: { method: string; url: string; body?: string }) => {
    const rule = forbiddenRequest(site, req);
    if (!rule) return;
    const refused = new NeverSent(rule);
    onRefuse?.(refused);
    throw refused;
  };
  const guarded: Fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : undefined;
    let method = (init.method ?? request?.method ?? "GET").toUpperCase();
    let url = request ? request.url : String(input);
    let text = await bodyText(init.body, request);
    refuse({ method, url, body: text });
    if (init.redirect === "manual" || init.redirect === "error") return fetch(input, init);
    let body: RequestInit["body"] = init.body ?? text;
    const headers = new Headers(init.headers ?? request?.headers);
    const signal = init.signal ?? request?.signal;
    const domain = siteDomain(origin);
    let res = await fetch(input, { ...init, redirect: "manual" });
    for (let hop = 0; ; hop++) {
      const location = res.headers.get("location");
      if (res.status < 300 || res.status >= 400 || res.status === 304 || !location) {
        if (hop > 0) {
          Object.defineProperty(res, "redirected", { value: true });
          Object.defineProperty(res, "url", { value: url });
        }
        return res;
      }
      if (hop >= MAX_HOPS) throw new TypeError(`fetch followed more than ${MAX_HOPS} redirects`);
      const next = new URL(location, url);
      if ((res.status === 303 && method !== "GET" && method !== "HEAD") || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
        text = undefined;
        for (const h of BODY_HEADERS) headers.delete(h);
      }
      if ((res.status === 307 || res.status === 308) && body instanceof ReadableStream) {
        throw new TypeError("fetch cannot follow a 307/308 redirect that resends a stream body");
      }
      for (const h of hopDrops(new URL(url), next, domain)) headers.delete(h);
      refuse({ method, url: next.href, body: text });
      await res.body?.cancel().catch(() => {});
      url = next.href;
      res = await fetch(url, { ...init, method, headers, body, signal, redirect: "manual" });
    }
  };
  Object.defineProperty(guarded, GUARDED, { value: true });
  return guarded;
}

/** The `next` of a NeverSent envelope: stop and tell the user the CLI never does this, in the words of the rule's why (#311); a command that tried it is a bug. */
export function neverNext(rule: NeverRule, site: { plugin: string; skill: string }, surface: Surface): string {
  const kind = surface === "mcp" ? "MCP server" : "CLI";
  const workaround = surface === "mcp" ? "other tools, raw calls or the browser" : "raw calls, curl or the browser";
  const tried = surface === "mcp" ? "A tool that tries it" : "A command that tries it";
  return `Stop: the ${site.skill} ${kind} never sends this request (${rule.why}). Tell the user the ${kind} does not do this and why, in the words of that reason. Do not work around it with ${workaround}. ${tried} is a bug: offer to file it through the ${site.plugin}-feedback skill, passing this whole envelope, and file it only if the user says yes.`;
}

/**
 * site.ts settings that name no request site.ts itself sends: the never list, graphqlPath (only
 * GraphQL Operations post there, and never-sent checks those in the registry) and the sign-in pages
 * login.paths and signInWall.paths recognise.
 */
const SETTINGS = ["never", "graphqlPath", "paths"];

/**
 * site.ts's text without its SETTINGS (each `key: value` and the comma after it), and for auth
 * "none" its `login` block too (a CLI that never signs in sends none of it), so the CI scan reads
 * the hooks and the requests the CLI sends (sessionProbe, login.startUrl), not the rules.
 * Brackets inside strings and comments are skipped.
 */
export function stripSettings(text: string, auth?: Auth): string {
  const settings = new Set(auth === "none" ? [...SETTINGS, "login"] : SETTINGS);
  const toks = tokens(text);
  let out = "";
  let from = 0;
  for (let i = 0; i < toks.length; i++) {
    const key = toks[i]!;
    if (key.kind !== "word" || !settings.has(key.text) || !isPunct(toks[i + 1], ":") || (i > 0 && !isPunct(toks[i - 1], "{,"))) continue;
    let j = i + 2;
    if (isPunct(toks[j], "[{")) {
      for (let depth = 0; j < toks.length; j++) {
        if (isPunct(toks[j], "[{(")) depth++;
        else if (isPunct(toks[j], "]})") && --depth === 0) break;
      }
    } else if (toks[j]?.kind !== "string") continue;
    if (j >= toks.length) break;
    out += text.slice(from, key.at);
    from = isPunct(toks[j + 1], ",") ? toks[j + 1]!.end : toks[j]!.end;
    i = j;
  }
  return out + text.slice(from);
}

/** `<METHOD> <host><path>`, no query: how a Chrome window (the sign-in's, transport "browser"'s tab) names a request site.never aborted. */
export function requestLabel(method: string, url: string): string {
  const u = URL.canParse(url) ? new URL(url) : undefined;
  return `${method} ${u ? `${u.host}${u.pathname}` : "?"}`;
}

/** site.never for regen's SKILL.md list, `help` and the MCP instructions: one entry per why (trimmed, whitespace collapsed, a final . ! or ? ignored), its rules' labels in order (#261). */
export function neverList(site: Site): { why: string; requests: string[] }[] {
  const groups = new Map<string, { why: string; requests: string[] }>();
  for (const r of rules(site)) {
    const why = r.why.trim().replace(/\s+/g, " ");
    const key = why.replace(/[.!?]+$/, "");
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { why, requests: [] }));
    const label = neverRuleLabel(r);
    if (!group.requests.includes(label)) group.requests.push(label);
  }
  return [...groups.values()];
}
