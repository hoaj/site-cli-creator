// The local fixture website used by the end-to-end tests: a small "shop
// account" with a GraphQL endpoint, REST invoices, an HTML frontend, a login
// mode (session cookie + bearer, both required, sign-in on a separate login
// host) and a public mode (CSRF cookie mirrored in a header), plus switches
// that simulate Drift and outages. In public mode, /events asks a hosted search
// API on the second host name with a key its script builds (#103).
//
//   bun fixtures/site/server.ts --auth login|none [--port N] [--drift <name>] [--anonymous]
//                               [--persisted apq|safelist] [--client-header] [--next] [--webmcp]
//
// --anonymous (auth login): like Jira Cloud, a signed-out request is served as an anonymous user
// instead of refused (the invoice list 200 with none, one invoice 404, GraphQL 200 with data null
// and a NOT_FOUND error); GET /api/me still answers 401 without a session.
//
// GET /notices/<id>: one notice's page; an id that names no notice is redirected (302) to /notices, as a listing
// site does (#273).
//
// Opt-in patterns of real sites, off by default (#249, #250, #251, #247):
// --persisted apq|safelist: the account page's frontend sends every GraphQL operation (its queries and addNote) with
//   no query text: operationName, variables and extensions.persistedQuery { version: 1, sha256Hash } (the SHA-256 of
//   its query text). The server runs the hashes it knows (the frontend's queries); an unknown one answers 200
//   { errors: [{ message: "PersistedQueryNotFound", extensions: { code: "PERSISTED_QUERY_NOT_FOUND" } }] }. `apq`
//   (Apollo's automatic persisted queries) also runs query text, and its frontend ships the text and hashes it in the
//   browser; `safelist` refuses any request that carries query text (400, code PERSISTED_QUERY_ID_REQUIRED, a message
//   naming the safelist), and its frontend ships only the hashes. The persisted-hash drift changes every hash.
// --client-header: POST /graphql answers 403 with an empty body unless the request carries the
//   apollographql-client-name header the frontend sends (GRAPHQL_CLIENT in pages.ts); REST is untouched.
// --next: a public Next.js-style area: /find/<country>--<city> (events near a place, each linking its group) and
//   /<group urlname>/events (a group's events), each with an inline __NEXT_DATA__ (page /find/[location] or
//   /[urlname]/events, its query, buildId, locale en-US) and a script that fetches the page's data route,
//   GET /_next/data/<buildId>/en-US/<path>.json → { pageProps, __N_SSP: true }; another build id answers 404.
// --webmcp (#247): once the account page (GET /) has loaded, it registers two WebMCP tools for agents with
//   document.modelContext.registerTool, which call the same API as the page with its own session (auth login: the
//   session cookie, from which the page gets its bearer; auth none: the CSRF cookie). list_invoices, a read
//   (annotations readOnlyHint), takes { limit? } (an integer of at least 1) and returns GET /api/invoices's
//   { invoices: [...], total }, the list cut to limit; add_note, a write (annotations consequentialHint), takes { text }
//   and returns { id, text, createdAt }. A Chrome lists and calls them only with WebMCP on (the starter's WEBMCP_FLAG).
//   The webmcp-schema drift renames add_note's input to { note }.
//
// Run this way, the site also takes `POST /__drift?name=<drift|none>` on its own origin, so a
// Drift can be switched on and off while every session stays signed in (as a real site's
// change keeps its users' sessions): curl -X POST "http://127.0.0.1:<port>/__drift?name=type-change"

import { checkVariables, execute, GraphQLFailure, parse, validate, type GraphQLError } from "./graphql";
import { ACCOUNT, buildSchema, CALENDAR_EVENTS, EVENTS, GROUP_EVENTS, GROUPS, INVOICES, newStore, NEXT_BUILD_ID, NOTICES, PLACES, SEARCH_KEY, SUBSCRIPTIONS, USER, type Note } from "./data";
import { loginOriginFor } from "./hosts";
import {
  accountPage,
  calendarPage,
  eventsPage,
  GRAPHQL_CLIENT,
  loginPage,
  nextGroupPage,
  nextPlacePage,
  NOTE_FORM,
  noticePage,
  noticesPage,
  OAUTH_CLIENT_ID,
  persistedQueries,
  type Auth,
  type NoteForm,
} from "./pages";

export const DRIFTS = [
  "rename-field", // listSubscriptions[].status is returned as `state`
  "type-change", // listSubscriptions[].price is returned as a string
  "remove-rest", // GET /api/invoices/:id answers 404
  "graphql-validation", // Subscription.price no longer exists in the schema
  "write-shape", // addNote takes the note as `body` instead of `text`; the frontend sends `body`
  "ui-change", // the note form's label and button are renamed, so the old trigger finds nothing
  "auth", // data APIs always answer 401
  "server-error", // data APIs answer 500
  "rate-limit", // data APIs answer 429
  "input-rejected", // calls with variables are rejected with 400 BAD_USER_INPUT
  "input-rejected-fields", // REST calls with a variable (GET /api/invoices, GET /api/invoices/:id) answer 400 { errorMessages: [], errors: { <variable>: <message> } }, as Jira does
  "bot-wall", // data APIs answer 403 with an HTML challenge page unless the request comes from a browser (Sec-Fetch-Mode) and carries the cookie the front page sets in JavaScript
  "ua-wall", // data APIs answer 403 with an HTML challenge page to a request whose user-agent is not a Chrome one (`Mozilla/5.0 … Chrome/<version>`): Bun/…, missing, or any other; #111
  "html-layout", // GET /notices renders the same notices in a new layout, with no ul.notices (#102)
  "sign-in-wall", // auth none: every second REST read (GET /api/invoices*) is redirected (302) to /login?next=<path>, a sign-in page on the site's own origin, as a public site does to a signed-out address that has asked much lately (Facebook)
  "page-wall", // the site's pages (GET /, GET /notices) answer 403 with the HTML challenge page to headless Chrome (a `HeadlessChrome` user-agent); data APIs are untouched (#119)
  "js-var-renamed", // GET /calendar assigns its events to another variable (events), so a jsVar field reads null (#112)
  "persisted-hash", // the frontend's queries no longer ask for __typename, so (with --persisted) it sends new hashes and the server forgets the old ones
  "webmcp-schema", // (with --webmcp) the add_note tool's inputSchema names its input `note` instead of `text`, and the tool reads only `note`
] as const;

export type Drift = (typeof DRIFTS)[number];

export type RequestLogEntry = { method: string; host: string; path: string; operationName?: string };

/** How the server takes persisted GraphQL queries (--persisted): see the header comment. */
export type Persisted = "apq" | "safelist";

export const PERSISTED: readonly Persisted[] = ["apq", "safelist"];

export type FixtureSite = {
  /** The site origin, http://127.0.0.1:<port>. */
  url: string;
  /** The origin of the sign-in pages (auth "login") or of the events page's search API (auth "none"), http://localhost:<port>. */
  loginUrl: string;
  auth: Auth;
  /** Switches the site's behaviour; null restores normal behaviour. */
  setDrift(name: Drift | null): void;
  /** Invalidates every issued bearer and refresh token while keeping login sessions: data APIs answer 401. */
  revokeTokens(): void;
  /** Invalidates every issued bearer but keeps refresh tokens, as when access tokens time out: data APIs answer 401 until one is renewed. */
  expireAccessTokens(): void;
  /** Ends every login session, bearer and remembered login-host sign-in: REST reads redirect to the login host, GraphQL answers 401. */
  revokeSessions(): void;
  /** While true, the login host refuses every new sign-in (autologin included), so a login never completes; a browser it remembers (idp_sid cookie) still passes. */
  blockSignIn(blocked: boolean): void;
  /**
   * While true (auth login), a signed-out request is served as an anonymous user, as Jira Cloud
   * does, never refused with 401 or a redirect to sign-in: the invoice list answers 200 with no
   * invoices, one invoice 404, and GraphQL 200 with data null and a NOT_FOUND error. GET /api/me
   * still answers 401 without a session.
   */
  serveAnonymous(on: boolean): void;
  /** Notes stored on the account, including ones added through addNote. */
  notes(): Note[];
  /** Every request the site received, in order (method, host, path, GraphQL operationName). */
  requests(): RequestLogEntry[];
  stop(): void;
};

/** Runs `body` with a drift switched on; normal behaviour is back afterwards, whatever it did. */
export async function whileDrifted<T>(site: FixtureSite, drift: Drift, body: () => Promise<T>): Promise<T> {
  site.setDrift(drift);
  try {
    return await body();
  } finally {
    site.setDrift(null);
  }
}

const SESSION_COOKIE = "shop_sid";
const HINT_COOKIE = "shop_hint";
const CSRF_COOKIE = "csrf_token";
/** The login host's own sign-in, as an SSO host keeps one: a later visit signs in at once. */
const IDP_COOKIE = "idp_sid";
/** The bot-wall drift: a cookie only the front page's script sets, as an anti-bot script does. */
const BOT_COOKIE = "shop_bw";
const BOT_SCRIPT = `<script>document.cookie = "${BOT_COOKIE}=1; Path=/; SameSite=Lax";</script>`;
const CHALLENGE_PAGE = "<!doctype html><html><head><title>Just a moment...</title></head><body>Checking your browser.</body></html>";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const html = (status: number, body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...headers } });

const redirect = (status: 302 | 303, location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers: { location, ...headers } });

const gqlError = (message: string, code: string): GraphQLError => ({ message, extensions: { code } });

const failure = (status: number, code: string, message: string) => json(status, { error: { code, message } });

function readCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

const b64url = (value: string) => Buffer.from(value).toString("base64url");
const randomId = () => crypto.randomUUID().replaceAll("-", "");

/** A JWT-shaped access token. The signature is fake; the fixture only checks that it issued the token. */
function makeToken(): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = { jti: randomId(), sub: USER.personRef, account_ref: USER.accountRef, person_ref: USER.personRef, iat: now, exp: now + 3600 };
  return [b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })), b64url(JSON.stringify(claims)), b64url("fixture-signature")].join(".");
}

function noteForm(drift: Drift | null): NoteForm {
  if (drift === "write-shape") return { ...NOTE_FORM, arg: "body" };
  if (drift === "ui-change") return { ...NOTE_FORM, label: "Skriv en besked", button: "Gem" };
  return NOTE_FORM;
}

/** `control`: serve POST /__drift?name=<drift|none> (the command-line server turns it on). `persisted`, `clientHeader`, `next`, `webmcp`: the opt-in patterns in the header comment. */
export function startFixtureSite(opts: {
  port?: number;
  auth: Auth;
  control?: boolean;
  anonymous?: boolean;
  persisted?: Persisted;
  clientHeader?: boolean;
  next?: boolean;
  webmcp?: boolean;
}): FixtureSite {
  const { auth } = opts;
  let drift: Drift | null = null;
  /** sign-in-wall: REST reads so far, so every second one is walled. */
  let wallCount = 0;
  let anonymous = opts.anonymous ?? false;
  const store = newStore();
  const log: RequestLogEntry[] = [];
  const sessions = new Set<string>(); // login: session ids behind the session cookie
  const tokens = new Map<string, string>(); // login: bearer → session id
  const refreshTokens = new Map<string, string>(); // login: refresh token → session id; each is used once
  const codes = new Map<string, string>(); // login: one-time sign-in code → session id
  const csrfTokens = new Set<string>(); // none: issued CSRF tokens
  const idpSessions = new Set<string>(); // login: sign-ins the login host remembers (IDP_COOKIE)
  let signInBlocked = false;
  let siteUrl = "";
  let loginUrl = "";

  const sessionOf = (req: Request): string | undefined => {
    const sid = readCookies(req)[SESSION_COOKIE];
    return sid && sessions.has(sid) ? sid : undefined;
  };

  /** Login mode: the request must carry a known session cookie AND a bearer issued for that session. */
  const loggedIn = (req: Request) => {
    const sid = sessionOf(req);
    const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    return !!sid && !!bearer && tokens.get(bearer) === sid;
  };

  /** Public mode: the x-csrf-token header must equal the csrf cookie the front page issued. */
  const csrfOk = (req: Request) => {
    const cookie = readCookies(req)[CSRF_COOKIE];
    return !!cookie && csrfTokens.has(cookie) && req.headers.get("x-csrf-token") === cookie;
  };

  /**
   * Gate shared by every data API (/graphql, /api/invoices*): outage switches first, then auth.
   * Like many real sites, a signed-out REST read is redirected to sign-in, while GraphQL answers 401.
   * `asAnonymous`: the caller serves a signed-out request as an anonymous user instead (serveAnonymous).
   */
  const gate = (req: Request, rest: boolean, asAnonymous = false): Response | null => {
    if (drift === "auth") return failure(401, "UNAUTHENTICATED", "Authentication required.");
    // Like a real wall, the cookie alone is not enough (copied into a plain request it would be): the
    // request must also come from a browser, which sends Sec-Fetch-* headers a page cannot set.
    if (drift === "bot-wall" && (readCookies(req)[BOT_COOKIE] !== "1" || !req.headers.get("sec-fetch-mode"))) return html(403, CHALLENGE_PAGE);
    if (drift === "ua-wall" && !/^Mozilla\/5\.0 .*Chrome\/\d+/.test(req.headers.get("user-agent") ?? "")) return html(403, CHALLENGE_PAGE);
    if (drift === "server-error") return failure(500, "INTERNAL_SERVER_ERROR", "Something went wrong.");
    if (drift === "rate-limit") return failure(429, "RATE_LIMITED", "Too many requests.");
    if (asAnonymous) return null;
    if (auth === "login" && rest && !sessionOf(req)) return redirect(302, `${loginUrl}/login`);
    if (auth === "login" && !loggedIn(req)) return failure(401, "UNAUTHENTICATED", "Authentication required.");
    if (auth === "none" && !csrfOk(req)) return failure(403, "CSRF", "Missing or invalid CSRF token.");
    return null;
  };

  const graphql = async (req: Request, entry: RequestLogEntry): Promise<Response> => {
    let body: { operationName?: unknown; query?: unknown; variables?: unknown; extensions?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json(400, { errors: [gqlError("Body must be JSON.", "BAD_REQUEST")] });
    }
    const operationName = typeof body.operationName === "string" ? body.operationName : undefined;
    entry.operationName = operationName;
    // --client-header: a gateway that knows its clients refuses an unnamed one with nothing to read.
    if (opts.clientHeader && req.headers.get("apollographql-client-name") !== GRAPHQL_CLIENT["apollographql-client-name"]) return new Response(null, { status: 403 });
    // serveAnonymous: an anonymous user sees no account.
    const anon = auth === "login" && anonymous && !loggedIn(req);
    const blocked = gate(req, false, anon);
    if (blocked) return blocked;
    if (anon) return json(200, { data: null, errors: [gqlError("Not found.", "NOT_FOUND")] });

    const errors = (status: number, list: GraphQLError[]) => json(status, { errors: list });
    let query = body.query;
    if (opts.persisted) {
      if (typeof query === "string" && opts.persisted === "safelist")
        return errors(400, [gqlError("This server runs only the operations on its safelist: send one by its hash in extensions.persistedQuery, with no query text.", "PERSISTED_QUERY_ID_REQUIRED")]);
      const hash = (body.extensions as { persistedQuery?: { sha256Hash?: unknown } } | undefined)?.persistedQuery?.sha256Hash;
      if (typeof query !== "string" && typeof hash === "string") {
        query = persistedQueries(noteForm(drift), drift === "persisted-hash").get(hash);
        if (query === undefined) return json(200, { errors: [gqlError("PersistedQueryNotFound", "PERSISTED_QUERY_NOT_FOUND")] });
      }
    }
    if (typeof query !== "string") return errors(400, [gqlError("Missing query.", "BAD_REQUEST")]);
    let ops;
    try {
      ops = parse(query);
    } catch (e) {
      if (e instanceof GraphQLFailure) return errors(400, [gqlError(e.message, e.code)]);
      throw e;
    }
    const op = operationName ? ops.find((o) => o.name === operationName) : ops.length === 1 ? ops[0] : undefined;
    if (!op) return errors(400, [gqlError("Unknown operation.", "GRAPHQL_VALIDATION_FAILED")]);

    const schema = buildSchema({ withoutPrice: drift === "graphql-validation", noteArg: noteForm(drift).arg });
    const invalid = validate(schema, op);
    if (invalid.length) return errors(400, invalid);

    const variables = (body.variables && typeof body.variables === "object" ? body.variables : {}) as Record<string, unknown>;
    const missing = checkVariables(op, variables);
    if (missing.length) return errors(400, missing);
    if (drift === "input-rejected" && op.variables.length) {
      const first = op.variables[0]!;
      return errors(400, [gqlError(`Variable "$${first.name}" got invalid value; Expected type "${first.type}".`, "BAD_USER_INPUT")]);
    }

    const result = await execute(schema, op, variables, { store, customerId: auth === "login" ? USER.customerId : null });
    const subs = result.data?.listSubscriptions;
    if (Array.isArray(subs)) {
      for (const s of subs as Record<string, unknown>[]) {
        if (drift === "rename-field" && "status" in s) {
          s.state = s.status;
          delete s.status;
        }
        if (drift === "type-change" && typeof s.price === "number") s.price = s.price.toFixed(2);
      }
    }
    return json(200, result);
  };

  const invoices = (req: Request, url: URL): Response => {
    // serveAnonymous: a signed-out read sees no invoices, as an anonymous user would.
    const anon = auth === "login" && anonymous && !loggedIn(req);
    const blocked = gate(req, true, anon);
    if (blocked) return blocked;
    if (drift === "sign-in-wall" && auth === "none" && req.method === "GET" && wallCount++ % 2 === 1) return redirect(302, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
    if (drift === "input-rejected") return failure(400, "BAD_USER_INPUT", "Request parameters were rejected.");
    const id = url.pathname.match(/^\/api\/invoices\/([^/]+)$/)?.[1];
    if (drift === "input-rejected-fields") {
      const field = id !== undefined ? "id" : "accountId";
      return json(400, { errorMessages: [], errors: { [field]: "This value is not accepted." } });
    }
    const visible = anon ? [] : INVOICES;
    if (id !== undefined) {
      if (drift === "remove-rest") return failure(404, "NOT_FOUND", "No such route.");
      const invoice = visible.find((i) => i.id === decodeURIComponent(id));
      return invoice ? json(200, invoice) : failure(404, "NOT_FOUND", "Invoice not found.");
    }
    if (url.searchParams.get("accountId") !== ACCOUNT.id) return failure(400, "BAD_USER_INPUT", "Unknown or missing accountId.");
    return json(200, { invoices: visible.map(({ lines: _lines, ...summary }) => summary), total: visible.length });
  };

  /** Login host: a finished sign-in hands a one-time code back to the site, which turns it into a session. */
  const signedIn = (): Response => {
    const sid = randomId();
    const code = randomId();
    sessions.add(sid);
    codes.set(code, sid);
    const idp = randomId();
    idpSessions.add(idp);
    const res = redirect(303, `${siteUrl}/auth/callback?code=${code}`);
    res.headers.append("set-cookie", `${IDP_COOKIE}=${idp}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);
    return res;
  };

  const handleLoginHost = async (req: Request, route: string, url: URL): Promise<Response> => {
    if (route === "GET /login") {
      // Already signed in at the login host: no new sign-in is needed, so blockSignIn does not stop it.
      const idp = readCookies(req)[IDP_COOKIE];
      if (idp && idpSessions.has(idp)) return signedIn();
      if (signInBlocked) return html(200, loginPage("Log ind er midlertidigt lukket."));
      return url.searchParams.get("autologin") === "1" ? signedIn() : html(200, loginPage());
    }
    if (route === "POST /u/flow/begin") return json(200, { ok: true });
    if (route === "POST /login") {
      if (signInBlocked) return html(503, loginPage("Log ind er midlertidigt lukket."));
      const form = await req.formData().catch(() => null);
      const ok = form?.get("username") === USER.username && form?.get("password") === USER.password;
      return ok ? signedIn() : html(401, loginPage("Forkert brugernavn eller adgangskode."));
    }
    return failure(404, "NOT_FOUND", "No such route.");
  };

  /**
   * GET /notices, a server-rendered page: a browser's page load sends the session cookie and no bearer, so that is
   * all it asks for (login); without a login it is public. Outages and the auth switch apply as to the APIs.
   */
  const notices = (req: Request, url: URL): Response => {
    if (drift === "auth") return html(401, "<!doctype html><title>Log ind</title><p>Log ind for at se siden.");
    if (drift === "server-error") return html(500, "<!doctype html><title>Fejl</title><p>Noget gik galt.");
    if (drift === "rate-limit") return html(429, "<!doctype html><title>For mange</title><p>Prøv igen om lidt.");
    if (auth === "login" && !sessionOf(req)) return redirect(302, `${loginUrl}/login`);
    return html(200, noticesPage(NOTICES, url.searchParams.get("area"), drift === "html-layout" ? "moved" : "list"));
  };

  /** GET /notices/<id>, one notice's page, behind the same gates as the list; an id that names none goes to the list (#273). */
  const notice = (req: Request, id: string): Response => {
    if (drift === "auth") return html(401, "<!doctype html><title>Log ind</title><p>Log ind for at se siden.");
    if (drift === "server-error") return html(500, "<!doctype html><title>Fejl</title><p>Noget gik galt.");
    if (drift === "rate-limit") return html(429, "<!doctype html><title>For mange</title><p>Prøv igen om lidt.");
    if (auth === "login" && !sessionOf(req)) return redirect(302, `${loginUrl}/login`);
    const found = NOTICES.find((n) => n.id === id);
    return found ? html(200, noticePage(found)) : redirect(302, "/notices");
  };

  /**
   * auth none: the hosted search API the events page asks, on the second host name (#103). It answers only with the key
   * the page's script builds, and allows the site's pages to call it (CORS).
   */
  const searchApi = async (req: Request): Promise<Response> => {
    const cors = { "access-control-allow-origin": siteUrl, "access-control-allow-headers": "content-type, x-search-key", "access-control-allow-methods": "POST" };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (req.method !== "POST") return failure(405, "METHOD_NOT_ALLOWED", "Use POST.");
    if (req.headers.get("x-search-key") !== SEARCH_KEY) return json(403, { message: "Invalid API key" }, cors);
    const body = (await req.json().catch(() => null)) as { query?: unknown } | null;
    const query = typeof body?.query === "string" ? body.query.toLowerCase() : "";
    const hits = EVENTS.filter((e) => e.title.toLowerCase().includes(query));
    return json(200, { hits, nbHits: hits.length }, cors);
  };

  /**
   * --next: a page of the Next.js-style area, or its data route (#251), public in both auth modes; undefined for a
   * path that is neither. `path` is the page's (`/find/dk--aarhus`, `/strikkecafe/events`, a trailing slash allowed).
   */
  const nextArea = (pathname: string): Response | undefined => {
    const data = /^\/_next\/data\/([^/]+)\/([^/]+)(\/.+)\.json$/.exec(pathname);
    const path = data ? data[3]! : pathname.replace(/(.)\/$/, "$1");
    const location = /^\/find\/([^/]+)$/.exec(path)?.[1];
    const urlname = /^\/([^/]+)\/events$/.exec(path)?.[1];
    if (!data && location === undefined && urlname === undefined) return undefined;
    // Like Next.js after a deploy: a data route of another build is gone.
    const current = !data || (data[1] === NEXT_BUILD_ID && data[2] === "en-US");
    const place = PLACES.find((p) => p.slug === location);
    const group = GROUPS.find((g) => g.urlname === urlname);
    if (current && place) {
      const groups = GROUPS.filter((g) => g.place === place.slug);
      const events = GROUP_EVENTS.flatMap(({ group: name, ...e }) => {
        const g = groups.find((x) => x.urlname === name);
        return g ? [{ ...e, group: { urlname: g.urlname, name: g.name } }] : [];
      });
      return data ? json(200, { pageProps: { place, events }, __N_SSP: true }) : html(200, nextPlacePage(place, PLACES, NEXT_BUILD_ID));
    }
    if (current && group) {
      const events = GROUP_EVENTS.filter((e) => e.group === group.urlname).map(({ group: _g, ...e }) => e);
      if (data) return json(200, { pageProps: { group, events }, __N_SSP: true });
      return html(200, nextGroupPage(group, PLACES.find((p) => p.slug === group.place)!, NEXT_BUILD_ID));
    }
    return data ? json(404, { notFound: true }) : html(404, "<!doctype html><title>404</title><h1>404 - This page could not be found.</h1>");
  };

  /** GET /auth/callback: trades the login host's one-time code for the site's session cookies. */
  const authCallback = (url: URL): Response => {
    const code = url.searchParams.get("code") ?? "";
    const sid = codes.get(code);
    codes.delete(code);
    if (!sid || !sessions.has(sid)) return redirect(302, `${loginUrl}/login`);
    const res = redirect(303, "/");
    res.headers.append("set-cookie", `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`);
    // Readable by the frontend, which keys its cached token to this login session.
    res.headers.append("set-cookie", `${HINT_COOKIE}=${randomId()}; Path=/; SameSite=Lax; Max-Age=86400`);
    return res;
  };

  /**
   * POST /oauth/token: JSON from the frontend, a form from an OAuth client: grant_type login_cookie (the login session's
   * cookie) or refresh_token (a refresh token, rotated: each works once, with the client id).
   */
  const oauthToken = async (req: Request): Promise<Response> => {
    const raw = await req.text();
    let body: Record<string, unknown> = {};
    try {
      body = (req.headers.get("content-type") ?? "").includes("json") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
    } catch {}
    let sid: string | undefined;
    if (body.grant_type === "refresh_token") {
      const old = String(body.refresh_token ?? "");
      sid = refreshTokens.get(old);
      if (!sid || body.client_id !== OAUTH_CLIENT_ID || !sessions.has(sid)) return json(400, { error: "invalid_grant" });
      refreshTokens.delete(old);
    } else {
      sid = sessionOf(req);
      if (!sid) return failure(401, "UNAUTHENTICATED", "No login session.");
    }
    const token = makeToken();
    tokens.set(token, sid);
    const refresh = randomId();
    refreshTokens.set(refresh, sid);
    return json(200, { access_token: token, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 });
  };

  /** POST /api/session/post-login: the signed-in user's chain-root ids, for claims that match the token's. */
  const postLogin = async (req: Request): Promise<Response> => {
    if (!loggedIn(req)) return failure(401, "UNAUTHENTICATED", "Authentication required.");
    const body = (await req.json().catch(() => null)) as { accountRef?: unknown; personRef?: unknown } | null;
    if (body?.accountRef !== USER.accountRef || body?.personRef !== USER.personRef)
      return failure(403, "FORBIDDEN", "Claims do not match the token.");
    return json(200, {
      personalInfo: { customerId: USER.customerId, cpr: USER.cpr, email: USER.email, phone: null },
      segments: ["residential"],
    });
  };

  const handleSite = async (req: Request, route: string, url: URL, entry: RequestLogEntry): Promise<Response> => {
    // A wall that tells headless Chrome by its user-agent: a headless Capture's start page is refused.
    if (drift === "page-wall" && (route === "GET /" || route === "GET /notices") && /HeadlessChrome/.test(req.headers.get("user-agent") ?? "")) {
      return html(403, CHALLENGE_PAGE);
    }
    if (route === "GET /login" && auth === "none" && drift === "sign-in-wall") return html(200, loginPage());
    if (route === "GET /") {
      const frontend = { persisted: opts.persisted, clientHeader: opts.clientHeader, rebuilt: drift === "persisted-hash", webmcp: opts.webmcp, toolInput: drift === "webmcp-schema" ? ("note" as const) : undefined };
      const page = html(200, accountPage(auth, noteForm(drift), frontend) + (drift === "bot-wall" ? BOT_SCRIPT : ""));
      if (auth === "login") return sessionOf(req) ? page : redirect(302, `${loginUrl}/login`);
      const existing = readCookies(req)[CSRF_COOKIE];
      if (existing && csrfTokens.has(existing)) return page;
      const token = randomId();
      csrfTokens.add(token);
      page.headers.set("set-cookie", `${CSRF_COOKIE}=${token}; Path=/; SameSite=Strict`);
      return page;
    }
    if (route === "GET /favicon.ico") return new Response(null, { status: 204 });
    if (route === "POST /graphql") return graphql(req, entry);
    if (req.method === "GET" && /^\/api\/invoices(\/[^/]+)?$/.test(url.pathname)) return invoices(req, url);
    if (route === "GET /notices") return notices(req, url);
    const one = req.method === "GET" ? /^\/notices\/([^/]+)$/.exec(url.pathname) : null;
    if (one) return notice(req, decodeURIComponent(one[1]!));
    if (auth === "none" && route === "GET /events") return html(200, eventsPage(loginUrl));
    // The public calendar (#112): in both auth modes, with no session and no outage switches.
    if (route === "GET /calendar") return html(200, calendarPage(CALENDAR_EVENTS, drift === "js-var-renamed" ? "events" : "calendarEvents"));
    if (opts.next && req.method === "GET") {
      const answer = nextArea(url.pathname);
      if (answer) return answer;
    }

    if (auth === "login") {
      // Who is signed in, as a frontend asks on load: 401 without a session, also under serveAnonymous.
      if (route === "GET /api/me") return loggedIn(req) ? json(200, { signedIn: true }) : failure(401, "UNAUTHENTICATED", "Authentication required.");
      if (route === "GET /auth/callback") return authCallback(url);
      if (route === "POST /oauth/token") return oauthToken(req);
      if (route === "POST /api/session/post-login") return postLogin(req);
    }
    return failure(404, "NOT_FOUND", "No such route.");
  };

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const route = `${req.method} ${url.pathname}`;
    if (opts.control && route === "POST /__drift" && url.origin === siteUrl) {
      const name = url.searchParams.get("name") ?? "";
      if (name !== "none" && !DRIFTS.includes(name as Drift)) return json(400, { error: `name must be none or one of ${DRIFTS.join(", ")}` });
      drift = name === "none" ? null : (name as Drift);
      wallCount = 0;
      return json(200, { drift });
    }
    const entry: RequestLogEntry = { method: req.method, host: url.host, path: url.pathname };
    log.push(entry);
    if (url.origin === loginUrl && auth === "none" && url.pathname === "/1/indexes/events/query") return searchApi(req);
    if (url.origin === loginUrl) return auth === "login" ? handleLoginHost(req, route, url) : failure(404, "NOT_FOUND", "No such route.");
    return handleSite(req, route, url, entry);
  };

  const server = Bun.serve({
    port: opts.port ?? 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      handle(req).catch((e: unknown) => {
        console.error(e);
        return failure(500, "INTERNAL_SERVER_ERROR", "Fixture site crashed.");
      }),
  });
  siteUrl = `http://127.0.0.1:${server.port}`;
  loginUrl = loginOriginFor(siteUrl);

  return {
    url: siteUrl,
    loginUrl,
    auth,
    setDrift(name) {
      if (name !== null && !DRIFTS.includes(name)) throw new Error(`unknown drift "${name}", expected one of ${DRIFTS.join(", ")}`);
      drift = name;
      wallCount = 0;
    },
    revokeTokens: () => {
      tokens.clear();
      refreshTokens.clear();
    },
    expireAccessTokens: () => tokens.clear(),
    revokeSessions: () => {
      sessions.clear();
      idpSessions.clear();
      tokens.clear();
      refreshTokens.clear();
      codes.clear();
    },
    blockSignIn: (blocked) => {
      signInBlocked = blocked;
    },
    serveAnonymous: (on) => {
      anonymous = on;
    },
    notes: () => structuredClone(store.notes),
    requests: () => structuredClone(log),
    stop: () => void server.stop(true),
  };
}

export { ACCOUNT, INVOICES, SUBSCRIPTIONS, USER };

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const usage = (problem: string): never => {
    console.error(
      `${problem}\nusage: bun fixtures/site/server.ts --auth login|none [--port N] [--drift ${DRIFTS.join("|")}] [--anonymous] [--persisted ${PERSISTED.join("|")}] [--client-header] [--next] [--webmcp]\n` +
        "while it runs: curl -X POST '<url>/__drift?name=<drift|none>' switches Drift without signing anyone out",
    );
    process.exit(2);
  };
  const auth = flag("auth");
  if (auth !== "login" && auth !== "none") usage("--auth must be login or none");
  const port = flag("port") === undefined ? undefined : Number(flag("port"));
  if (port !== undefined && !(Number.isInteger(port) && port >= 0 && port < 65536)) usage("--port must be a port number");
  const drift = flag("drift");
  if (drift !== undefined && !DRIFTS.includes(drift as Drift)) usage(`unknown drift "${drift}"`);
  const anonymous = args.includes("--anonymous");
  if (anonymous && auth !== "login") usage("--anonymous needs --auth login");
  const persisted = flag("persisted");
  if (args.includes("--persisted") && !PERSISTED.includes(persisted as Persisted)) usage(`--persisted must be ${PERSISTED.join(" or ")}`);
  const clientHeader = args.includes("--client-header");
  const next = args.includes("--next");
  const webmcp = args.includes("--webmcp");
  const site = startFixtureSite({ auth: auth as Auth, port, control: true, anonymous, persisted: persisted as Persisted | undefined, clientHeader, next, webmcp });
  if (drift) site.setDrift(drift as Drift);
  console.log(
    JSON.stringify({ url: site.url, loginUrl: site.loginUrl, auth, drift: drift ?? null, anonymous, persisted: persisted ?? null, clientHeader, next, webmcp, control: `POST ${site.url}/__drift?name=<drift|none>` }),
  );
}
