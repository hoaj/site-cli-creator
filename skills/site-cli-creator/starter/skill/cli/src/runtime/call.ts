// One call = validate variables, send with the cached session, classify the outcome (SPEC §10).
//
// | condition                                              | kind                                 |
// | variables fail Zod                                     | input, nothing sent                  |
// | site.never forbids the request (any hop, any hook)     | bug (NeverSent), nothing sent        |
// | transport error, 5xx (after retries)                   | network                              |
// | 429: one wait for a Retry-After of 60 s or less, else the retries (a longer one: none); still 429; ctx.callEach: one shared wait for all its calls (#296); a hook's ctx.fetch: at once, no wait | network, blocked "rate-limit" |
// | GraphQL data null + server error code (after retries)  | network (INTERNAL*, SERVICE_UNAVAILABLE) |
// | a write: a transport error, 5xx or server error code (not a connection that never opened) | network, writeNotResent, not sent again |
// | login: 401/403, or a read's redirect to a login host   | renew (login.refresh), else sign in again; retry; still → drift auth |
// |   (a 401/403 whose GraphQL errors are one of the two persisted-query rows below is that row: no renew, no sign-in) |
// | login: a read's redirect to a login.paths entry, or its 2xx HTML answer showing login.signedOutSelector | as a login-host redirect; still after the sign-in → session |
// | login: a write answered with any of the redirects or pages above                | session, not sent again; renew, else headless sign-in (never headed) |
// | login: sessionProbe not 2xx (5xx/429 aside), once a run before the first call | sign in again before sending |
// | login: sign-in doesn't complete                        | session                              |
// | none: 401/403 (a persisted-query row below aside)      | rerun bootstrap, retry; still → drift auth |
// | none, a read: a redirect to a signInWall path, or a 2xx HTML answer showing signInWall.selector | network, blocked "sign-in-wall", not retried |
// | a GraphQL write that ran (root data) with UNAUTHENTICATED | drift auth, not sent again, no renew (no login step) |
// | a read's answer its Contract declares notFound (a listed status, or a redirect hop to notFound.redirectTo on the origin or the Operation's rest.host) | null; under check (notFoundIsDrift): drift http (code = the status, or the 3xx); login: a redirect to it before the run has shown the Session current (fresh, renewed, sessionProbe 2xx, an earlier Operation answered with the Session) first reauthenticates and sends once more |
// | 404/405                                                | drift http (code = status)           |
// | GraphQL validation error                               | drift graphql                        |
// | GraphQL: a persisted query's hash unknown (with persistedQuery) | drift graphql PERSISTED_QUERY_NOT_FOUND |
// | GraphQL: query text refused, persisted queries only (no persistedQuery), any status | drift graphql PERSISTED_QUERY_REQUIRED |
// | 400/422 or GraphQL input error                         | drift input-rejected                 |
// | other non-2xx                                          | drift http                           |
// | html: no HTML where expected, a container gone, bad inline JSON | drift html (path, not_html/no_match/invalid_json) |
// | response (or the values html.fields picked) fails Zod  | drift zod (path, Zod issue code)     |
// | webmcp: the tool gone from its page, its inputSchema (or a kept outputSchema) changed, or it threw | drift webmcp (missing; added/removed/changed by schema path, not called; tool_error); a write whose tool was called (any error of its call but a browser-page one): writeNotResent |
// | webmcp: a Chrome without WebMCP (before 149)           | input, not retried                   |
// | anything else thrown                                   | bug (caught in main)                 |
//
// transport "browser" changes only how a request is sent (deps.fetch from runtime/transport.ts);
// the table holds as it is. A WebMCP Operation calls its page's tool instead (callTool, runtime/webmcp.ts): its page's
// sign-in, 401/403, bot-wall, sign-in-wall, 5xx/429 and site.never answers are classified as a request's are.
import { existsSync } from "node:fs";
import { CALL_EACH_CONCURRENCY, CALL_EACH_MAX, type Call, type PartialReason } from "./command";
import { ContractError, DryRun, Failure, NeverConflict, ProfileUnavailable, notResentNext, rateLimitFailure, signInStep, signInWallFailure, type Account, type DiffEntry, type Surface } from "./envelope";
import { blockHost, blockSignal, retryAfterMs, RETRY_AFTER_CAP_MS, RATE_LIMIT } from "./bot-wall";
import { PAGE_REQUEST_TIMEOUT_MS, type PageSeen } from "./chrome-context";
import { decodeBody, parsedBody, readBody } from "./decode-body";
import { gqlCode, gqlErrors, gqlMessage, gqlPath, gqlServerError, hasRootData, INPUT_CODES, isPersistedMiss, isValidation, unauthenticated, wantsPersisted } from "./graphql-answer";
import { onSiteDomain, operationOrigin, siteDomain } from "./hosts";
import { extractHtml, extraValues, HtmlPage, htmlMatches, isHtmlType, type HtmlContract } from "./html";
import { driftFingerprint, errorName, fieldPath, zodDiff, type BreakType } from "./fingerprint";
import { withSiteHeaders } from "./browser-headers";
import { forbiddenOperation, forbiddenRequest, guardFetch, hopDrops, NeverSent } from "./never";
import { notFoundProblem, type Operation } from "./operation";
import { rejectedFields } from "./rejected-fields";
import { schemaDiff, type ToolAnswer, type ToolFound, type ToolSignedOut, type WebMcpTransport } from "./webmcp";
import { bootstrapStamp, loadSession, saveSession, stateDir, withRenewLock, type Session } from "./session";
import { decodeJwt, effectiveOrigin, isRedirectHost, isSignInWall, nonInteractive, SIGN_IN_WALL, signedOutSelector, signedOutUrl, signInWallSelector, siteUrl, type BootstrapCtx, type Env, type Fetch, type NeverRule, type PageRequest, type RefreshConfig, type Site, type SiteCtx } from "./site";

// Where these lived before 0.27.0: a plugin's own code or tests may import them from here.
export { blockHost, blockSignal } from "./bot-wall";
export { decodeBody, parsedBody } from "./decode-body";
export { gqlServerError } from "./graphql-answer";

/** `fromProfile`: seed the sign-in from another Chrome profile's cookies (`login --from-profile`). */
export type SignInOptions = {
  fromProfile?: string;
  /**
   * A silent re-sign-in of the same profile (the refresh after an expired session): a sign-in that
   * sees no token exchange keeps login.refresh's record when the ids match. An explicit `login`
   * never does, so after it the computer holds no token it may share with a remote server.
   */
  keepRefresh?: boolean;
};

/**
 * A finished sign-in: the captured authorization + cookie headers, and what login.refresh.keep kept.
 * `exchanged`: a login.refresh.from exchange happened (a 2xx answer, or a refresh grant sent) and this
 * sign-in gives no record to trust: keep kept nothing, or a refresh grant was still unanswered (#100).
 * That exchange may have spent the old token, so the old record is not kept either.
 */
export type SignedIn = { headers: Record<string, string>; refresh?: Record<string, string>; exchanged?: boolean };

export type Deps = {
  fetch: Fetch;
  env: Env;
  /**
   * Plain fetch for login.refresh.renew, which must reach the token endpoint without transport
   * "browser"'s Chrome. Defaults to `fetch`.
   */
  plainFetch?: Fetch;
  /** transport "browser": the cookies Chrome holds for the origin, by name (SiteCtx.cookies). */
  cookies?(cookieHeader?: string): Promise<Record<string, string>>;
  /** Opens Chrome on the login profile; null when sign-in didn't complete (headless: the profile is logged out). */
  login(headless: boolean, options?: SignInOptions): Promise<SignedIn | null>;
  /** WebMCP Operations' tools: Chrome on the tool's page (runtime/webmcp.ts); tests pass a fake. */
  webmcp?: WebMcpTransport;
  /** bootstrap's ctx.pageRequest: Chrome on a page of the site (chrome-context.ts); tests pass a fake. */
  pageRequest?(url: string, match: string | RegExp): Promise<PageSeen>;
  /**
   * Closes the Chrome that transport "browser" sends requests from, if one is open; the next request
   * opens it again. Called before anything else opens Chrome on the CLI's profile (a sign-in,
   * `check --writes`), and at the end of a run.
   */
  release?(): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** Delay before each retry of a network failure; its length is the retry count. */
  retryDelays: number[];
  note(message: string): void;
};

export type ClientOptions = {
  /** --confirm: write Operations are sent instead of producing a dry run. */
  confirm?: boolean;
  /** A session to use as-is (postLogin and bootstrap run on the session being built). */
  session?: Session;
  /**
   * false: an auth failure is Drift at once, with no sign-in or bootstrap rerun. "renew": only
   * login.refresh may renew it, in memory (the Setup page's check of an uploaded Session).
   */
  reauth?: boolean | "renew";
  /**
   * "mcp": a tool call of the MCP server. It never opens a headed sign-in (no saved session: session
   * at once, without Chrome; the headless refresh failed: session), and its messages name tool
   * arguments instead of CLI flags.
   */
  surface?: Surface;
  /** This run's log, shared with the Clients siteCtx makes for hooks (internal). */
  log?: RunLog;
  /**
   * false: a 429 ends at once as blocked "rate-limit", with no wait or retry. The Client of a login.refresh.renew, whose
   * time limit a Retry-After wait could outlast, which would drop a refresh token the site never took (#294).
   */
  retry429?: false;
};

/** How many requests site.never refused in this run, and the last one: a hook that catches one still fails with it. */
type Refusals = { count: number; last?: NeverSent };

/**
 * What one run's Client and the Clients siteCtx makes for its hooks share, so a hook's request counts as the run's own:
 * site.never's refusals, the writes (`writeSent`, `writeNotResent`, `writeRan`, `notResent`) and `answered` (see Client).
 */
type RunLog = { refusals: Refusals; writeSent: boolean; writeNotResent: boolean; writeRan: boolean; otherWriteSent?: boolean; otherWriteNotResent?: boolean; notResent?: unknown; answered: boolean };

export type Request = { method: string; url: string; headers: Record<string, string>; body?: string; credentials?: RequestCredentials };
/**
 * `bytes` and `contentType`: the raw answer, for an HTML Operation, which decodes its page by the page's own charset
 * (`decodeBody`) and reads an HTML text that happens to parse as JSON as HTML.
 * `end`: an answer that is none of the request's own (AnswerEnd).
 * `retryAfter`: a 429's Retry-After header, as sent.
 * `page`: an HTML answer decoded by its charset once and parsed at most once, for every reader (`pageOf`, #295).
 */
type Answer = { status: number; body: unknown; bytes?: Uint8Array; contentType?: string; end?: AnswerEnd; retryAfter?: string; page?: HtmlPage };

/** The answer's page: decoded once (`decodeBody`), its tree built once, whoever reads it first (#295). */
function pageOf(answer: Answer): HtmlPage {
  return (answer.page ??= new HtmlPage(decodeBody(answer.bytes!, answer.contentType)));
}

/**
 * What the site answered with instead:
 * - "signed-out": its sign-in, as a redirect to a login `host`, a redirect to a login.paths page (`path`)
 *   or a page showing login.signedOutSelector (`selector`);
 * - "offsite": a redirect to another origin (but a read's to a site.redirectHosts host), or more redirects than fetchFollowing follows;
 * - "blocked": the refusal of the bot protection `by` (bot-wall.ts), or a signed-out site's sign-in wall (`by` SIGN_IN_WALL);
 * - "not-found": a redirect hop to the Operation's notFound.redirectTo.
 */
type AnswerEnd = { kind: "signed-out"; by: "host" | "path" | "selector" } | { kind: "offsite" } | { kind: "blocked"; by: string } | { kind: "not-found" };

/** A signed-out answer, as a message names it. */
const SIGN_IN_ANSWERS = { host: "a redirect to a login host", path: "a redirect to its sign-in page", selector: "its sign-in form" };
const signInAnswer = ({ status, end }: Answer) => (end?.kind === "signed-out" ? SIGN_IN_ANSWERS[end.by] : `HTTP ${status}`);

/** A WebMCP tool page's signed-out end (webmcp.ts) as the Answer a request would have got: a sign-in page, or the site's 401 or 403. */
function signedOutAnswer(end: ToolSignedOut): Answer {
  return end.by === "status" ? { status: end.status, body: undefined } : { status: 302, body: undefined, end: { kind: "signed-out", by: end.by } };
}

/**
 * Why a write that got this answer may have taken effect all the same, so it is never sent again:
 * - "ran": a GraphQL write whose root field answered (it ran) with an UNAUTHENTICATED error below it;
 * - "signed-out": a POST's redirect to a sign-in page, or a 200 sign-in form, cannot be told from a success that landed there.
 * Undefined when it may be sent again, and always for a read.
 */
function unsafeToResend(op: Operation, res: Answer): "ran" | "signed-out" | undefined {
  if (op.effect === "read") return undefined;
  if (op.graphql !== undefined && hasRootData(res.body) && unauthenticated(res.body)) return "ran";
  return res.end?.kind === "signed-out" ? "signed-out" : undefined;
}

/**
 * A GraphQL answer that refuses the document sent, as classify reads it: query text a server that runs only persisted
 * queries refuses (no persistedQuery), or a hash it no longer knows (with persistedQuery). Never an auth failure (#250).
 */
function refusesDocument(op: Operation, body: unknown): boolean {
  return op.graphql !== undefined && gqlErrors(body).some(op.persistedQuery ? isPersistedMiss : wantsPersisted);
}

/**
 * Answered with success: 2xx, and for GraphQL no errors or a data object with a non-null root field (partial success).
 * A 2xx may also be a page that is no answer to the write.
 */
function answeredWithSuccess(op: Operation, res: Answer): boolean {
  if (res.status < 200 || res.status >= 300) return false;
  return op.graphql === undefined || gqlErrors(res.body).length === 0 || hasRootData(res.body);
}

/** What a browser asks for when it loads a page. */
const HTML_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

/** The headers an Operation's request goes with: accept, then the session's, then what the Operation fixes. */
function requestHeaders(op: Pick<Operation, "html">, session: Record<string, string>, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  for (const [k, v] of Object.entries(session)) headers[k.toLowerCase()] = v;
  // An HTML Operation asks for the page; one whose HTML comes inside JSON (html.from) asks for JSON.
  if (op.html && !op.html.from) headers.accept = HTML_ACCEPT;
  if (contentType !== undefined) headers["content-type"] = contentType;
  return headers;
}

/** A segment no path variable may fill: `new URL` would resolve it to a path the Contract does not name (#265). */
const OFF_PATH = new Set(["", ".", ".."]);

/** `rest.path` with its variables filled: `:name` one segment, `:name+` one or more (the value split on `/`), each segment encoded on its own. */
function restPath(op: Operation, vars: unknown): string {
  const v = (vars ?? {}) as Record<string, unknown>;
  return op.rest!.path.replace(/(?<=\/):([A-Za-z_]\w*)(\+?)/g, (_, key: string, many: string) => {
    const value = v[key];
    if (value === undefined || value === null) throw new ContractError(`${op.name}: no variable for :${key}`);
    const segments = many ? String(value).split("/") : [String(value)];
    if (segments.some((s) => OFF_PATH.has(s))) throw new Failure("input", many ? `${op.name}: :${key}+ takes one or more path segments joined by /, none of them empty, "." or ".."` : `${op.name}: :${key} must not be empty, "." or ".."`);
    return segments.map(encodeURIComponent).join("/");
  });
}

export function buildRequest(op: Operation, vars: unknown, base: { origin: string; graphqlPath?: string; headers: Record<string, string> }): Request {
  const headers = requestHeaders(op, base.headers);
  if (op.persistedQuery !== undefined) {
    if (op.graphql === undefined) throw new ContractError(`${op.name} sets persistedQuery but no graphql`);
    // Either case, as the Capture records it (tools/lib/graphql.ts), and sent as it is: the frontend's own spelling (#250).
    if (!/^[0-9a-f]{64}$/i.test(op.persistedQuery.sha256Hash)) throw new ContractError(`${op.name}: persistedQuery.sha256Hash must be 64 hex characters`);
  }
  if (op.graphql !== undefined) {
    if (!base.graphqlPath) throw new ContractError(`site.graphqlPath is not set, but ${op.name} is a GraphQL Operation`);
    headers["content-type"] = "application/json";
    const doc = op.persistedQuery
      ? { operationName: op.name, variables: vars ?? {}, extensions: { persistedQuery: { version: 1, sha256Hash: op.persistedQuery.sha256Hash } } }
      : { operationName: op.name, query: op.graphql, variables: vars ?? {} };
    return { method: "POST", url: base.origin + base.graphqlPath, headers, body: JSON.stringify(doc) };
  }
  if (!op.rest) throw new ContractError(`${op.name} declares neither graphql nor rest`);
  const path = restPath(op, vars);
  const url = new URL(base.origin + path);
  for (const [k, val] of Object.entries(op.rest.query?.(vars) ?? {})) {
    for (const item of Array.isArray(val) ? val : [val]) {
      if (item !== undefined && item !== null) url.searchParams.append(k, String(item));
    }
  }
  let body: string | undefined;
  if (op.rest.body) {
    const value = op.rest.body(vars);
    if (op.rest.bodyType === "form") {
      body = formBody(op.name, value);
      headers["content-type"] = "application/x-www-form-urlencoded";
    } else {
      body = JSON.stringify(value);
      headers["content-type"] = "application/json";
    }
  }
  return { method: op.rest.method, url: url.toString(), headers, body };
}

/**
 * A request to an Operation's rest.host (#263) with what that host gets: the Session's `authorization` only with
 * rest.sends.authorization and its cookie only with rest.sends.cookie (credentials "include"), else with credentials "same-origin"; of site.headers
 * (withSiteHeaders adds them on the origin only) those rest.sends.siteHeaders names, under the request's own. The Session's
 * other headers go as on the origin, as a redirect hop within the site's domain keeps them (hopDrops). Under transport
 * "browser" the cookie header stays: it only seeds the origin's tab and never goes as a header (transport.ts). A request on
 * the origin is returned as it is.
 */
export function restHostHeaders(op: Operation, req: Request, site: Pick<Site, "headers" | "transport">): Request {
  const rest = op.rest;
  if (rest?.host === undefined) return req;
  const sends = rest.sends ?? {};
  const listed = new Set((sends.siteHeaders ?? []).map((n) => n.toLowerCase()));
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(site.headers ?? {})) if (listed.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
  for (const [k, v] of Object.entries(req.headers)) {
    const name = k.toLowerCase();
    if (name === "authorization" && !sends.authorization) continue;
    if (name === "cookie" && !sends.cookie && site.transport !== "browser") continue;
    headers[k] = v;
  }
  return { ...req, headers, credentials: sends.cookie ? "include" : "same-origin" };
}

/** Whether an Operation's request carries the Session: one on the origin, or on rest.host with rest.sends.cookie or .authorization. */
function carriesSession(op: Operation): boolean {
  const rest = op.rest;
  return rest?.host === undefined || !!rest.sends?.cookie || !!rest.sends?.authorization;
}

/** A request built without the session's headers, with them added as buildRequest adds them (requestHeaders). */
function withSessionHeaders(op: Operation, req: Request, session: Record<string, string>): Request {
  return { ...req, headers: requestHeaders(op, session, req.headers["content-type"]) };
}

/** A form-urlencoded body from a flat object: arrays repeat their key, undefined and null are left out. */
function formBody(name: string, value: unknown): string {
  if (value instanceof URLSearchParams) return value.toString();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ContractError(`${name}: a form body (bodyType "form") must be an object of fields`);
  const form = new URLSearchParams();
  const add = (key: string, v: unknown) => {
    if (v === undefined || v === null) return;
    if (typeof v === "object") throw new ContractError(`${name}: form field ${key} is an object; a form body (bodyType "form") holds only strings, numbers, booleans and arrays of them`);
    form.append(key, String(v));
  };
  for (const [key, v] of Object.entries(value)) {
    if (Array.isArray(v)) for (const item of v) add(key, item);
    else add(key, v);
  }
  return form.toString();
}

/** A header's value whatever its name's case. */
function headerValue(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
}

/** The URL a fetch input goes to, a relative one resolved against the site's origin. */
function requestUrl(input: Parameters<Fetch>[0], origin: string): string {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as globalThis.Request).url;
  return new URL(url, origin).href;
}

/** callEach's shared 429 pause (#296): every send of its calls waits it out; `waits` counts the pauses begun. */
type CallEachPause = { until: Promise<void>; waits: number };

/** Waits out `pause`, also one begun meanwhile; returns the pauses begun by then: the epoch of the request sent next. */
async function pausedFor(pause: CallEachPause): Promise<number> {
  for (let p = pause.until; ; p = pause.until) {
    await p;
    if (p === pause.until) return pause.waits;
  }
}

/** A 429 handed back to callEach, which waits once for all its calls; `epoch`: the pauses begun when it was sent. */
class RateLimited {
  constructor(readonly waitMs: number | undefined, readonly epoch: number) {}
}

/** The failures callEach may stop on with a partial result (#293): a sign-in wall or a rate limit, never another. */
function partialReason(e: unknown): PartialReason | undefined {
  const blocked = e instanceof Failure ? e.details.blocked : undefined;
  return blocked === SIGN_IN_WALL || blocked === RATE_LIMIT ? (blocked as PartialReason) : undefined;
}

export class Client {
  readonly site: Site;
  readonly deps: Deps & { plainFetch: Fetch };
  readonly confirm: boolean;
  /** True once this run signed in or bootstrapped, and from the start with reauth false: a further 401/403 is Drift. */
  fresh = false;
  private reauthing?: Promise<boolean>;
  /** Bumped when the Session's headers are replaced (a renewal, a sign-in, a bootstrap); dropRefresh, onDisk and listAccounts keep the headers and leave it. */
  private sessionGeneration = 0;
  /** The blocks this Client's hooks met (a bot wall, a 429): a renew that caught one and returned null keeps its token (#314). */
  private readonly hookBlocks: { count: number; last?: Failure } = { count: 0 };
  /** check sets it: its ids come from `needs` and name items that exist, so a notFound answer is Drift (#273). */
  notFoundIsDrift = false;
  /** True once this run asked login.sessionProbe whether the saved session is still signed in. */
  private probed = false;
  /** True once login.sessionProbe answered 2xx in this run: the Session it sent is current (#154 review). */
  private probeSignedIn = false;
  /** True once this run tried login.refresh.renew: a further refusal goes to Chrome. */
  private renewTried = false;
  /** The bot protection that refused renew's request: reported if no Chrome sign-in gets past it. */
  private renewBlocked: string | undefined;
  /** True once this run renewed the session (login.refresh, or another run's renewal taken over). */
  renewed = false;
  /** True once this Client signed in with Chrome. */
  private signedInHere = false;
  private session: Session | null;
  private readonly reauth: boolean | "renew";
  private readonly surface: Surface;
  private persisted: boolean;
  /** The account list fetched in this run, labels included. Only the ids are saved (SPEC §7). */
  private fetchedAccounts?: Account[];
  private readonly log: RunLog;
  /**
   * A Client siteCtx made for a hook (it shares the run's log), sending with a session of its own: renew's old one,
   * postLogin's draft, bootstrap's empty one. Its answers prove nothing about the run's Session (`answered`, #198).
   */
  private readonly hook: boolean;
  private readonly retry429: boolean;
  private readonly refusals: Refusals;

  constructor(site: Site, deps: Deps, options: ClientOptions = {}) {
    this.site = site;
    this.log = options.log ?? { refusals: { count: 0 }, writeSent: false, writeNotResent: false, writeRan: false, answered: false };
    this.hook = options.log !== undefined;
    this.retry429 = options.retry429 ?? true;
    this.refusals = this.log.refusals;
    // Every request this Client makes goes through one site.never guard: Operations (each redirect
    // hop of fetchFollowing), the hooks' ctx.fetch and login.refresh.renew's plain fetch.
    const note = (e: NeverSent) => this.noteRefusal(e);
    const origin = effectiveOrigin(site, deps.env);
    // The site's own headers (site.headers) go to its origin on every request, hooks' too.
    const withOwn = (f: Fetch) => guardFetch(site, withSiteHeaders(f, site.headers, origin), note, origin);
    this.deps = { ...deps, fetch: withOwn(deps.fetch), plainFetch: withOwn(deps.plainFetch ?? deps.fetch) };
    this.confirm = options.confirm ?? false;
    this.session = options.session ?? null;
    this.persisted = !options.session;
    this.reauth = options.reauth ?? true;
    this.surface = options.surface ?? "cli";
    if (this.reauth === false) this.fresh = true;
  }

  get origin() { return effectiveOrigin(this.site, this.deps.env); }
  get dir() { return stateDir(this.site, this.deps.env); }

  /** The current session without signing in or bootstrapping. */
  peek(): Session | null {
    if (!this.session && this.persisted) this.session = loadSession(this.dir);
    return this.session;
  }

  async ensureSession(): Promise<Session> {
    const cached = this.peek();
    if (cached && !this.otherBootstrap(cached)) return cached;
    if (cached) this.deps.note("bootstrap or the plugin version changed since session.json was saved: rerunning bootstrap");
    if (this.site.auth === "login" && this.surface === "mcp") {
      // Never signed in: nothing for a headless refresh to find, so don't spend Chrome launches on it.
      throw new Failure("session", `There is no sign-in to ${siteUrl(this.site)} yet.`);
    }
    if (this.site.auth === "login") return this.signInOrFail();
    if (this.site.bootstrap && this.reauth === true) return this.bootstrap();
    this.session = { headers: {}, ids: {}, savedAt: new Date().toISOString() };
    return this.session;
  }

  /** A saved auth "none" session another bootstrap (or plugin version) fetched: what a fix to bootstrap changed is not in it. */
  private otherBootstrap(s: Session): boolean {
    return this.site.auth === "none" && !!this.site.bootstrap && this.reauth === true && this.persisted && s.bootstrapStamp !== bootstrapStamp(this.site);
  }

  private noteRefusal(e: NeverSent): void {
    this.refusals.count++;
    this.refusals.last = e;
  }

  /**
   * Refuses a request site.never forbids, before or instead of sending it: counted as every refusal, then thrown. The caller
   * builds `e`, so its stack, and a bug's Fingerprint with it, names the caller's frame.
   */
  private refuse(e: NeverSent): never {
    this.noteRefusal(e);
    throw e;
  }

  /**
   * Runs a site hook or a command's run: a request site.never refused while it ran fails it, even
   * when the code caught that refusal (a fallback must never hide what the user has to do). So does
   * a write not sent again while it ran, when it returns: it ends with what refuseResend threw (#194, #200),
   * at once, or with `kept` (a site hook) only when the caller has saved what the hook returned (`endIfNotResent`).
   * A site hook that ends with a transport error of its own request (refused, reset, timed out: `unanswered`) ends as
   * network, as an Operation's request does after its retries, never as a bug in the hook (#242); its ctx.fetch still
   * throws what fetch throws, for a hook that catches it.
   */
  async withRefusals<T>(run: () => Promise<T>, kept = false): Promise<T> {
    const before = this.refusals.count;
    const notResent = this.log.notResent;
    let out: T;
    try {
      out = await run();
    } catch (e) {
      if (this.refusals.count > before) throw this.refusals.last!;
      throw kept && unanswered(e) ? new Failure("network", `${this.origin} isn't responding (connection failed: ${transportName(e)}).`) : e;
    }
    if (this.refusals.count > before) throw this.refusals.last!;
    if (!kept) this.endIfNotResent(notResent);
    return out;
  }

  /**
   * After a site hook whose write was not sent again while it ran (`mark`: notResent before it ran): ends its step with
   * what refuseResend threw. Its result is saved first, since running the hook again would send that write again (#200).
   */
  private endIfNotResent(mark: unknown): void {
    if (this.log.notResent !== mark) throw this.log.notResent;
  }

  /**
   * A context for site hooks. `live`: calls go through this client (with reauth); otherwise through a fixed session.
   * `base`: the plain fetch of a login.refresh.renew (only renew passes one).
   */
  siteCtx(session: Session, live: boolean, base?: Fetch): SiteCtx {
    const caller = live ? this : new Client(this.site, this.deps, { session, reauth: false, confirm: true, log: this.log, ...(base && { retry429: false }) });
    // ctx.cookies(): what this hook's ctx.fetch answers set, over Chrome's jar under transport
    // "browser" (asked only when the hook uses the Operations' fetch, never for renew's plain one).
    const set = new Map<string, string>();
    const send = base ?? this.deps.fetch;
    const chrome = base ? undefined : this.deps.cookies;
    const domain = siteDomain(this.origin);
    const block = (f: Failure) => {
      this.hookBlocks.count++;
      this.hookBlocks.last = f;
      return f;
    };
    const fetch: Fetch = async (input, init) => {
      const res = await send(input, init);
      // A hook's request (bootstrap's first one, renew's) meets a bot wall as often as an Operation:
      // the same block, never a bug in the hook. Read as the Operations read an answer. So is a 429: a
      // hook's own request is never waited for or sent again (#314).
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      const text = location ? undefined : await res.clone().text().catch(() => undefined);
      const blocked = location
        ? blockHost(new URL(location, requestUrl(input, this.origin)))
        : blockSignal(res.status, res.headers, text === undefined ? undefined : parsedBody(text));
      if (blocked) throw block(this.blockedFailure("site.ts", blocked));
      // After the wall's check, so a captcha wall's 429 stays the wall's.
      if (res.status === 429) throw block(rateLimitFailure(this.origin, retryAfterMs(res.headers.get("retry-after"), Date.now())));
      // Only the site's own cookies: a hook may call another host (an identity provider).
      if (onSiteDomain(domain, new URL(requestUrl(input, this.origin)).hostname)) for (const [name, value] of setCookiePairs(res.headers)) set.set(name, value);
      return res;
    };
    return {
      fetch,
      // Chrome opens with the session's cookies, as for the Operations; a Failure (no Chrome) passes on.
      cookies: async () => ({ ...(chrome ? await chrome(headerValue(session.headers, "cookie")) : {}), ...Object.fromEntries(set) }),
      origin: this.origin,
      headers: { ...session.headers },
      ids: { ...session.ids },
      refresh: { ...session.refresh },
      decodeJwt,
      call: (async (op: Operation, vars: unknown) => {
        try {
          return await caller.call(op, vars as never);
        } catch (e) {
          if (e instanceof Failure && e.details.blocked) block(e);
          throw e;
        }
      }) as Call,
    };
  }

  /** Signs in with Chrome, runs postLogin and saves the session. Null if sign-in didn't complete. */
  async signIn(headless: boolean, options?: SignInOptions): Promise<Session | null> {
    // transport "browser": its Chrome holds the old session's cookies, so it closes around the sign-in
    // and the next request opens one with the new session.
    await this.deps.release?.();
    const signedIn = await this.deps.login(headless, options);
    if (!signedIn) return null;
    const { headers } = signedIn;
    const draft: Session = { headers, ids: {}, ...(signedIn.refresh && { refresh: signedIn.refresh }), savedAt: new Date().toISOString() };
    let raw: Record<string, unknown> | undefined;
    const mark = this.log.notResent;
    try {
      const postLogin = this.site.login?.postLogin;
      raw = postLogin ? await this.withRefusals(() => postLogin(this.siteCtx(draft, false)), true) : {};
    } finally {
      await this.deps.release?.();
    }
    const ids: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw ?? {})) if (v !== undefined && v !== null) ids[k] = String(v);
    // A silent re-sign-in that saw no token exchange at all (the frontend reused its cached token)
    // keeps the refresh record it had, but only for the same login: the same ids and the same profile,
    // never another login's token. Read as saved now, after postLogin: another run may have rotated it.
    const previous = loadSession(this.dir) ?? this.session;
    const keepOld = !!options?.keepRefresh && !signedIn.exchanged && !!previous && sameLogin(previous, ids) && previous.fromProfile === options?.fromProfile;
    const refresh = signedIn.refresh ?? (keepOld ? previous!.refresh : undefined);
    this.session = saveSession(this.dir, { headers, ids, ...(refresh && { refresh }), ...(options?.fromProfile && { fromProfile: options.fromProfile }) });
    this.sessionGeneration++;
    this.persisted = true;
    this.fresh = true;
    this.signedInHere = true;
    this.endIfNotResent(mark);
    return this.session;
  }

  /**
   * login.refresh: trades the kept refresh token for a new session with plain fetch, once per run,
   * before Chrome is tried (SPEC §7). True when it did; the new headers and a rotated refresh record
   * are saved, the ids kept.
   * - One run at a time renews (renew.lock in the state dir); a run that waited for another one, or
   *   finds a newer session.json, uses that session instead, so a rotated token is never sent twice.
   * - Conservative: only a clear answer keeps or drops nothing by guesswork. New headers are used; a
   *   refusal (null) drops the record. Any other failure whose request may have reached the site (a
   *   timeout, a reset, a thrown 5xx, an answer that no longer parses) drops it too, since the site
   *   may have rotated it. Only a request that never left (connection refused, DNS) is tried again.
   */
  private async renew(): Promise<boolean> {
    const refresh = this.site.auth === "login" ? this.site.login?.refresh : undefined;
    const current = this.peek();
    if (!refresh || !current || this.renewTried) return false;
    this.renewTried = true;
    if (!this.persisted) return this.trade(refresh, current); // the Setup page's check: in memory, its own copy
    const done = await withRenewLock(this.dir, () => this.tradeUnlessDone(refresh, current), (ms) => this.deps.sleep(ms));
    if (done !== "busy") return done;
    const disk = this.onDisk(current);
    if (disk.kind === "renewed") return this.adopt(disk.session, true);
    this.deps.note(
      disk.kind === "dropped"
        ? "another run found the refresh token spent; signing in with Chrome instead"
        : "another run is still renewing the sign-in; signing in with Chrome instead",
    );
    return false;
  }

  /**
   * Under the lock: another run's renewal wins, a dropped token is not sent, and a newer refresh
   * record another run saved is the one traded; otherwise this run's own.
   */
  private async tradeUnlessDone(refresh: RefreshConfig, current: Session): Promise<boolean> {
    const disk = this.onDisk(current);
    if (disk.kind === "renewed") return this.adopt(disk.session, true);
    if (disk.kind === "dropped") return false; // another run found the token spent: Chrome next, nothing sent
    return this.trade(refresh, disk.kind === "rotated" ? disk.session : current);
  }

  /** One renew call (under the lock when the session is saved): see renew(). */
  private async trade(refresh: RefreshConfig, current: Session): Promise<boolean> {
    if (refresh.from !== undefined && Object.keys(current.refresh ?? {}).length === 0) return false; // nothing kept to trade
    this.deps.note(`renewing the sign-in to ${siteUrl(this.site)} with its refresh token`);
    let renewed: Awaited<ReturnType<typeof refresh.renew>>;
    const adopt = ({ headers, refresh: rotated }: NonNullable<typeof renewed>) => this.adopt({ ...current, headers, ...(rotated && { refresh: rotated }), savedAt: new Date().toISOString() });
    // A refusal is remembered even when renew catches it: nothing left, so the record stays.
    const before = this.refusals.count;
    const refused = () => (this.refusals.count > before ? this.refusals.last : undefined);
    // So is a block (a bot wall, a 429): the site never took the token.
    const blocksBefore = this.hookBlocks.count;
    const blockedBy = () => (this.hookBlocks.count > blocksBefore ? this.hookBlocks.last : undefined);
    const plain = this.deps.plainFetch;
    for (let attempt = 0; ; attempt++) {
      // Plain fetch, never transport "browser"'s Chrome; bounded, and cancelled when time runs out,
      // so no request is left open after the lock is released.
      const abort = new AbortController();
      const fetch: Fetch = (input, init) => plain(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, abort.signal]) : abort.signal });
      try {
        renewed = await withTimeout(refresh.renew(this.siteCtx(current, false, fetch)), RENEW_TIMEOUT_MS, () => abort.abort());
        break;
      } catch (e) {
        if (e instanceof NeverSent) throw e; // refused, uncaught: nothing left, the record stays
        const caught = refused();
        if (caught) {
          // renew caught a refusal, then failed otherwise: what else it sent may have rotated the token.
          // A bot wall's refusal never took the token either, so it stays then too.
          if (!neverSent(e) && !(e instanceof Failure && e.details.blocked)) this.dropRefresh(current);
          throw caught;
        }
        // A block (a bot wall, a 429) renew met, thrown as it is or caught and followed by an error of its own: the site never took the token (#314 review).
        const wall = e instanceof Failure && e.details.blocked ? e : blockedBy();
        if (wall) return this.renewWasBlocked(wall.details.blocked!);
        // The error's name only: its message may carry what the site sent.
        const name = errorName(e);
        if (neverSent(e) && attempt < this.deps.retryDelays.length) {
          this.deps.note(`renewing the sign-in failed (${name}), trying again`);
          await this.deps.sleep(this.deps.retryDelays[attempt]!);
          continue;
        }
        if (neverSent(e)) {
          this.deps.note(`renewing the sign-in failed (${name}); signing in with Chrome instead`);
          return false; // never reached the site: the record stays good
        }
        // It may have reached the site, which may have rotated the token: dropped, never sent again
        // by this run or a later one (a spent token can revoke its whole family).
        this.deps.note(`renewing the sign-in failed (${name}); the refresh token may be spent, so it is dropped; signing in with Chrome instead`);
        this.dropRefresh(current);
        return false;
      }
    }
    const refusal = refused();
    if (refusal) {
      // renew caught a refusal: a renewal it still made is kept (the old token may be spent), then the bug is reported.
      if (renewed?.headers) await adopt(renewed);
      throw refusal;
    }
    if (!renewed?.headers) {
      // renew caught a block and answered null: no refusal of the token.
      const wall = blockedBy();
      if (wall) return this.renewWasBlocked(wall.details.blocked!);
      // Refused: perhaps because another run spent the token meanwhile. Its session wins, and a
      // session.json another run already changed is left as it is.
      const disk = this.onDisk(current);
      if (disk.kind === "renewed") return this.adopt(disk.session, true);
      if (disk.kind === "same") this.dropRefresh(current);
      return false;
    }
    return adopt(renewed);
  }

  /**
   * A bot wall or a 429 answered the token request: the site never took the token, which stays, and
   * Chrome signs in instead (a real browser may pass where a plain request was refused).
   */
  private renewWasBlocked(blocked: string): false {
    this.renewBlocked = blocked;
    const why = blocked === RATE_LIMIT ? "was rate limited by the site (HTTP 429)" : `was refused as automated traffic (bot protection: ${blocked})`;
    this.deps.note(`renewing the sign-in ${why}; signing in with Chrome instead`);
    return false;
  }

  /** Forgets a refresh record that is spent or may be: it is never sent again. */
  private dropRefresh(current: Session): void {
    if (!current.refresh) return;
    const { refresh: _spent, ...rest } = current;
    this.session = this.persisted ? saveSession(this.dir, rest) : rest;
  }

  /**
   * session.json against `current`, as read when this run started:
   * - "renewed": another run saved other headers (use them);
   * - "dropped": the same headers and no refresh record (another run found the token spent: send nothing);
   * - "rotated": the same headers and another, non-empty refresh record (trade that one);
   * - "same": nothing changed.
   * Except for "same", this run takes the saved session as its own.
   */
  private onDisk(current: Session): { kind: "renewed" | "dropped" | "rotated"; session: Session } | { kind: "same" } {
    const saved = this.persisted ? loadSession(this.dir) : null;
    if (!saved) return { kind: "same" };
    if (JSON.stringify(saved.headers) !== JSON.stringify(current.headers)) {
      this.deps.note("another run renewed the sign-in; using its session");
      return { kind: "renewed", session: saved };
    }
    if (JSON.stringify(saved.refresh ?? {}) === JSON.stringify(current.refresh ?? {})) return { kind: "same" };
    this.session = saved;
    return { kind: Object.keys(saved.refresh ?? {}).length === 0 ? "dropped" : "rotated", session: saved };
  }

  /**
   * Uses a renewed session from now on: saved (unless it was read from session.json, which already
   * holds it), and transport "browser"'s Chrome reopened with it.
   */
  private async adopt(next: Session, fromDisk = false): Promise<true> {
    this.session = this.persisted && !fromDisk ? saveSession(this.dir, next) : next;
    this.sessionGeneration++;
    this.renewed = true;
    await this.deps.release?.();
    return true;
  }

  /**
   * The Chrome profile the current sign-in came from with `login --from-profile`, while it still
   * exists; undefined when the CLI's own profile holds the sign-in.
   */
  fromProfile(): string | undefined {
    const dir = this.peek()?.fromProfile;
    return dir && existsSync(dir) ? dir : undefined;
  }

  /**
   * The silent sign-in: headless, from the profile login --from-profile used, else the CLI's own. Null when neither
   * completes. A site.never conflict with the sign-in (#222) is only a warning here: the run ends signed out, as before.
   */
  private async signInHeadless(): Promise<Session | null> {
    const warnConflict = (e: unknown) => {
      if (!(e instanceof NeverConflict)) throw e;
      this.deps.note(e.message);
      return null;
    };
    const from = this.fromProfile();
    if (from) {
      // login --from-profile left the CLI's own profile signed out: refresh from the profile it used.
      this.deps.note(`signing in again from ${from}, the profile login --from-profile used (headless, in memory)`);
      const seeded = await this.signIn(true, { fromProfile: from, keepRefresh: true }).catch((e) => {
        if (e instanceof ProfileUnavailable) return null; // that profile is busy (a Capture runs on it)
        return warnConflict(e);
      });
      if (seeded) return seeded;
    }
    this.deps.note("signing in again from the Chrome profile (headless)");
    return this.signIn(true, { keepRefresh: true }).catch(warnConflict);
  }

  private async signInOrFail(): Promise<Session> {
    const refreshed = await this.signInHeadless();
    if (refreshed) return refreshed;
    if (this.surface === "mcp" || nonInteractive(this.deps.env)) {
      // No person waiting at a Chrome window (an MCP tool call, or an agent): fail now instead of waiting for a headed sign-in.
      throw new Failure(
        "session",
        this.surface === "mcp"
          ? `The saved sign-in to ${siteUrl(this.site)} has expired, and a tool call does not open Chrome to sign in.`
          : `The saved sign-in to ${siteUrl(this.site)} has expired and SITE_CLI_NONINTERACTIVE=1 is set, so Chrome was not opened.`,
      );
    }
    this.deps.note("opening Chrome: sign in there to continue");
    const s = await this.signIn(false, { keepRefresh: true });
    if (!s) throw new Failure("session", `Sign-in to ${siteUrl(this.site)} did not complete.`);
    return s;
  }

  private async bootstrap(): Promise<Session> {
    // transport "browser": a fresh tab, so ctx.cookies() is what the site sets now, not the old jar.
    await this.deps.release?.();
    const empty: Session = { headers: {}, ids: {}, savedAt: new Date().toISOString() };
    const mark = this.log.notResent;
    const ctx = (): BootstrapCtx => ({ ...this.siteCtx(empty, false), pageRequest: (url, match) => this.pageRequest(url, match) });
    const r = await this.withRefusals(() => this.site.bootstrap!(ctx()), true);
    this.session = saveSession(this.dir, { headers: r.headers ?? {}, ids: r.ids ?? {}, bootstrapStamp: bootstrapStamp(this.site) });
    this.sessionGeneration++;
    this.persisted = true;
    this.fresh = true;
    this.endIfNotResent(mark);
    return this.session;
  }

  /**
   * bootstrap's ctx.pageRequest: refused without bootstrapNeedsChrome (regen, install.sh, doctor and remote mode would not
   * know this CLI skill needs Chrome) and for a page site.never forbids, before Chrome opens; a request site.never forbids
   * that the page then sent was aborted, and is refused here. A bot wall's page is a block,
   * even from Chrome; a page that sends no matching request is a bug in site.ts or a changed site.
   */
  private async pageRequest(url: string, match: string | RegExp): Promise<PageRequest> {
    if (!this.site.bootstrapNeedsChrome) {
      throw new ContractError(
        "site.ts's bootstrap calls ctx.pageRequest, which opens Chrome: set bootstrapNeedsChrome: true in site.ts and run regen, so install.sh, doctor and remote mode know this CLI skill needs Chrome",
      );
    }
    const href = new URL(url, this.origin).href;
    const rule = forbiddenRequest(this.site, { method: "GET", url: href });
    if (rule) this.refuse(new NeverSent(rule));
    const seen = await this.deps.pageRequest!(href, match);
    // A request the page sent (a redirect hop included) that site.never forbids: aborted in Chrome, refused as any other.
    if ("never" in seen) this.refuse(new NeverSent(seen.never));
    if ("request" in seen) return seen.request;
    if ("blocked" in seen) throw this.blockedFailure("site.ts", seen.blocked, true);
    throw new ContractError(`ctx.pageRequest: ${href} sent no request matching ${String(match)} within ${PAGE_REQUEST_TIMEOUT_MS / 1000} s`);
  }

  /**
   * This run has shown the Session current: it signed in, renewed or bootstrapped, login.sessionProbe answered 2xx, or the
   * site answered an earlier Operation of the run with it (`answered`, never a rest.host one sent without it; #154, #273 review).
   */
  private sessionProven(): boolean {
    return this.fresh || this.renewed || this.probeSignedIn || this.log.answered;
  }

  /**
   * Some sites (Jira Cloud) serve an expired session as an anonymous user: 200 with nothing in it,
   * or 404, never 401. Ask login.sessionProbe once per run, before the first Operation, and sign in
   * again (or fail with kind session) when it says signed out. A renew is asked about again, since
   * such a site would serve a renewal that did not sign in as anonymous too. Skipped right after a
   * sign-in, and when this client may not sign in (reauth false).
   */
  private async probeSession(): Promise<void> {
    const probe = this.site.auth === "login" ? this.site.login?.sessionProbe : undefined;
    if (!probe || this.probed || this.fresh) return;
    this.probed = true;
    const url = new URL(probe, this.origin);
    if (url.origin !== new URL(this.origin).origin) return; // the session's headers stay on the site (siteProblems refuses this)
    const first = await this.askProbe(url);
    if (first !== "signed-out") return;
    this.deps.note(`the saved sign-in to ${this.site.origin} has expired (${probe} says signed out)`);
    if ((await this.renew()) && (await this.askProbe(url)) !== "signed-out") return;
    // No sign-in here (the Setup page's check): an upload that is still signed out is refused.
    if (this.reauth === "renew") throw this.renewWall() ?? new Failure("session", `The session for ${this.site.origin} is signed out (${probe}).`);
    await this.signInAfterRenew();
  }

  /** A renew refused by a bot wall, as the failure to report when nothing got past it. */
  private renewWall(): Failure | undefined {
    return this.renewBlocked ? this.blockedFailure("login.refresh.renew", this.renewBlocked) : undefined;
  }

  /** Chrome's sign-in after renew failed; when that does not complete either, a wall renew met is the cause. */
  private async signInAfterRenew(): Promise<Session> {
    try {
      return await this.signInOrFail();
    } catch (e) {
      if (e instanceof Failure && e.kind === "session") throw this.renewWall() ?? e;
      throw e;
    }
  }

  /** login.sessionProbe with the current session: "signed-out", or undefined (signed in, or the site is struggling). */
  private async askProbe(url: URL): Promise<"signed-out" | undefined> {
    let res: Answer;
    try {
      res = await this.fetchFollowing({ method: "GET", url: url.toString(), headers: requestHeaders({}, this.session?.headers ?? {}) });
    } catch (e) {
      if (e instanceof NeverSent) throw e; // site.never forbids the probe
      return undefined; // network trouble: the Operation itself reports it
    }
    if (res.end?.kind === "blocked") return undefined; // a bot wall, not a sign-out: the Operation reports it
    if (res.status >= 200 && res.status < 300 && !res.end) {
      this.probeSignedIn = true;
      return undefined;
    }
    if (res.status >= 500 || res.status === 429) return undefined; // the site is struggling, not signed out
    return "signed-out";
  }

  /**
   * The site refused the request as automated traffic (SPEC §10): network, never Drift, since
   * nothing in the site changed that a Contract describes. `blocked` names the bot protection.
   */
  private blockedFailure(what: Operation | string, blocked: string, fromChrome = this.site.transport === "browser"): Failure {
    const how = fromChrome ? ", even from Chrome" : "";
    const name = typeof what === "string" ? what : what.name;
    if (blocked === SIGN_IN_WALL) return signInWallFailure(name, fromChrome);
    if (blocked === RATE_LIMIT) return rateLimitFailure(this.origin);
    return new Failure("network", `${name}: the site refused the request as automated traffic${how} (bot protection: ${blocked}).`, { blocked });
  }

  /**
   * Concurrent auth failures (callEach) share one renewal or sign-in. One that failed (false, or thrown) stays the answer for
   * the rest of the run, so no sign-in is tried twice; one that succeeded is forgotten, for a refusal of the new Session.
   */
  private reauthenticate(): Promise<boolean> {
    if (this.reauthing) return this.reauthing;
    const once = this.reauthenticateOnce();
    this.reauthing = once;
    once.then((ok) => { if (ok && this.reauthing === once) this.reauthing = undefined; }, () => {});
    return once;
  }

  /**
   * After a 401/403: renew with the refresh token, else sign in again (login), or rerun bootstrap
   * (none). False when there is nothing left to try, so the refusal is Drift.
   */
  private async reauthenticateOnce(): Promise<boolean> {
    if (this.fresh) return false;
    if (this.reauth === "renew") return this.renew();
    if (this.site.auth === "login") {
      if (await this.renew()) return true;
      await this.signInAfterRenew();
      return true;
    }
    if (!this.site.bootstrap) return false;
    this.deps.note("rerunning bootstrap");
    await this.bootstrap();
    return true;
  }

  /** The variables as `op.variables` parses them; input, with nothing sent, when they fail it or would leave the Contract's path. */
  private validVariables(op: Operation, vars: unknown): unknown {
    const v = op.variables.safeParse(vars);
    if (!v.success) {
      const issues = v.error.issues.map((i) => `${fieldPath(i.path, op.variables) || "(variables)"}: ${i.message}`).join("; ");
      throw new Failure("input", `${op.name}: ${issues}`);
    }
    // A path variable that would leave the Contract's path is input, before the dry run (#265).
    if (op.rest) restPath(op, v.data);
    return v.data;
  }

  call: Call = ((op: Operation, vars: unknown) => this.perform(op, vars)) as Call;

  private async perform(op: Operation, vars: unknown, pause?: CallEachPause): Promise<unknown> {
    const problem = notFoundProblem(op, this.site);
    if (problem) throw new ContractError(problem);
    const data = this.validVariables(op, vars);
    // Before the dry run too: a request the CLI never sends is no dry run to confirm.
    const built = this.prebuild(op, data);
    const never = forbiddenOperation(this.site, op) ?? built?.rule;
    if (never) this.refuse(new NeverSent(never, op.name));
    if (op.effect === "write" && !this.confirm) throw new DryRun(op.name, data);
    await this.ensureSession();
    await this.probeSession();
    if (op.webmcp) return this.callTool(op, data);
    let sentGen = 0;
    const attempt = async (): Promise<Answer> => {
      sentGen = this.sessionGeneration;
      const answer = await this.send(op, data, built?.req, pause);
      const why = unsafeToResend(op, answer);
      // Whichever answer it is: the first, or the resend's after a renew.
      return why ? this.refuseResend(op, answer, why) : answer;
    };
    // Sent again at once when a renewal, sign-in or bootstrap replaced the Session since it was sent (callEach), else after reauthenticating.
    const anew = async (): Promise<boolean> => sentGen !== this.sessionGeneration || (await this.reauthenticate());
    let res = await attempt();
    // Renew, then sign in (or rerun bootstrap): each at most once a run, so this ends. A bot wall
    // is no sign-out: no sign-in gets past it, so none is spent on it.
    let doubted = false;
    for (;;) {
      while (res.end?.kind !== "blocked" && this.isAuthFailure(op, res) && (await anew())) res = await attempt();
      // A login site may send an expired Session to the page notFound.redirectTo names too: before the run has shown the
      // Session current, renew (else sign in) and send once more; that answer stands, the same redirect then is notFound (#273 review).
      if (doubted || res.end?.kind !== "not-found" || this.site.auth !== "login" || (sentGen === this.sessionGeneration && this.sessionProven())) break;
      doubted = true;
      if (!(await anew())) break;
      res = await attempt();
    }
    if (res.end?.kind === "blocked") throw this.blockedFailure(op, res.end.by);
    if (this.isAuthFailure(op, res)) throw this.authFailure(op, res);
    // The site took the Session (after any renewal or sign-in), whatever classify makes of the answer. Not a hook's
    // own session: renew's ctx.call to a token Operation answered says nothing about the Session (#198). Nor a rest.host
    // request that carried neither its cookie nor its authorization (restHostHeaders): the site never saw it (#263 review).
    if (!this.hook && carriesSession(op)) this.log.answered = true;
    // Set before classify, whose Contract check may still fail. After a write that ran, it is another write's (writeNotice).
    if (op.effect === "write" && answeredWithSuccess(op, res)) {
      if (this.log.writeRan) this.log.otherWriteSent = true;
      this.log.writeSent = true;
    }
    return this.classify(op, res);
  }

  /**
   * ctx.callEach (#296): one read Operation per item. Every item's variables are checked before anything is sent. The first
   * item goes alone, so a sign-in, renewal or bootstrap happens once; then at most CALL_EACH_CONCURRENCY at once. A 429
   * pauses all of them once. Items whose answer is `notFound` are left out; the rest keep the order of `varsList`.
   * A sign-in wall or that rate limit after at least one item returns them with `stopped` (#293); any other failure throws.
   */
  async callEach(op: Operation, varsList: unknown[]): Promise<{ items: { vars: unknown; result: unknown }[]; stopped?: PartialReason }> {
    if (op.effect !== "read" || op.webmcp) throw new ContractError(`callEach(${op.name}): callEach takes a read Operation sent as a request (REST, GraphQL or HTML), not a write or a WebMCP tool`);
    const n = varsList.length;
    if (n > CALL_EACH_MAX) throw new ContractError(`callEach(${op.name}): ${n} items, more than CALL_EACH_MAX (${CALL_EACH_MAX}): pass at most the command's --limit, and give --limit .max(CALL_EACH_MAX)`);
    const problem = notFoundProblem(op, this.site);
    if (problem) throw new ContractError(problem);
    for (const vars of varsList) this.validVariables(op, vars);
    if (n === 0) return { items: [] };

    const got = new Map<number, unknown>();
    let next = 0;
    let skipped = 0;
    let stopped: { error: unknown } | undefined;
    const pause: CallEachPause = { until: Promise.resolve(), waits: 0 };
    const one = async (i: number) => {
      for (;;) {
        await pausedFor(pause);
        if (stopped) return; // failed meanwhile: a wall is sent no more requests
        try {
          const result = await this.perform(op, varsList[i], pause);
          if (result === null && op.notFound) skipped++;
          else got.set(i, result);
          return;
        } catch (e) {
          if (!(e instanceof RateLimited)) throw e;
          if (stopped) throw rateLimitFailure(operationOrigin(op, this.site.origin, this.origin), e.waitMs);
          const wait = e.waitMs ?? this.deps.retryDelays.at(-1) ?? 0;
          if (e.epoch < pause.waits) continue; // sent before the shared wait started: it goes again after it
          if (pause.waits > 0 || wait > RETRY_AFTER_CAP_MS) throw rateLimitFailure(operationOrigin(op, this.site.origin, this.origin), e.waitMs);
          pause.waits++;
          const seconds = Math.ceil(wait / 1000);
          this.deps.note(e.waitMs === undefined ? `${op.name}: HTTP 429; pausing every call for ${seconds} s` : `${op.name}: HTTP 429, the site asked to wait ${seconds} s; pausing every call`);
          pause.until = this.deps.sleep(wait);
        }
      }
    };
    const take = async () => {
      const i = next++;
      try {
        await one(i);
      } catch (error) {
        // A failure that fails the command wins over an earlier one that would only make the result partial.
        if (!stopped || (partialReason(stopped.error) && !partialReason(error))) stopped = { error };
      }
    };
    const worker = async () => {
      while (!stopped && next < n) await take();
    };
    await take();
    if (!stopped) await Promise.all(Array.from({ length: Math.min(CALL_EACH_CONCURRENCY, n - 1) }, worker));

    const items = [...got.keys()].sort((a, b) => a - b).map((i) => ({ vars: varsList[i], result: got.get(i) }));
    if (skipped) this.deps.note(`${op.name}: ${skipped} of ${n} items no longer exist (notFound) and are left out`);
    if (!stopped) return { items };
    const reason = partialReason(stopped.error);
    if (!reason || items.length === 0) throw stopped.error;
    this.deps.note(`${op.name}: ${(stopped.error as Failure).message} Stopped after ${items.length} of ${n} items: the result is partial (partial.reason "${reason}").`);
    return { items, stopped: reason };
  }

  /** Ends a write that may have taken effect (unsafeToResend): it is never sent again, and the user checks on the site first. */
  private async refuseResend(op: Operation, res: Answer, why: "ran" | "signed-out"): Promise<never> {
    const how = why === "ran" ? "a sign-in error (UNAUTHENTICATED)" : signInAnswer(res);
    // WRITE_RAN must not swallow another write's hedge (writeNotice): one after the write that ran was not sent again either,
    // and the first write that ran takes over the marks of the writes before it.
    if (this.log.writeRan) this.log.otherWriteNotResent = true;
    else if (why === "ran") Object.assign(this.log, { otherWriteSent: this.log.writeSent, otherWriteNotResent: this.log.writeNotResent });
    // Before renewing: whatever fails from here on (renew's own request refused by site.never, a lock or save error)
    // still says the write may have taken effect (runTask marks the envelope writeNotResent).
    this.log.writeNotResent = true;
    // A write that ran and was answered 2xx (its root field answered) was also answered with success, as call() would mark
    // it (#155). A sign-in page never is: it cannot be told from a success that landed there.
    if (why === "ran" && answeredWithSuccess(op, res)) this.log.writeSent = true;
    // Its root field proves it ran, whatever the status: every envelope from here on says so without a hedge (#156).
    if (why === "ran") this.log.writeRan = true;
    // A write that ran was answered with this Session, but that proves the site took it only once this run has shown the
    // Session current: it signed in, renewed or bootstrapped, login.sessionProbe answered 2xx, or the site answered an earlier
    // Operation with it. A server that takes an expired token as no sign-in (a guest) still runs a guest-capable mutation and
    // refuses only the field that needs the user, so before that the Session is treated as one that may have expired (#154 review).
    const stale = why === "signed-out" || !this.sessionProven();
    // The write is not sent again, but the sign-in is still renewed where reauthenticate() would, so the next run is signed
    // in: login.refresh (plain fetch), else the headless sign-in from the profile, never headed Chrome (#150); on auth "none"
    // the bootstrap is rerun. Nothing proves the renewal took, so `next` keeps the login step for a run that ends this way
    // again. A site.never refusal of renew's or postLogin's request is the bug it is everywhere. A proven Session is left
    // alone: renewing it would only rotate the refresh token (#154).
    let renewed = false;
    let rebooted = false;
    try {
      if (stale && !this.fresh && this.site.auth === "login") renewed = (await this.renew()) || (this.reauth === true && (await this.silentSignIn()));
      if (stale && !this.fresh && this.site.auth === "none" && this.site.bootstrap && this.reauth === true) {
        this.deps.note("rerunning bootstrap");
        await this.bootstrap();
        rebooted = true;
      }
    } catch (e) {
      // Kept for runTask too: a command that catches what renewing threw still ends with it (#194).
      this.log.notResent = e;
      this.log.answered = false;
      throw e;
    }
    // Its own `next`: the generic session one ("run login, then rerun the command") could duplicate the write.
    // Kept for runTask: a command that catches it and returns still ends with it (#194).
    // A write that ran has an answer (a new item's id), and it is dropped: the envelope keeps values out and the Task ends
    // with this failure, so the message says where to find it (#157). A sign-in page has no answer to the write.
    const dropped = " Its answer (such as the id of what it created) is not passed on: find it on the site.";
    // A write that ran is told so, with nothing to check before running it again, nor a next that invites it (#156).
    const message = why === "ran"
      ? `${op.name}: the write ran, and the site also answered with ${how}. It was not sent again, and running it again would repeat it.${dropped}`
      : `${op.name}: the site answered with ${how}. The write may have taken effect, and it was not sent again: check on the site before running it again.`;
    // A write that ran with a proven Session is no lost sign-in: its root field shows the site took the request with what
    // the skill sends (this Session, or no sign-in on auth "none", which never ends as session, SPEC §7). A field that asks
    // for a sign-in all the same is the site changing away from the Contract (a field-level permission): drift auth, with the
    // drift `next`, no login step, and the Session left as it is, so no run reports it as a lost sign-in (#153, #154). With
    // a Session not yet proven, a login skill ends as session (renewed above), with the ran `next` (envelope.ts, ranNext). On
    // auth "none", a bootstrap rerun above means what it fetched (a guest token) had likely expired: no Drift, and never
    // session there (SPEC §7), so network with its own `next` and no Fingerprint.
    const took = this.site.auth === "none" ? "This skill uses the site without signing in" : "The site took the sign-in for the write itself";
    this.log.notResent = why === "ran" && rebooted
      ? new Failure("network", `${message} What this skill's bootstrap fetched had likely expired, so bootstrap has been rerun.`, {
          writeNotResent: true,
          writeRan: true,
          next: "What the skill's bootstrap fetched (such as a guest token) had likely expired and has been fetched again, so a later run (command or tool call) can go on.",
        })
      : why === "ran" && stale && this.site.auth === "login"
      ? new Failure("session", `${message} Nothing in this run had shown the saved sign-in to be current, and a site that takes an expired sign-in as none still runs such a write, so the sign-in is treated as expired.`, {
          writeNotResent: true,
          writeRan: true,
          ...(renewed && { signInRenewed: true }),
        })
      : why === "ran"
      ? new Failure("drift", `${message} ${took}, so the site has changed.`, {
          fingerprint: driftFingerprint(this.site, op.name, "auth", "", "UNAUTHENTICATED"),
          diff: [],
          writeNotResent: true,
          writeRan: true,
        })
      : new Failure("session", message, {
          writeNotResent: true,
          ...(renewed && { signInRenewed: true }),
          next: notResentNext(renewed, signInStep(this.site.skill, this.surface)),
        });
    // From here on, `answered` means an answer after this write and its renewal: remote mode marks the renewed Session
    // valid only then (#199). An answer before it (or to renew's own ctx.call) proves nothing about the renewed one.
    this.log.answered = false;
    throw this.log.notResent;
  }

  /**
   * Ends a write that may have reached the site and got no answer to go by (send): network, and, as refuseResend does,
   * marked not sent again, so whatever the run then fails with says it may have taken effect, and a command that catches
   * it still ends with it. After a write that ran, it is another write's (writeNotice). No renewal: nothing says the
   * sign-in was lost.
   */
  private writeUnanswered(message: string): never {
    if (this.log.writeRan) this.log.otherWriteNotResent = true;
    this.log.writeNotResent = true;
    this.log.notResent = new Failure("network", `${message} The write may have taken effect, and it was not sent again: check on the site before running it again.`, { writeNotResent: true });
    throw this.log.notResent;
  }

  /**
   * refuseResend's headless sign-in: true when it completed. One that cannot run (no Chrome, or a Chrome that fails to launch,
   * such as on a profile another Chrome holds) or fails on the way with a session failure is a sign-in that did not complete,
   * so the write's own failure stands: `login` then shows the cause. A site.never refusal, a mistake in site.ts, a write of
   * postLogin's own that was not sent again (Client.notResent, #200) and a Failure of another kind (a postLogin Drift) pass on.
   */
  private async silentSignIn(): Promise<boolean> {
    const mark = this.log.notResent;
    try {
      return (await this.signInHeadless()) !== null;
    } catch (e) {
      if (e instanceof NeverSent || e instanceof ContractError || this.log.notResent !== mark) throw e;
      if (e instanceof Failure && e.kind !== "session") throw e;
      return false;
    }
  }

  /** A refusal that is still one after everything reauthenticate() may try. */
  private authFailure(op: Operation, res: Answer): Failure {
    // Renew met a bot wall and no Chrome sign-in followed (the Setup page's check): the wall, not Drift.
    const wall = this.signedInHere ? undefined : this.renewWall();
    if (wall) return wall;
    const signIn = this.signedInHere ? "a fresh sign-in" : this.renewed ? "renewing the sign-in" : "a check of the saved sign-in";
    // The site's own sign-in page (login.paths, login.signedOutSelector) after the one sign-in a run is allowed: the
    // sign-in did not take, which is a session failure, not a change of the site away from a Contract.
    if (res.end?.kind === "signed-out" && res.end.by !== "host") {
      return new Failure("session", `${op.name}: the site still answers with ${signInAnswer(res)} after ${signIn}.`);
    }
    const after = this.site.auth === "login" ? signIn : this.site.bootstrap ? "rerunning bootstrap" : "a call without login";
    return this.drift(op, "auth", "", res.end ? "redirect" : String(res.status), `the site refused the request (HTTP ${res.status}) after ${after}`);
  }

  /**
   * A write Operation was sent and the site answered with success (runTask: any failure after it must say so). In this
   * run, a site hook's ctx.call included (RunLog), as for the two below.
   */
  get writeSent(): boolean { return this.log.writeSent; }

  /**
   * A write Operation got a sign-in page, or may have reached the site and got no answer (writeUnanswered), and was not sent
   * again (runTask: any failure after it must say so).
   */
  get writeNotResent(): boolean { return this.log.writeNotResent; }

  /** That write was a GraphQL write that ran (its root field answered): runTask marks the envelope writeRan (#156). */
  get writeRan(): boolean { return this.log.writeRan; }

  /** Another write of the run than the one that ran was answered with success, or was not sent again: runTask marks those too. */
  get otherWriteSent(): boolean { return this.log.otherWriteSent === true; }
  get otherWriteNotResent(): boolean { return this.log.otherWriteNotResent === true; }

  /** What refuseResend or writeUnanswered threw for that write (the last one): its failure, or what renewing the sign-in there threw. */
  get notResent(): unknown { return this.log.notResent; }

  /**
   * The site answered an Operation of this run without an auth failure or a bot wall: the Session works (remote mode marks
   * it valid only then, #198). A run that sent no Operation, a dry run's write, a refused or signed-out answer, a hook's
   * ctx.call on a session of its own (renew's, postLogin's, bootstrap's) and a rest.host Operation sent without the Session
   * (carriesSession) never set it.
   * A write not sent again clears it, so after one it means an answer after that write's renewal (#199).
   */
  get answered(): boolean { return this.log.answered; }

  /**
   * With a never list: the request this Operation sends with these variables (built once, the
   * session's headers added by send) and the rule it breaks, if any. Undefined without a list, or
   * when it cannot be built: its dry run or send() reports that, as without a list.
   */
  private prebuild(op: Operation, vars: unknown): { req: Request; rule?: NeverRule } | undefined {
    if (!Array.isArray(this.site.never) || this.site.never.length === 0) return undefined;
    try {
      const req = buildRequest(op, vars, { origin: operationOrigin(op, this.site.origin, this.origin), graphqlPath: this.site.graphqlPath, headers: {} });
      return { req, rule: forbiddenRequest(this.site, req) };
    } catch {
      return undefined;
    }
  }

  /**
   * The accounts under this login. A list fetched earlier is reused from session.json, ids only:
   * labels come from the site and may name a person, so they live only in this run's memory.
   * `refresh` fetches it again (an --account the cached list lacks, or labels to show the user).
   */
  async listAccounts(refresh = false): Promise<Account[]> {
    if (!this.site.accounts) return [];
    const s = await this.ensureSession();
    if (this.fetchedAccounts) return this.fetchedAccounts;
    if (!refresh && s.accounts) return s.accounts.map((a) => ({ id: String(a.id) }));
    const accounts = this.site.accounts;
    const mark = this.log.notResent;
    const raw = await this.withRefusals(() => accounts(this.siteCtx(s, true)), true);
    const list: Account[] = raw.map((a) => (typeof a === "string" ? { id: a } : { id: String(a.id), ...(a.label ? { label: String(a.label) } : {}) }));
    this.fetchedAccounts = list;
    // The accounts go onto session.json as it is now when it is the same login: another run may have
    // renewed it since, and its rotated refresh token must not be overwritten with a spent one.
    const loaded = this.session ?? s;
    const onDisk = this.persisted ? loadSession(this.dir) : null;
    const current = onDisk && sameLogin(onDisk, loaded.ids) && onDisk.fromProfile === loaded.fromProfile ? onDisk : loaded;
    const next = { ...current, accounts: list.map((a) => ({ id: a.id })) };
    // Saved only where a session is saved anyway (login, bootstrap): an auth "none" skill without
    // bootstrap keeps nothing on disk, so a stale list can never lock it.
    this.session = this.persisted && this.savesSession() ? saveSession(this.dir, next) : next;
    this.endIfNotResent(mark);
    return list;
  }

  private savesSession(): boolean {
    return this.site.auth === "login" || (this.site.bootstrap !== undefined && this.reauth === true);
  }

  /** The account a command runs for: --account (checked against the list), else the only one. */
  async resolveAccount(requested: string | undefined): Promise<string | undefined> {
    let list = await this.listAccounts();
    if (requested !== undefined) {
      // The cached list may predate an account the user added since: look again before refusing.
      if (list.length > 0 && !list.some((a) => a.id === requested)) list = await this.listAccounts(true);
      if (list.length > 0 && !list.some((a) => a.id === requested)) {
        throw new Failure("input", `${this.surface === "mcp" ? "The account argument" : "--account"} ${requested} is not one of the ${list.length} accounts under this login.`, { accounts: list });
      }
      return requested;
    }
    if (list.length > 1) list = await this.listAccounts(true); // the user picks by label
    if (list.length === 1) return list[0].id;
    if (list.length > 1) throw new Failure("input", `This login has ${list.length} accounts; pass ${this.surface === "mcp" ? "one id as the account argument" : "--account <id>"}.`, { accounts: list });
    return undefined;
  }

  private isAuthFailure(op: Operation, res: Answer): boolean {
    if (res.end?.kind === "signed-out") return true;
    // A refusal of the document itself, at any status: no sign-in changes it, so classify reports it (#250).
    if (refusesDocument(op, res.body)) return false;
    if (res.status === 401 || res.status === 403) return true;
    return op.graphql !== undefined && unauthenticated(res.body);
  }

  private async send(op: Operation, vars: unknown, prebuilt?: Request, pause?: CallEachPause): Promise<Answer> {
    const session = this.session ?? (await this.ensureSession());
    const origin = operationOrigin(op, this.site.origin, this.origin);
    const built = prebuilt ? withSessionHeaders(op, prebuilt, session.headers) : buildRequest(op, vars, { origin, graphqlPath: this.site.graphqlPath, headers: session.headers });
    const req = restHostHeaders(op, built, this.site);
    const where = new URL(req.url).origin;
    const delays = this.deps.retryDelays;
    let waited = false;
    for (let attempt = 0; ; attempt++) {
      let res: Answer | undefined;
      let transport: string | undefined;
      let left = true;
      // Under callEach every send, a resend after a renewal or a 5xx retry included, waits out the shared pause (#296 review).
      const epoch = pause ? await pausedFor(pause) : 0;
      try {
        res = await this.fetchFollowing(req, op.notFound?.redirectTo);
      } catch (e) {
        if (e instanceof Failure || e instanceof NeverSent) throw e; // no Chrome to send from (transport "browser"), or site.never
        transport = transportName(e);
        left = !neverSent(e);
      }
      if (res?.end?.kind === "blocked") return res; // a bot wall answers the same way again: call() reports it
      const serverError = res && op.graphql !== undefined ? gqlServerError(res.body) : undefined;
      const failed = transport !== undefined || res!.status === 429 || res!.status >= 500 || serverError !== undefined;
      if (!failed) return res!;
      if (transport === undefined && res!.status === 429) {
        // A rate limit (SPEC §10): the site's own Retry-After, waited for once when it is short, else the retries; then blocked "rate-limit".
        const wait = retryAfterMs(res!.retryAfter, Date.now());
        if (pause) throw new RateLimited(wait, epoch);
        if (!this.retry429) throw rateLimitFailure(where, wait);
        if (wait !== undefined && wait <= RETRY_AFTER_CAP_MS && !waited) {
          waited = true;
          this.deps.note(`${op.name}: HTTP 429, the site asked to wait ${Math.ceil(wait / 1000)} s; waiting`);
          await this.deps.sleep(wait);
          continue;
        }
        if (waited || wait !== undefined || attempt >= delays.length) throw rateLimitFailure(where, wait);
        this.deps.note(`${op.name}: HTTP 429, retrying`);
        await this.deps.sleep(delays[attempt]!);
        continue;
      }
      // A write that may have reached the server is never resent (a 429, refused before it was taken, is handled above).
      const retryable = op.effect === "read";
      const why =
        transport !== undefined ? `connection failed: ${transport}` : res!.status < 500 && serverError ? `GraphQL ${serverError}` : `HTTP ${res!.status}`;
      if (!retryable || attempt >= delays.length) {
        // A write that may have reached the site (a timeout, a reset, a 5xx, a GraphQL server error; not a connection that
        // never opened) may have taken effect: marked as refuseResend marks one, so every envelope from here on says so (#242).
        if (!retryable && left) this.writeUnanswered(`${where} isn't responding (${why}).`);
        throw new Failure("network", `${where} isn't responding (${why}).`);
      }
      this.deps.note(`${op.name}: ${why}, retrying`);
      await this.deps.sleep(delays[attempt]);
    }
  }

  /** fetch with redirects followed by hand: a login-host redirect means logged out, an off-site one is reported. */
  private async fetchFollowing(req: Request, notFoundPath?: string): Promise<Answer> {
    let { url, method, body, headers, credentials } = req;
    // A read may pass through the site's own sign-in page on its way to the page (a valid session forwarded on): only an
    // answer that ends on a login.paths page is signed out. Any other method stops at the first hop onto one.
    const read = req.method === "GET" || req.method === "HEAD";
    const signInPage = (u: string) => signedOutUrl(this.site, u, this.origin);
    for (let hop = 0; hop < 6; hop++) {
      // deps.fetch is site.never's guard: every hop is checked, a redirect may lead to a forbidden path.
      const r = await this.deps.fetch(url, { method, headers, body, redirect: "manual", ...(credentials ? { credentials } : {}) });
      const location = r.headers.get("location");
      if (r.status < 300 || r.status >= 400 || !location) {
        const { body, bytes } = await readBody(r);
        const contentType = r.headers.get("content-type") ?? undefined;
        const answer: Answer = { status: r.status, body, bytes, contentType };
        if (r.status === 429) answer.retryAfter = r.headers.get("retry-after") ?? undefined;
        const blocked = blockSignal(r.status, r.headers, body);
        if (blocked) answer.end = { kind: "blocked", by: blocked };
        // site.signInWall: a signed-out site answered a read with its sign-in page in place (a redirect to one is the
        // branch below). Never a write: it may have run, and "try again in a few hours" would send it twice.
        else if (read && this.shows(signInWallSelector(this.site), answer)) answer.end = { kind: "blocked", by: SIGN_IN_WALL };
        // The answer's own page is the site's sign-in page: signed out, whatever it holds (a read that was sent there).
        else if (hop > 0 && signInPage(url) === "path") answer.end = { kind: "signed-out", by: "path" };
        // login.signedOutSelector: a 2xx that renders the sign-in form in place. An HTML answer only, never a JSON one.
        else if (this.shows(signedOutSelector(this.site), answer)) answer.end = { kind: "signed-out", by: "selector" };
        return answer;
      }
      const next = new URL(location, url);
      const redirect = (end: AnswerEnd): Answer => ({ status: r.status, body: undefined, end });
      const blocked = blockHost(next);
      if (blocked) return redirect({ kind: "blocked", by: blocked });
      if (read && isSignInWall(this.site, next.href, this.origin)) return redirect({ kind: "blocked", by: SIGN_IN_WALL });
      const signIn = signInPage(next.href); // `next` is resolved, so a relative Location counts too
      if (signIn === "host" || (signIn === "path" && !read)) return redirect({ kind: "signed-out", by: signIn });
      // On the origin, or on the Operation's own host (rest.host, #263 review).
      const notFoundHere = next.origin === new URL(this.origin).origin || next.origin === new URL(req.url).origin;
      if (notFoundPath !== undefined && notFoundHere && next.pathname === notFoundPath) return redirect({ kind: "not-found" });
      if (next.origin !== new URL(url).origin) {
        // site.redirectHosts: a read may follow the site to one of its own other hosts, without the headers fetch drops.
        if (!read || !isRedirectHost(this.site, next)) return redirect({ kind: "offsite" });
        const drops = hopDrops(new URL(url), next, siteDomain(this.origin));
        headers = Object.fromEntries(Object.entries(headers).filter(([name]) => !drops.includes(name.toLowerCase())));
      }
      if (r.status === 303 || ((r.status === 301 || r.status === 302) && method !== "GET" && method !== "HEAD")) {
        method = "GET";
        body = undefined;
      }
      url = next.toString();
    }
    return { status: 310, body: undefined, end: signInPage(url) === "path" ? { kind: "signed-out", by: "path" } : { kind: "offsite" } };
  }

  /** Whether a 2xx HTML answer shows `selector`'s element (login.signedOutSelector, signInWall.selector). */
  private shows(selector: string | undefined, answer: Answer): boolean {
    const { status, contentType, bytes } = answer;
    if (!selector || status < 200 || status >= 300 || !isHtmlType(contentType) || bytes === undefined) return false;
    return htmlMatches(pageOf(answer), selector);
  }

  private classify(op: Operation, res: Answer): unknown {
    const { status, body } = res;
    if (res.end?.kind === "offsite") return this.fail(op, "http", "", String(status), `the site now redirects this request elsewhere (HTTP ${status})`);
    if (res.end?.kind === "not-found" || (!res.end && op.notFound?.status?.includes(status))) return this.notFound(op, res);
    if (status === 404 || status === 405) return this.fail(op, "http", "", String(status), `the site no longer serves this request (HTTP ${status})`);
    if (op.graphql !== undefined) {
      const errors = gqlErrors(body);
      if (op.persistedQuery && errors.some(isPersistedMiss))
        return this.fail(op, "graphql", "", "PERSISTED_QUERY_NOT_FOUND", "the site no longer knows this persisted query's hash: its frontend now sends another one");
      if (!op.persistedQuery && errors.some(wantsPersisted))
        return this.fail(op, "graphql", "", "PERSISTED_QUERY_REQUIRED", "the site runs only persisted queries and refuses query text: send this one by its hash (persistedQuery in the Contract; site-cli-creator's contracts.md, Persisted queries)");
      const invalid = errors.find(isValidation);
      if (invalid) {
        const path = gqlPath(gqlMessage(invalid));
        const code = gqlCode(invalid);
        return this.fail(op, "graphql", path, code, `the site's GraphQL schema rejected the query${path ? ` at ${path}` : ""}`, [{ path, code: code || "validation" }]);
      }
      const rejected = errors.find((e) => INPUT_CODES.has(gqlCode(e)));
      if (rejected || ((status === 400 || status === 422) && errors.length > 0)) {
        const code = (rejected && gqlCode(rejected)) || String(status);
        return this.fail(op, "input-rejected", "", code, `the site rejected variables that passed the Contract (${code})`);
      }
    }
    if (status === 400 || status === 422) {
      const { fields, omitted } = op.graphql === undefined ? rejectedFields(body, op.variables) : { fields: [], omitted: 0 };
      const why = `the site rejected variables that passed the Contract (HTTP ${status})`;
      if (fields.length === 0) return this.fail(op, "input-rejected", "", String(status), why);
      return this.fail(op, "input-rejected", fields[0], String(status), `${why} at ${fields.join(", ")}${omitted > 0 ? ` and ${omitted} more` : ""}`, fields.map((path) => ({ path, code: "rejected" })));
    }
    if (status < 200 || status >= 300) return this.fail(op, "http", "", String(status), `unexpected HTTP ${status}`);
    return this.parse(op, op.html ? this.pickHtml(op, op.html, res) : body);
  }

  /** The answer the Contract's `notFound` declares: null, or Drift under check (notFoundIsDrift). */
  private notFound(op: Operation, res: Answer): null {
    if (!this.notFoundIsDrift) return null;
    const what = res.end?.kind === "not-found" ? `redirects this request to ${op.notFound!.redirectTo} (HTTP ${res.status})` : `answered HTTP ${res.status}`;
    return this.fail(op, "http", "", String(res.status), `the site ${what}, which the Contract reads as notFound, though check sent an id from its needs`);
  }

  /** What `response` makes of the answer's value; a mismatch is zod Drift. */
  private parse(op: Operation, picked: unknown): unknown {
    const parsed = op.response.safeParse(picked);
    if (parsed.success) return parsed.data;
    const diff = zodDiff(parsed.error.issues, picked, op.response);
    const first = diff[0] ?? { path: "", code: "" };
    return this.fail(op, "zod", first.path, first.code, `the response no longer matches the Contract at ${first.path || "(root)"} (${first.code})`, diff);
  }

  /** The WebMCP transport, which defaultDeps always gives; a Deps without one (a test's) cannot run a WebMCP Operation. */
  private tools(op: Operation): WebMcpTransport {
    if (!this.deps.webmcp) throw new ContractError(`${op.name} is a WebMCP Operation, and this run has no Chrome for its tool (Deps.webmcp)`);
    return this.deps.webmcp;
  }

  /**
   * `run` on the tool's page, signed in (the session's cookies go into Chrome): its page's sign-in page, or a 401 or 403
   * the site answered the page with, renews or signs in as a request's does (reauthenticate) and runs it again, a bot wall
   * is network with `blocked`, and a request site.never forbids (the page's or the tool's own, aborted) is NeverSent.
   * Chrome that cannot load the page, or a page the site answered with 5xx or 429, is network, tried again as `send` tries
   * a request: a read always, a write only before its tool was called, with no wait for a Retry-After (Chrome's error
   * carries none); one that ends on a 429 is `blocked` rate-limit. Once a write's tool was called (`called`, or any
   * error of a call (`calls`) but a `browser-page` one: Chrome closed or a protocol error after the call was sent, too)
   * it may have taken effect: never called again, and marked as a write not sent again.
   */
  private async onToolPage<T extends ToolAnswer | ToolFound>(op: Operation, calls: boolean, run: (cookie: string | undefined) => Promise<T>): Promise<Exclude<T, { kind: "signed-out" | "blocked" | "never" }>> {
    const write = op.effect === "write";
    const attempt = async (): Promise<T> => {
      const session = this.session ?? (await this.ensureSession());
      const delays = this.deps.retryDelays;
      let answer: T;
      for (let tries = 0; ; tries++) {
        try {
          answer = await run(headerValue(session.headers, "cookie"));
          break;
        } catch (e) {
          if (e instanceof Failure) throw e; // no Chrome
          const name = transportName(e);
          const why = `${this.origin} isn't responding (${name}).`;
          if (write && calls && !name.startsWith("browser-page")) this.writeUnanswered(why);
          // A write's page that failed to load: nothing was called yet. Anything else may have reached the tool.
          if ((write && !name.startsWith("browser-page")) || tries >= delays.length) throw name.endsWith("-429") ? rateLimitFailure(this.origin) : new Failure("network", why);
          this.deps.note(`${op.name}: ${name}, retrying`);
          await this.deps.sleep(delays[tries]);
        }
      }
      const called = "called" in answer && answer.called === true;
      if (answer.kind === "never") {
        const refused = new NeverSent(answer.rule, op.name, called);
        if (write && called) this.toolNotResent(refused);
        this.refuse(refused);
      }
      if (answer.kind === "signed-out" && write && called) await this.refuseResend(op, signedOutAnswer(answer), "signed-out");
      if (answer.kind === "blocked" && write && called) {
        const blocked = this.blockedFailure(op, answer.by, true);
        throw this.toolNotResent(new Failure(blocked.kind, blocked.message, { ...blocked.details, writeNotResent: true }));
      }
      return answer;
    };
    let res = await attempt();
    while (res.kind === "signed-out" && (await this.reauthenticate())) res = await attempt();
    if (res.kind === "blocked") throw this.blockedFailure(op, res.by, true);
    if (res.kind === "signed-out") throw this.authFailure(op, signedOutAnswer(res));
    return res as Exclude<T, { kind: "signed-out" | "blocked" | "never" }>;
  }

  /**
   * Marks a write whose tool was called and ended in `failure` as one not sent again (it may have done part of its work),
   * as writeUnanswered marks a request's: runTask then ends with `failure`, and every envelope from here on says so.
   */
  private toolNotResent<E>(failure: E): E {
    if (this.log.writeRan) this.log.otherWriteNotResent = true;
    this.log.writeNotResent = true;
    this.log.notResent = failure;
    return failure;
  }

  /**
   * A WebMCP Operation (call): its page's tool compared with the Contract as `check` does (toolDrift), so a tool whose
   * schema changed is that Drift and never called; then called with the variables, its result (or what webmcp.from
   * picks) parsed by `response`.
   */
  private async callTool(op: Operation, vars: unknown): Promise<unknown> {
    const { page, tool, from } = op.webmcp!;
    const drift = await this.toolDrift(op);
    if (drift) throw drift;
    const answer = await this.onToolPage(op, true, (cookie) => this.tools(op).invoke(page, tool, vars, cookie));
    if (answer.kind === "missing") return this.fail(op, "webmcp", "", "missing", `the page ${page} no longer registers the tool ${tool}`);
    if (!this.hook) this.log.answered = true;
    if (answer.kind === "error") {
      // The tool's error text is the site's and may hold values: never passed on. A write that threw may have done part of its work.
      const failure = this.drift(op, "webmcp", "", "tool_error", `the tool ${tool} reported an error`);
      if (op.effect === "write") {
        failure.details.writeNotResent = true;
        this.toolNotResent(failure);
      }
      throw failure;
    }
    if (op.effect === "write") {
      if (this.log.writeRan) this.log.otherWriteSent = true;
      this.log.writeSent = true;
    }
    if (!from) return this.parse(op, answer.output);
    let picked: unknown;
    try {
      picked = from(answer.output);
    } catch {
      picked = undefined;
    }
    if (picked === undefined) return this.fail(op, "webmcp", "from", "no_result", "the tool's result no longer holds what webmcp.from picks");
    return this.parse(op, picked);
  }

  /**
   * `check`, and callTool before every call: whether a WebMCP Operation's tool still matches its Contract on its page
   * (registered, the same inputSchema and, when the Contract keeps one, outputSchema; prose aside), as webmcp Drift;
   * undefined when it does. Calls nothing.
   */
  async toolDrift(op: Operation): Promise<Failure | undefined> {
    const { page, tool, inputSchema, outputSchema } = op.webmcp!;
    await this.ensureSession();
    await this.probeSession();
    const found = await this.onToolPage(op, false, (cookie) => this.tools(op).find(page, tool, cookie));
    if (found.kind === "missing") return this.drift(op, "webmcp", "", "missing", `the page ${page} no longer registers the tool ${tool}`);
    const diff = [
      ...schemaDiff(inputSchema, found.tool.inputSchema ?? {}, "inputSchema"),
      ...(outputSchema ? schemaDiff(outputSchema, found.tool.outputSchema ?? {}, "outputSchema") : []),
    ];
    const first = diff[0];
    return first && this.drift(op, "webmcp", first.path, first.code, `the tool ${tool}'s schema changed at ${first.path} (${first.code})`, diff);
  }

  /** The values html.fields picks from the page (or from the HTML html.from finds in a JSON answer); a changed layout is Drift. */
  private pickHtml(op: Operation, html: HtmlContract, res: Answer): Record<string, unknown> {
    const out = extractHtml(this.htmlOf(op, html, res), html.fields);
    if (out.ok) {
      if (!html.extra) return out.value;
      const extra = extraValues(html, res.body);
      if (!extra) return this.fail(op, "html", "extra", "no_match", "the answer no longer carries the values html.extra reads");
      return { ...out.value, ...extra };
    }
    const why = out.code === "no_match" ? `the page no longer has the element html.fields looks for at ${out.path}` : `the inline JSON at ${out.path} no longer parses`;
    return this.fail(op, "html", out.path, out.code, why, [{ path: out.path, code: out.code }]);
  }

  /** The HTML an HTML Operation reads: what html.from finds in the JSON, or the answer's own text; else Drift. */
  private htmlOf(op: Operation, html: HtmlContract, res: Answer): HtmlPage {
    if (html.from) {
      let found: unknown;
      try {
        found = html.from(res.body);
      } catch {
        found = undefined;
      }
      if (typeof found !== "string") return this.fail(op, "html", "from", "not_html", "the answer no longer carries HTML where html.from looks");
      return new HtmlPage(found);
    }
    // An answer that is not JSON by its content-type is the text it is (`3` is a fragment, not a number), decoded by the
    // page's own charset (#108).
    const jsonType = /json/i.test(res.contentType ?? "");
    if (res.bytes !== undefined && !jsonType && (res.contentType !== undefined || typeof res.body === "string")) return pageOf(res);
    if (res.body === undefined) return new HtmlPage(""); // an empty answer (a fragment endpoint with no results): an empty fragment
    if (typeof res.body === "string") return new HtmlPage(res.body); // a JSON string of HTML, unescaped by JSON.parse
    return this.fail(op, "html", "", "not_html", "the site no longer answers this request with HTML (JSON)");
  }

  drift(op: Operation, breakType: BreakType, path: string, code: string, why: string, diff: DiffEntry[] = []): Failure {
    return new Failure("drift", `${op.name}: ${why}.`, {
      fingerprint: driftFingerprint(this.site, op.name, breakType, path, code),
      diff,
    });
  }

  private fail(op: Operation, breakType: BreakType, path: string, code: string, why: string, diff: DiffEntry[] = []): never {
    throw this.drift(op, breakType, path, code, why, diff);
  }
}

/** The name=value pairs of a response's Set-Cookie headers (SiteCtx.cookies). */
export function setCookiePairs(headers: Headers): [string, string][] {
  const out: [string, string][] = [];
  for (const c of headers.getSetCookie?.() ?? []) {
    const pair = c.split(";")[0]!;
    const eq = pair.indexOf("=");
    if (eq > 0) out.push([pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()]);
  }
  return out;
}

/** Error codes of a request that never reached the site (Bun's fetch, Node's): safe to send again. */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ConnectionRefused", "FailedToOpenSocket"]);

function neverSent(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code ?? (e as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === "string" && NEVER_SENT.has(code);
}

/** What a network failure names a transport error by: its code (ECONNRESET, browser-tab), else its name (TimeoutError, whose DOMException code is a number). */
export function transportName(e: unknown): string {
  const code = (e as { code?: unknown })?.code;
  return (typeof code === "string" && code) || (e as Error)?.name || "error";
}

/** Codes of a connection that broke or never opened (Bun's fetch, Node's: ECONNRESET, ENOTFOUND), and transport "browser"'s. */
const UNANSWERED = /^((?!ERR_)E[A-Z_]+|ConnectionRefused|ConnectionClosed|FailedToOpenSocket|browser-.+)$/;

/**
 * A request that got no answer: a connection error, or its signal timed out (TimeoutError). Not a programming error with
 * a code (ERR_INVALID_URL), a file the hook cannot read (ENOENT: a system error names its syscall, fetch's never does),
 * fetch's TypeError for a redirect loop, nor a hook's own AbortError.
 */
function unanswered(e: unknown): boolean {
  const { code, syscall } = (e ?? {}) as { code?: unknown; syscall?: unknown };
  return (typeof code === "string" && UNANSWERED.test(code) && syscall === undefined) || (e as Error)?.name === "TimeoutError";
}

/** Ids in key order, so two sessions' ids compare equal whatever order postLogin returned them in. */
function sortedIds(ids: Record<string, string>): [string, string][] {
  return Object.entries(ids).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Whether a saved session has these chain-root ids (empty equals empty). */
function sameLogin(saved: Session, ids: Record<string, string>): boolean {
  return JSON.stringify(sortedIds(saved.ids)) === JSON.stringify(sortedIds(ids));
}

/** How long one renew call may take; well under renew.lock's 60 s staleness. */
const RENEW_TIMEOUT_MS = 30_000;

/** `work`, or a TimeoutError after `ms`: the request may have reached the site, so it is not sent again. */
async function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout(); // cancel the request itself, not only the wait for it
      reject(Object.assign(new Error("renew took too long"), { name: "TimeoutError" }));
    }, ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
