// The Capture's bookkeeping, separate from the browser so it can be tested
// with plain objects. Input is one request (and maybe its response); output
// is shapes only. Values never leave this module: bodies are reduced to
// shapes, paths are redacted, header values survive only on the allowlist
// and for the headers that name the frontend app (isClientHeader).
// Values are held in memory only, to recognise them when they reappear in a
// URL path (a username, a search term), and are never written anywhere.

import { decodeJwt, onSiteDomain, siteDomain } from "../../starter/skill/cli/src/runtime/site";
import { bodyShape, type BodyShape } from "./body-shape";
import { isClientHeader } from "./capture-hints";
import { graphqlFromBody, graphqlFromSearch, isGraphqlPath, type GraphqlCall } from "./graphql";
import { embeddedHtml, looksLikeHtml, outlineHasData } from "./html-outline";
import { LinkedSlugs, PageData } from "./linked-slugs";
import { mergeOperation, pageLoad, type Effect, type OperationShape, type SocketEntry } from "./operation-shape";
import { claimsShape, collectStrings, isIdLike, isNextData, isValueLikeKey, mapSegments, mediaType, parseJson, queryShape, redactPath, safeDecode, shapeOf, type Shape } from "./shape";
import { isLoginHostName, isSignInForm, isSignInProviderHost, isSignInRequest, isSignInStep, namesChange } from "./sign-in-steps";
import { LISTED, NAMED, PROSE_KEYS, publishedSchema } from "../../starter/skill/cli/src/runtime/webmcp";

/** Header values kept verbatim: they describe the protocol, never the user. */
const HEADER_VALUE_ALLOWLIST = new Set([
  "content-type",
  "accept",
  "x-requested-with",
  "apollo-require-preflight",
  "x-apollo-operation-name",
]);

/** A version string, which names the app's build in a client-identification header: `4.2.0`, `2026.12.4`, `v1.2.3-beta`. */
const VERSION = /^v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?$/i;

const RECORDED_RESOURCE_TYPES = new Set(["fetch", "xhr", "document", "eventsource"]);
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** The families of static assets a page fetches that are never an Operation (#307). */
export type AssetFamily = "tiles" | "glyphs" | "sprites" | "fonts" | "images";
const TILE_PATH = /\/\d+\/\d+\/\d+(?:@\d+x)?(?:\.\w+)?$/;
const GLYPH_PATH = /\/\d+-\d+(?:\.pbf)?$/;

/** The asset family a read's path names: a vector tile, a glyph range, a sprite, a font or an image file. */
function pathAsset(pathname: string): AssetFamily | undefined {
  if (GLYPH_PATH.test(pathname) && /\.pbf$/i.test(pathname)) return "glyphs";
  if (/\.(?:pbf|mvt)$/i.test(pathname)) return "tiles";
  if (/\/sprite[^/]*\.json$/i.test(pathname)) return "sprites";
  if (/\.(?:woff2?|ttf|otf|eot)$/i.test(pathname)) return "fonts";
  if (/\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp)$/i.test(pathname)) return "images";
  return undefined;
}

/**
 * The asset family an answer's content type names. `image/*` is never an asset by type (a QR code, a chart or a
 * thumbnail an API answers is the Task's data), and protobuf on any other path than a tile's or glyph range's is a
 * site's own API.
 */
function typeAsset(pathname: string, contentType: string | undefined): AssetFamily | undefined {
  if (contentType === "application/vnd.mapbox-vector-tile") return "tiles";
  if (/^(?:font\/|application\/(?:x-)?font-)/.test(contentType ?? "")) return "fonts";
  if (contentType === "application/x-protobuf" || contentType === "application/protobuf") {
    if (TILE_PATH.test(pathname)) return "tiles";
    if (GLYPH_PATH.test(pathname)) return "glyphs";
  }
  return undefined;
}

const STREAM_TYPES = new Set(["text/event-stream", "application/x-ndjson", "multipart/x-mixed-replace"]);
/** Whether a Content-Type names an answer that stays open and keeps sending (#317). */
export const isStreamType = (contentType: string | undefined) => STREAM_TYPES.has(mediaType(contentType) ?? "");

export type RequestInfo = {
  method: string;
  url: string;
  headers: Record<string, string>;
  postData: Buffer | null;
  resourceType: string;
  /** The URL of the tab's page when the request was sent (for a page load, the page it loads). */
  page?: string;
  /** The tab the request was sent from (capture.ts passes its Playwright Page), whose gestures count for it. */
  tab?: object;
};

type ResponseInfo = {
  status: number;
  headers: Record<string, string>;
  body: Buffer | null;
};

type PlannedCall = { key: string; shape: OperationShape; responseIndex?: number };

export type Planned = {
  seq: number;
  calls: PlannedCall[];
  effect: Effect;
  /** Part of signing in (a login host, a token or post-login step): never aborted. */
  loginFlow: boolean;
  /** Named by --allow-read: never aborted. */
  allowedRead: boolean;
  /** A Next.js server action (`next-action` header). */
  serverAction?: boolean;
  /** As sent, for resolving the links in its answer. In memory only. */
  url: string;
  /** The tab it was sent from (RequestInfo.tab). */
  tab?: object;
  /** Sent to a login host (site.ts login.hosts, --login-host, a sign-in provider's host: isLoginHost). */
  loginHost: boolean;
  /** `host/path` as sent and with the path redacted, for --allow-read and --write-op matching. In memory only. */
  where: string[];
};

/** What plan() reads off a request before it knows whether it carries GraphQL or is a REST call. */
type Sent = {
  method: string;
  url: URL;
  host: string;
  /** The path, redacted. */
  path: string;
  where: string[];
  base: Pick<OperationShape, "resourceType" | "host" | "method" | "path" | "pages">;
  request(extra: Partial<OperationShape["request"]>): OperationShape["request"];
  declaredLoginHost: boolean;
  /** A declared login host, or one only named like it. */
  signInHost: boolean;
};

const noOutcome = () => ({ responses: [], seen: 0, aborted: 0 });

/** `host/path` with the path redacted and as sent: what --allow-read and --write-op match a part of. In memory only. */
const whereOf = (url: URL) => [`${url.hostname}${redactPath(url.pathname)}`, `${url.hostname}${url.pathname}`];

/**
 * Header names, with values only for the allowlist and, in a request (`request`), for the client-identification
 * headers (#250): they name the frontend app and its version, never the user, and a site that wants them needs their
 * values in site.ts `headers`. One whose value the Capture saw elsewhere or that looks like an id is still redacted, in
 * operations() (isClientValue).
 */
function headerShape(headers: Record<string, string>, skip: (name: string) => boolean = () => false, request = false): Record<string, string | null> {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const out: Record<string, string | null> = {};
  for (const name of [...lower.keys()].sort()) {
    if (name.startsWith(":") || skip(name)) continue;
    const value = lower.get(name) as string;
    if (request && isClientHeader(name)) out[name] = value;
    else if (!HEADER_VALUE_ALLOWLIST.has(name)) out[name] = null;
    else out[name] = name === "content-type" ? (mediaType(value) ?? null) : value;
  }
  return out;
}

function header(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : undefined;
}

/** Cookie names from a Set-Cookie header value (Playwright joins several with newlines). Never the values. */
export function setCookieNames(value: string | undefined): string[] {
  if (!value) return [];
  const names = value
    .split("\n")
    .map((line) => line.split(";", 1)[0]!.split("=", 1)[0]!.trim())
    .filter((n) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(n));
  return [...new Set(names)].sort();
}

/** The claim names and types of a bearer JWT, or undefined when the header holds none. Never the values. */
export function bearerClaims(authorization: string | undefined): Shape | undefined {
  const token = authorization?.match(/^Bearer\s+([\w-]+)\.([\w-]+)\.([\w-]*)$/i);
  if (!token) return undefined;
  try {
    const payload = decodeJwt(token[0]);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    return claimsShape(payload as Record<string, unknown>);
  } catch {
    return undefined;
  }
}

function httpHost(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.hostname;
  } catch {
    return null;
  }
}

/** The --block part `url` contains: host (with and without its port), path and query as sent, no scheme; http(s) only. */
export function blockedBy(url: string, block: readonly string[]): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  const where = [u.hostname, u.host].map((h) => `${h}${u.pathname}${u.search}`);
  return block.find((p) => where.some((w) => w.includes(p)));
}

type RecorderOptions = {
  origin: string;
  /** Login hosts named in site.ts or with --login-host: their requests are sign-in steps. */
  loginHosts?: string[];
  /** --write: the Task's one write goes through for real. */
  allowWrite?: boolean;
  /** --write-op: the write that may go through (a GraphQL operationName, a REST `METHOD /path` as the Capture names it, or a part of `host/path`). */
  writeOp?: string;
  /** --allow-read: requests the maintainer declares as reads (a GraphQL operationName, or a part of `host/path`). */
  allowRead?: string[];
  /** --block: parts of a URL the Capture never requests, on any host. */
  block?: string[];
  /** --url: its path's segments are values when the site's data holds them (PageData, #251). */
  startUrl?: string;
  /** false for a skill whose site.ts says auth: "none" (#272): it has no sign-in, so signInSuspect names no host and signInHosts stays empty. */
  signIn?: boolean;
};

export class CaptureRecorder {
  private readonly originHost: string;
  private readonly domain: string;
  private readonly loginHosts: Set<string>;
  private readonly allowWrite: boolean;
  private readonly signIn: boolean;
  private readonly writeOp?: string;
  private readonly allowRead: string[];
  private readonly block: string[];
  private writeUsed = false;
  /** The tabs the user clicked, typed or submitted in since each one's page loaded. */
  private readonly gestures = new Set<object>();
  private seq = 0;
  /** Each Operation's shape, and the URL of its first call as sent (memory only). */
  private readonly ops = new Map<string, { first: number; shape: OperationShape; url: string }>();
  /** The requests plan() left out by their path, counted by asset family (#307). */
  private readonly assetsByPath: Partial<Record<AssetFamily, number>> = {};
  /** The URL each Operation operations() returned was first sent to: memory only, never in a shape (sentUrl). */
  private readonly sentUrls = new WeakMap<OperationShape, string>();
  /** Hosts this Capture's tabs loaded a page from (host names only). */
  private readonly pageHosts = new Set<string>();
  /** Values seen in bodies, variables and query strings, as sent. Memory only. */
  private readonly values = new Set<string>();
  private readonly valueWords = new Set<string>();
  /** Other headers' values and their parts (a cookie's, a token's), held only to redact a client header that repeats one. */
  private readonly headerValues = new Set<string>();
  /** Strings the site answered with (response bodies): the user's data lives there. */
  private readonly receivedValues = new Set<string>();
  private readonly linked = new LinkedSlugs();
  private readonly pageData: PageData;
  /** The calls of the write that went through with --write. */
  private written: OperationShape[] = [];
  /** Writes aborted on hosts outside the recorded scope: method, host and path, each path redacted so far. */
  private readonly blocked: [method: string, host: string, path: string][] = [];
  /** Requests --block named, aborted before any other rule: method, host and path, each path redacted so far. */
  private readonly blockHits: [method: string, host: string, path: string][] = [];
  /** Redirect hops into a --block URL, which reached the site: as blockHits. */
  private readonly redirectHits: [method: string, host: string, path: string][] = [];
  /** WebSockets the pages opened, by host and redacted path, in the order first opened. */
  private readonly socketsSeen = new Map<string, SocketEntry>();
  /**
   * Per host: the single digit 1-9 that every REST call to it starts its path with, followed by another segment (an
   * API version, `/1/indexes/…`); null once a call had another or none. Two digits are never a version: they may be
   * a user's id (`/42/orders`) (SPEC §3).
   */
  private readonly versions = new Map<string, string | null>();
  /**
   * Hosts other than the origin's that sign-in steps went to (host names only): what site.ts
   * `login.hosts` must list. A sign-in step there, or a page on a host named like a sign-in host.
   */
  readonly signInHosts = new Set<string>();

  constructor(opts: RecorderOptions) {
    this.originHost = new URL(opts.origin).hostname;
    this.domain = siteDomain(opts.origin);
    this.loginHosts = new Set((opts.loginHosts ?? []).map((h) => h.toLowerCase()));
    this.allowWrite = opts.allowWrite ?? false;
    this.signIn = opts.signIn ?? true;
    this.writeOp = opts.writeOp?.trim() || undefined;
    this.allowRead = (opts.allowRead ?? []).map((p) => p.trim()).filter(Boolean);
    this.block = opts.block ?? [];
    const start = opts.startUrl ? new URL(opts.startUrl).pathname.split("/").filter(Boolean).map(safeDecode) : [];
    this.pageData = new PageData(new Set(start));
  }

  /** Named in site.ts or with --login-host, or a well-known sign-in provider's host. */
  isLoginHost(host: string): boolean {
    return this.loginHosts.has(host.toLowerCase()) || isSignInProviderHost(host);
  }

  /** A tab loaded a page from `url`'s host (capture.ts reports every main-frame page load). */
  notePageHost(url: string): void {
    const host = httpHost(url);
    if (host) this.pageHosts.add(host);
  }

  /**
   * The host of an aborted write when it may be a sign-in host the maintainer must name with
   * --login-host: not the origin's host and not a login host already, but one named like a sign-in host,
   * or a host on another domain that a tab loaded a page from (the sign-in sent the user there). A page
   * on the site's own domain (`shop.<site>`) is just the site. Else undefined. On a skill with no sign-in (`signIn: false`) none is.
   */
  signInSuspect(url: string): string | undefined {
    if (!this.signIn) return undefined;
    const host = httpHost(url);
    if (!host || host === this.originHost || this.isLoginHost(host)) return undefined;
    if (isLoginHostName(host)) return host;
    return this.pageHosts.has(host) && !onSiteDomain(this.domain, host) ? host : undefined;
  }

  /** A sign-in step went to `host`: remember it unless it is the origin's own host, or the skill has no sign-in (`signIn: false`). */
  private noteSignInHost(host: string): void {
    if (this.signIn && host !== this.originHost) this.signInHosts.add(host);
  }

  /** The site origin's host, its parent domain and its subdomains, plus the login hosts. */
  inScope(url: string): boolean {
    const host = httpHost(url);
    if (!host) return false;
    return onSiteDomain(this.domain, host) || this.isLoginHost(host);
  }

  /** A trusted click, key press or form submit in the page of `tab` (capture.ts reports them). */
  noteGesture(tab: object): void {
    this.gestures.add(tab);
  }

  /** The page a request came from, redacted like a REST path: `/bills/:id`, or `host/path` off the origin's host. */
  private pageOf(page: string | undefined): string[] {
    if (!page || !this.inScope(page)) return [];
    const url = new URL(page);
    const path = redactPath(url.pathname);
    return [url.hostname === this.originHost ? path : `${url.hostname}${path}`];
  }

  /** A main-frame page load in `tab`: writes and frames its new page sends on its own come before any gesture in it again. */
  noteNavigation(tab: object): void {
    this.gestures.delete(tab);
  }

  /** Notes the values of headers headerShape() redacts (a cookie, a Set-Cookie, a token, an id), whole and in parts. */
  private rememberHeaders(headers: Record<string, string> | undefined): void {
    for (const [name, value] of Object.entries(headers ?? {})) {
      const n = name.toLowerCase();
      if (isClientHeader(n) || HEADER_VALUE_ALLOWLIST.has(n)) continue;
      for (const part of [value, ...value.split(/[\s;,=]+/)]) if (part.trim().length >= 3) this.headerValues.add(part.trim());
    }
  }

  private remember(text: string): void {
    const s = text.trim();
    if (s.length < 3 || s.length > 200) return;
    this.values.add(s);
    for (const w of s.split(/[\s,;|/()]+/)) if (w.length >= 3) this.valueWords.add(w);
  }

  /** Whether --allow-read names a request by a part of its `host/path`. */
  private matchesAllowRead(where: string[]): boolean {
    return this.allowRead.some((p) => where.some((w) => w.includes(p)));
  }

  /**
   * Whether `--allow-read <flag>` lets an Operation operations() returned through, as plan() matches it: a GraphQL one by
   * its operationName, a REST one by a part of `host/path` of the URL it was first sent to (sentUrl), whose path may hold
   * a value the Operation's path redacted (allowReadLost, #249).
   */
  allowReadMatches(op: OperationShape, flag: string): boolean {
    if (op.kind === "graphql") return op.operation === flag;
    const sent = this.sentUrl(op);
    return (sent ? whereOf(new URL(sent)) : [`${op.host}${op.path}`]).some((w) => w.includes(flag));
  }

  /** Splits a request into the Operations it carries, or null when it is out of scope. */
  plan(req: RequestInfo): Planned | null {
    if (!this.inScope(req.url) || blockedBy(req.url, this.block)) return null;
    const method = req.method.toUpperCase();
    if (!RECORDED_RESOURCE_TYPES.has(req.resourceType) && READ_METHODS.has(method)) return null;
    const asset = READ_METHODS.has(method) ? pathAsset(new URL(req.url).pathname) : undefined;
    if (asset) {
      this.assetsByPath[asset] = (this.assetsByPath[asset] ?? 0) + 1;
      return null;
    }
    const url = new URL(req.url);
    const host = url.hostname;
    const path = redactPath(url.pathname);
    const contentType = header(req.headers, "content-type");
    const headers = headerShape(req.headers, undefined, true);
    this.rememberHeaders(req.headers);
    const claims = bearerClaims(header(req.headers, "authorization"));
    for (const v of url.searchParams.values()) this.remember(v);

    // GraphQL only on a GraphQL path or with a GraphQL document (or persisted query): a REST
    // `?query=<word>` is an ordinary query field, recorded as a type like any other.
    const graphqlPath = isGraphqlPath(url.pathname);
    let gql: GraphqlCall[] | null = null;
    let parsed: ReturnType<typeof parseJson> | undefined;
    if (req.postData && req.postData.length > 0) {
      const text = req.postData.toString("utf8");
      parsed = parseJson(text);
      if (parsed.ok) {
        gql = graphqlFromBody(parsed.value, { graphqlPath });
        collectStrings(parsed.value, (s) => this.remember(s));
      } else if (mediaType(contentType) === "application/x-www-form-urlencoded") {
        for (const v of new URLSearchParams(text).values()) this.remember(v);
      }
    } else if (method === "GET") {
      gql = graphqlFromSearch(url.searchParams, { graphqlPath });
    }

    const pages = this.pageOf(req.page);
    const declaredLoginHost = this.isLoginHost(host);
    const sent: Sent = {
      method,
      url,
      host,
      path,
      where: whereOf(url),
      base: { resourceType: req.resourceType, host, method, path, ...(pages.length ? { pages } : {}) },
      request: (extra) => ({ headers, ...extra, ...(claims ? { bearerClaims: claims } : {}) }),
      declaredLoginHost,
      signInHost: declaredLoginHost || isLoginHostName(host),
    };
    return { ...(gql ? this.planGraphql(sent, gql) : this.planRest(sent, req, contentType, parsed)), tab: req.tab, loginHost: declaredLoginHost };
  }

  private planGraphql({ method, url, host, where, base, request, declaredLoginHost, signInHost }: Sent, gql: GraphqlCall[]): Omit<Planned, "loginHost"> {
    const calls = gql.map((call, index): PlannedCall => {
      const { variables, ...graphql } = call;
      const name = call.operationName ?? "anonymous";
      // A hash-only persisted query sent by POST may be a mutation: fail safe and treat it as a write.
      const unknown = call.persisted && !call.query && method !== "GET";
      return {
        key: `graphql ${host} ${name} ${call.operationName ? "" : (call.query ?? "")}`,
        responseIndex: gql.length > 1 ? index : undefined,
        shape: {
          operation: name,
          kind: "graphql",
          effect: call.operationType === "mutation" || unknown ? "write" : "read",
          ...(unknown ? { effectUnknown: true as const } : {}),
          ...base,
          graphql,
          request: request(variables ? { variables } : {}),
          ...noOutcome(),
        },
      };
    });
    const writes = calls.filter((c) => c.shape.effect === "write");
    const effect: Effect = writes.length > 0 ? "write" : "read";
    const allowedRead = writes.length > 0 && writes.every((c) => this.allowRead.includes(c.shape.operation));
    const loginFlow =
      !allowedRead &&
      writes.length > 0 &&
      writes.every((c) =>
        declaredLoginHost ? !namesChange(c.shape.operation) : c.shape.operation !== "anonymous" && isSignInStep(method, c.shape.operation),
      );
    if (loginFlow) for (const c of writes) c.shape.loginFlow = true;
    if (loginFlow && signInHost) this.noteSignInHost(host);
    if (allowedRead)
      for (const c of writes) {
        c.shape.allowedRead = true;
        if (method === "POST" && c.shape.graphql?.operationType !== "mutation") c.shape.effect = "read";
      }
    return { seq: this.seq++, calls, effect, loginFlow, allowedRead, url: url.href, where };
  }

  private planRest(
    { method, url, host, path, where, base, request, declaredLoginHost, signInHost }: Sent,
    { headers, postData, resourceType }: RequestInfo,
    contentType: string | undefined,
    parsed: ReturnType<typeof parseJson> | undefined,
  ): Omit<Planned, "loginHost"> {
    const effect: Effect = READ_METHODS.has(method) ? "read" : "write";
    const version = /^\/([1-9])\/[^/]/.exec(url.pathname)?.[1] ?? null;
    this.versions.set(host, !this.versions.has(host) || this.versions.get(host) === version ? version : null);
    // Next.js: a server action POSTs to the page itself with a `next-action` header; nothing shows
    // whether it writes. An RSC stream is the page's render, not data.
    const serverAction = effect === "write" && header(headers, "next-action") !== undefined;
    const rsc = url.searchParams.has("_rsc") || header(headers, "rsc") === "1";
    const query = queryShape(url.searchParams);
    const body = postData && postData.length > 0 ? bodyShape(postData, contentType, parsed) : undefined;
    const allowedRead = effect === "write" && this.matchesAllowRead(where);
    const loginFlow =
      !allowedRead &&
      (declaredLoginHost
        ? isSignInForm(method, path)
        : effect === "write" && isSignInRequest({ method, host, path, resourceType, postData, contentType }));
    const navigation = resourceType === "document" && effect === "read";
    // A sign-in page or form on another host: a token request on the site's own API host is not one.
    if ((loginFlow && (signInHost || resourceType === "document")) || (navigation && signInHost)) this.noteSignInHost(host);
    const shape: OperationShape = {
      operation: `${method} ${path}`,
      kind: "rest",
      effect: allowedRead && method === "POST" ? "read" : effect,
      ...(loginFlow ? { loginFlow: true as const } : {}),
      ...(navigation ? { navigation: true as const } : {}),
      ...(allowedRead ? { allowedRead: true as const } : {}),
      ...(serverAction ? { effectUnknown: true as const, serverAction: true as const } : {}),
      ...(rsc ? { rsc: true as const } : {}),
      ...base,
      request: request({ ...(query ? { query } : {}), ...(body ? { body } : {}) }),
      ...noOutcome(),
    };
    return { seq: this.seq++, calls: [{ key: `rest ${host} ${method} ${path} ${pageLoad(base) ? "page" : "call"}`, shape }], effect, loginFlow, allowedRead, serverAction, url: url.href, where };
  }

  /**
   * For a request plan() leaves out (another host, or a static asset): whether it may go
   * through. Reads always may. A write passes only when it is a sign-in step (a token request,
   * a sign-in form on a login host) or --allow-read names it; every other write is aborted, so a
   * Capture writes nowhere it does not record.
   */
  allowElsewhere(req: Pick<RequestInfo, "method" | "url" | "resourceType"> & Partial<Pick<RequestInfo, "headers" | "postData">>): boolean {
    const method = req.method.toUpperCase();
    const host = httpHost(req.url);
    if (!host) return true;
    if (READ_METHODS.has(method)) {
      if (req.resourceType === "document" && isLoginHostName(host)) this.noteSignInHost(host);
      return true;
    }
    const url = new URL(req.url);
    const path = redactPath(url.pathname);
    if (this.matchesAllowRead(whereOf(url))) return true;
    const contentType = header(req.headers ?? {}, "content-type");
    if (isSignInRequest({ method, host, path, resourceType: req.resourceType, postData: req.postData, contentType })) {
      this.noteSignInHost(host);
      return true;
    }
    this.blocked.push([method, host, path]);
    return false;
  }

  /**
   * When --block names the request, its label as blockedRequests lists it (`METHOD host/path`, path redacted); capture.ts
   * aborts it before any other rule. Else undefined.
   */
  blocks(req: Pick<RequestInfo, "method" | "url">): string | undefined {
    return this.noteBlock(this.blockHits, req);
  }

  /** Whether a redirect hop, which Chrome follows before any route sees it, reached a --block URL. Listed in blockedRedirects. */
  blockedRedirect(req: Pick<RequestInfo, "method" | "url">): boolean {
    return this.noteBlock(this.redirectHits, req) !== undefined;
  }

  private noteBlock(hits: [string, string, string][], req: Pick<RequestInfo, "method" | "url">): string | undefined {
    if (!blockedBy(req.url, this.block)) return undefined;
    const u = new URL(req.url);
    const hit: [string, string, string] = [req.method.toUpperCase(), u.hostname, redactPath(u.pathname)];
    hits.push(hit);
    return this.label(hit);
  }

  /**
   * A page opened a WebSocket, on any host (a read Capture's rule covers every host). Kept as its host and
   * redacted path (the query, which often carries a token, is dropped) and the page it came from, for
   * `sockets`. Returns the key noteFrame takes.
   */
  noteSocket(url: string, page?: string): string {
    const u = new URL(url);
    const path = redactPath(u.pathname);
    const key = `${u.hostname} ${path}`;
    const s = this.socketsSeen.get(key) ?? this.socketsSeen.set(key, { host: u.hostname, path, pages: [], sent: 0, received: 0, dropped: 0 }).get(key)!;
    for (const p of this.pageOf(page)) if (!s.pages.includes(p)) s.pages.push(p);
    return key;
  }

  /** One frame over the socket noteSocket returned `key` for: sent to the site, received from it, or dropped. */
  noteFrame(key: string, way: "sent" | "received" | "dropped"): void {
    const s = this.socketsSeen.get(key);
    if (s) s[way]++;
  }

  /**
   * The socket was opened outside the page's own scripts (a Web Worker), where dropsFrame cannot act. In a
   * read Capture it is `unstopped`, and the result is true; with --write nothing is dropped anyway.
   */
  noteUnrouted(key: string): boolean {
    const s = this.socketsSeen.get(key);
    if (!s || this.allowWrite) return false;
    s.unstopped = true;
    return true;
  }

  /**
   * Whether a frame the page in `tab` sends over the WebSocket at `url` is dropped: a read Capture drops every
   * frame sent after the user's click, key press or submit in that page, on any host but a login host, until
   * its next page load, as a read Task's write would be aborted. Frames a page sends on its own while loading
   * pass (they subscribe to its data). A socket whose tab is unknown (undefined) counts every page's clicks.
   * With --write every frame passes.
   */
  dropsFrame(url: string, tab: object | undefined): boolean {
    if (this.allowWrite || !(tab ? this.gestures.has(tab) : this.gestures.size > 0)) return false;
    return !this.isLoginHost(new URL(url).hostname);
  }

  /**
   * Read Tasks abort every write that is not a sign-in step or named by --allow-read. With
   * --write, one write goes through for real: the one --write-op names, or else the first that
   * comes after the user clicked, typed or submitted in the page that sends it, so writes a page
   * fires on its own while loading (YouSee's createQuote), in that tab or another, are aborted.
   * Every later write is aborted.
   */
  shouldAbort(planned: Planned): boolean {
    if (planned.effect !== "write" || planned.loginFlow || planned.allowedRead) return false;
    const gesture = planned.tab !== undefined && this.gestures.has(planned.tab);
    if (this.allowWrite && !this.writeUsed && (this.writeOp ? this.matchesWriteOp(planned) : gesture)) {
      this.writeUsed = true;
      this.written = planned.calls.map((c) => c.shape).filter((s) => s.effect === "write");
      return false;
    }
    return true;
  }

  private matchesWriteOp(planned: Planned): boolean {
    const op = this.writeOp!;
    // Also by the name the Capture writes for it (restPath: its host's API version kept, which the plan still names `:id`).
    return planned.calls.some((c) => c.shape.effect === "write" && (c.shape.operation === op || this.nameOf(c.shape) === op)) || planned.where.some((w) => w.includes(op));
  }

  record(planned: Planned, outcome: { response?: ResponseInfo; aborted?: boolean; headers?: Record<string, string>; noAnswer?: "cancelled" | "stream" | "longPoll" }) {
    const { response, aborted = false, noAnswer } = outcome;
    const contentType = response ? mediaType(header(response.headers, "content-type")) : undefined;
    let splitBodies: unknown[] | null = null;
    let parsed: ReturnType<typeof parseJson> | undefined;
    if (response?.body && response.body.length > 0) {
      parsed = parseJson(response.body.toString("utf8"));
      if (parsed.ok) {
        collectStrings(parsed.value, (s) => {
          this.remember(s);
          this.receivedValues.add(s.trim());
          if (looksLikeHtml(s)) this.addLinks(s, planned.url);
        });
        if (Array.isArray(parsed.value) && planned.calls.some((c) => c.responseIndex !== undefined)) splitBodies = parsed.value;
      }
    }
    const claims = outcome.headers ? bearerClaims(header(outcome.headers, "authorization")) : undefined;
    this.rememberHeaders(outcome.headers);
    this.rememberHeaders(response?.headers);
    // Computed once for a body every call shares (a split batch has a value per call): outlining HTML in JSON is not cheap.
    const ok = response !== undefined && response.status >= 200 && response.status < 300;
    const shared = response && !splitBodies ? embeddedHtml(parsed?.ok ? parsed.value : undefined) : undefined;
    // Shapes are never changed once built, so every call of the request shares this one. A page's texts are never
    // values to redact paths by: a link's label is often a route's name ("Mine regninger" for /mine-regninger).
    const whole = response ? bodyShape(response.body, contentType, parsed) : undefined;
    if (ok && whole?.kind === "html") {
      const html = response!.body!.toString("utf8");
      this.addLinks(html, planned.url);
      this.pageData.addPage(html, planned.url);
    }
    for (const call of planned.calls) {
      const shape: OperationShape = structuredClone(call.shape);
      if (outcome.headers) {
        shape.request.headers = headerShape(outcome.headers, undefined, true);
        if (claims) shape.request.bearerClaims = claims;
      }
      shape.seen = 1;
      shape.aborted = aborted ? 1 : 0;
      if (noAnswer === "cancelled") shape.cancelled = 1;
      else if (noAnswer === "stream") shape.streams = 1;
      else if (noAnswer === "longPoll") shape.longPolls = 1;
      if (contentType === "text/x-component") shape.rsc = true;
      if (response) {
        const body: BodyShape =
          splitBodies && call.responseIndex !== undefined
            ? { kind: "json", shape: shapeOf(splitBodies[call.responseIndex]) }
            : whole!;
        const cookies = setCookieNames(header(response.headers, "set-cookie"));
        const headers = headerShape(response.headers, (n) => n === "set-cookie");
        const { embedded, isData } =
          shared ?? embeddedHtml(splitBodies && call.responseIndex !== undefined ? splitBodies[call.responseIndex] : parsed?.ok ? parsed.value : undefined);
        // Marked only when a 2xx answer's HTML is the data: not an error or bot-wall page, not a SPA's empty
        // shell, not one rich-text field of a JSON API.
        const pageData = body.kind === "html" && outlineHasData(body.outline);
        if (ok && (pageData || isData)) shape.html = true;
        shape.responses = [
          {
            status: response.status,
            ...(contentType ? { contentType } : {}),
            ...(Object.keys(headers).length ? { headers } : {}),
            ...(cookies.length ? { setCookies: cookies } : {}),
            body,
            ...(embedded.length ? { htmlInJson: embedded } : {}),
          },
        ];
      }
      this.add(call.key, planned.seq, shape, planned.url);
    }
  }

  private addLinks(html: string, url: string): void {
    this.linked.addPage(html, url, (to) => this.inScope(to));
  }

  private add(key: string, seq: number, shape: OperationShape, url: string) {
    const existing = this.ops.get(key);
    if (!existing) {
      this.ops.set(key, { first: seq, shape, url });
      return;
    }
    if (seq < existing.first) Object.assign(existing, { first: seq, url });
    existing.shape = mergeOperation(existing.shape, shape);
  }

  /** The URL an Operation operations() returned was first sent to, as sent (port, query, ids). For comparing only: never write it. */
  sentUrl(op: OperationShape): string | undefined {
    return this.sentUrls.get(op);
  }

  /**
   * A redacted path with every segment that matches a value seen in this Capture replaced by
   * `:id`: a username or a search term the page also sent or received (`/users/jens.hansen`), a
   * Next.js route's value (PageData). In a page's path, a Next.js data path's included, also a segment of the start
   * URL that the site's data names (PageData) and the slug of a page in a list the Capture saw (linked-slugs.ts).
   */
  redactValues(path: string, page = false): string {
    const asPage = page || isNextData(path);
    return mapSegments(path, (seg) => {
      if (!seg || seg.startsWith(":")) return seg;
      const decoded = safeDecode(seg);
      if (decoded.length < 3) return seg;
      if (asPage && this.linked.has(decoded)) return ":id";
      if (this.pageData.has(decoded, asPage)) return ":id";
      // A whole value (`jens.hansen`), or a capitalised word inside one (`Vesterbrogade` from "Vesterbrogade 1").
      if (this.values.has(decoded)) return ":id";
      if (/[A-Z]/.test(decoded) && this.valueWords.has(decoded)) return ":id";
      return seg;
    });
  }

  /**
   * Whether a client-identification header's value is a value rather than the app's name or build: one the site answered
   * with, or another header or a cookie carried, or one that looks like an id (a per-device or install id sent nowhere
   * else), unless it is a version string (`2026.12.4`, `v1.2.3-beta`). An app name a request also sent (an OAuth
   * client_id) stays (#250).
   */
  private isClientValue(text: string): boolean {
    const v = text.trim();
    return this.receivedValues.has(v) || this.headerValues.has(v) || (isIdLike(v) && !VERSION.test(v));
  }

  /**
   * Text a page wrote (a WebMCP tool's description, title or pattern, #247) with every value seen in this Capture in it
   * replaced by `:value`, as redactValues finds one in a path: a whole value (`jens.hansen@example.dk`, `Vestergade 12`),
   * or a capitalised word inside one (`Vestergade`).
   */
  redactText(text: string): string {
    const mark = "\u0001"; // stands for `:value` until the end, so no shorter value matches inside it
    let out = text;
    for (const v of [...this.values].sort((a, b) => b.length - a.length)) {
      if (!out.includes(v)) continue;
      const escaped = v.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
      out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "gu"), mark);
    }
    out = out.replace(/[^\s,;|/()]+/g, (word) => {
      const bare = word.replace(/^["'«“]+/, "").replace(/[.:!?"'»”]+$/, "");
      return /[A-Z]/.test(bare) && this.valueWords.has(bare) ? word.replace(bare, mark) : word;
    });
    return out.replaceAll(mark, ":value");
  }

  /**
   * A WebMCP tool's inputSchema or outputSchema (#247) as the Capture lists it, since a page often registers its tools
   * signed in and may fill them from the user: through publishedSchema (only structural keywords and prose, no defaults
   * or examples, enum and const as a count), every text of it (PROSE_KEYS) through redactText, and names that are data
   * (a value seen in this Capture, or value-like as a key that makes a record) not recorded: the `properties`, `$defs` or
   * `definitions` keyed by one, a `required` list holding one, or a `$ref` naming one, as LISTED.names.
   */
  toolSchema(schema: unknown): unknown {
    const isData = (name: string) => isValueLikeKey(name) || this.redactText(name) !== name;
    const walk = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(walk);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => {
          if (typeof v === "string" && PROSE_KEYS.has(k)) return [k, this.redactText(v)];
          if (k === "$ref" && typeof v === "string") return [k, v.split("/").some((n) => n && n !== "#" && isData(n)) ? LISTED.names(1) : v];
          if (k === "required" && Array.isArray(v)) return [k, v.some((n) => typeof n === "string" && isData(n)) ? LISTED.names(v.length) : v];
          if (NAMED.has(k) && v && typeof v === "object" && !Array.isArray(v)) {
            const names = Object.keys(v);
            return [k, names.some(isData) ? LISTED.names(names.length) : Object.fromEntries(Object.entries(v).map(([n, s]) => [n, walk(s)]))];
          }
          return [k, walk(v)];
        }),
      );
    };
    return walk(publishedSchema(schema, true));
  }

  /** Whether a path segment (decoded) is the slug of a page in a list the Capture saw. */
  isListedSlug(segment: string): boolean {
    return this.linked.has(segment);
  }

  /** A REST Operation's path as written: its host's API version kept (`versions`), value-like segments redacted. */
  private restPath(shape: { host: string; path: string; navigation?: true }): string {
    const version = this.versions.get(shape.host);
    const path = version && shape.path.startsWith("/:id/") ? `/${version}${shape.path.slice(4)}` : shape.path;
    return this.redactValues(path, shape.navigation);
  }

  /** An Operation's name as operations() writes it: a REST one's path as restPath gives it. */
  private nameOf(s: OperationShape): string {
    return s.kind === "rest" ? `${s.method} ${this.restPath(s)}` : s.operation;
  }

  /** The name operations() gives the Operation a planned call (`key`) was recorded as; undefined when none was. */
  writtenName(key: string): string | undefined {
    const shape = this.ops.get(key)?.shape;
    return shape && this.nameOf(shape);
  }

  /** The write that went through with --write, named as its Operation is. */
  get wrote(): string | undefined {
    return this.written.map((s) => this.nameOf(s)).join(", ") || undefined;
  }

  /** Writes aborted on hosts outside the recorded scope (`METHOD host/path`, path redacted), sorted. */
  get blockedElsewhere(): string[] {
    return this.listed(this.blocked);
  }

  /** Requests --block aborted (`METHOD host/path`, path redacted), sorted. */
  get blockedRequests(): string[] {
    return this.listed(this.blockHits);
  }

  /** Redirect hops that reached a --block URL (`METHOD host/path`, path redacted), sorted. */
  get blockedRedirects(): string[] {
    return this.listed(this.redirectHits);
  }

  private listed(hits: [string, string, string][]): string[] {
    return [...new Set(hits.map((hit) => this.label(hit)))].sort();
  }

  /** `METHOD host/path`, the path redacted with the values seen so far. */
  private label([method, host, path]: [string, string, string]): string {
    return `${method} ${host}${this.redactValues(path)}`;
  }

  /** The WebSockets the pages opened, in the order first opened, paths and pages redacted like operations(); merged when they then match. */
  sockets(): SocketEntry[] {
    const merged = new Map<string, SocketEntry>();
    for (const s of this.socketsSeen.values()) {
      const path = this.redactValues(s.path);
      const pages = s.pages.map((p) => this.redactValues(p, true));
      const key = `${s.host} ${path}`;
      const m = merged.get(key);
      if (!m) {
        merged.set(key, { ...s, path, pages: [...new Set(pages)] });
        continue;
      }
      for (const p of pages) if (!m.pages.includes(p)) m.pages.push(p);
      m.sent += s.sent;
      m.received += s.received;
      m.dropped += s.dropped;
      if (s.unstopped) m.unstopped = true;
    }
    return [...merged.values()];
  }

  /** The asset family of an Operation left out by its content types: a read whose every answer is of that one family. */
  private typeAssetOf(shape: OperationShape, url: string): AssetFamily | undefined {
    if (shape.effect !== "read" || shape.responses.length === 0) return undefined;
    const { pathname } = new URL(url);
    const families = new Set(shape.responses.map((r) => typeAsset(pathname, r.contentType)));
    return families.size === 1 ? [...families][0] : undefined;
  }

  /** The calls left out of operations() as assets, counted by family (#307), so nothing vanishes silently. */
  assets(): Partial<Record<AssetFamily, number>> {
    const counts = { ...this.assetsByPath };
    for (const { shape, url } of this.ops.values()) {
      const family = this.typeAssetOf(shape, url);
      if (family) counts[family] = (counts[family] ?? 0) + shape.seen;
    }
    return counts;
  }

  /** Operations in the order the frontend first called them, with value-like path segments redacted. */
  operations(): OperationShape[] {
    const merged = new Map<string, { first: number; shape: OperationShape; url: string }>();
    for (const [key, { first, shape, url }] of this.ops) {
      if (this.typeAssetOf(shape, url)) continue;
      let k = key;
      let s = shape;
      if (shape.pages) s = { ...s, pages: [...new Set(shape.pages.map((p) => this.redactValues(p, true)))] };
      // A client-identification header whose value is a value, not the app's name (isClientValue), is redacted.
      const seen = Object.entries(s.request.headers).filter(([name, value]) => value !== null && isClientHeader(name) && this.isClientValue(value));
      if (seen.length) s = { ...s, request: { ...s.request, headers: { ...s.request.headers, ...Object.fromEntries(seen.map(([name]) => [name, null])) } } };
      if (shape.kind === "rest") {
        const path = this.restPath(shape);
        if (path !== shape.path) {
          s = { ...s, path, operation: `${shape.method} ${path}` };
          k = `rest ${shape.host} ${shape.method} ${path} ${pageLoad(shape) ? "page" : "call"}`;
        }
      }
      const existing = merged.get(k);
      if (!existing) merged.set(k, { first, shape: s, url });
      else merged.set(k, { ...(first < existing.first ? { first, url } : existing), shape: mergeOperation(existing.shape, s) });
    }
    const sorted = [...merged.values()].sort((a, b) => a.first - b.first);
    for (const o of sorted) this.sentUrls.set(o.shape, o.url);
    return sorted.map((o) => o.shape);
  }
}
