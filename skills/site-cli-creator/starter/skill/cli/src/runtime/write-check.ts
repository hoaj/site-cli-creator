// The write half of `check` (SPEC §10): drives each write's trigger(page) in Chrome, decides
// what happens to every request the page sends, captures the write's own and compares its shape with
// the Contract. The write is always aborted, never sent.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Route } from "playwright-core";
import { Failure, signInWallFailure, type DriftEntry } from "./envelope";
import { driftFingerprint, errorName, zodDiff } from "./fingerprint";
import { stripNoise, topLevelDefinitions, type GraphqlType } from "./graphql";
import { operationOrigin } from "./hosts";
import { mediaType } from "./html";
import { closeContext, launch, launchInMemory, profileState, refuseRedirects, runsHeadless } from "./chrome-context";
import { mountsForm } from "./login";
import { escapeRegExp, forbiddenRequest, neverList, neverRuleLabel } from "./never";
import type { Operation } from "./operation";
import { ensureProfileDir } from "./session";
import { effectiveOrigin, isLoginHost, isSignInWall, refreshGrant, signedOutSelector, signedOutUrl, signInWallSelector, siteUrl, tokenMatches, type NeverRule, type Site } from "./site";

/**
 * Checks write Operations; returns one entry per Operation, null when its request still matches.
 * `reads` are the registry's read Operations: requests matching them may pass while a trigger runs.
 * `declaredWrites` are all the registry's write Operations: they are always aborted (triggerVerdict).
 * `warn` gets one line per trigger that sent a request site.never forbids (aborted); a write that
 * was not sent is trigger Drift as ever, its diff naming those rules (code `site_never`).
 */
export type WriteChecker = (
  writes: Operation[],
  reads: Operation[],
  declaredWrites?: Operation[],
  warn?: (message: string) => void,
) => Promise<Map<string, DriftEntry | null>>;

/** `raw`: the body as sent, when known (check --writes keeps it, so site.never reads it as it is). */
export type Captured = { method: string; url: URL; body: unknown; contentType?: string; raw?: string };

/** The encoding a content-type names: "form", "json", or undefined when it says neither. */
function bodyEncoding(contentType: string | undefined): "json" | "form" | undefined {
  const type = mediaType(contentType);
  if (type === "application/x-www-form-urlencoded") return "form";
  if (type === "application/json" || /^application\/[\w.+-]*\+json$/.test(type)) return "json";
  return undefined;
}

/**
 * A captured request body, read by its content-type: a form body becomes an object of its fields
 * (the last value of a repeated key), anything else is JSON when it parses and text when not.
 */
export function parseCaptured(text: string | null, contentType?: string): unknown {
  if (!text) return undefined;
  if (bodyEncoding(contentType) === "form") return Object.fromEntries(new URLSearchParams(text));
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// ---- GraphQL documents ----

/**
 * The operation one GraphQL document runs: the definition its operationName selects, else its only
 * definition (or the `{ … }` shorthand query). `type` is "unknown" whenever that is not certain:
 * no query text (a persisted query sent as a hash), several definitions and no operationName, an
 * operationName the text does not define, or text that is no GraphQL. `name` is the operationName
 * when one was sent.
 */
export function graphqlOperation(doc: unknown): { type: GraphqlType | "unknown"; name: string | null } {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { type: "unknown", name: null };
  const d = doc as { operationName?: unknown; query?: unknown };
  const requested = typeof d.operationName === "string" && d.operationName !== "" ? d.operationName : null;
  if (typeof d.query !== "string") return { type: "unknown", name: requested };
  const code = stripNoise(d.query);
  const defs = topLevelDefinitions(code);
  if (requested) return defs.find((def) => def.name === requested) ?? { type: "unknown", name: requested };
  if (defs.length === 1) return defs[0]!;
  if (defs.length === 0 && code.trim().startsWith("{")) return { type: "query", name: null };
  return { type: "unknown", name: null };
}

const graphqlDocs = (body: unknown): unknown[] => (Array.isArray(body) ? body : [body]);

/** A document that carries query text or a persisted-query hash. */
const looksGraphql = (doc: unknown) =>
  !!doc &&
  typeof doc === "object" &&
  (typeof (doc as any).query === "string" || (typeof (doc as any).extensions === "object" && (doc as any).extensions !== null && "persistedQuery" in (doc as any).extensions));

/** A POST to the site's GraphQL endpoint, or a JSON body that is a GraphQL document (batch) wherever it goes. */
function isGraphqlRequest(site: Site, origin: string, req: Captured): boolean {
  if (site.graphqlPath && req.url.origin === new URL(origin).origin && req.url.pathname === site.graphqlPath) return true;
  return bodyEncoding(req.contentType) !== "form" && graphqlDocs(req.body).some(looksGraphql);
}

/**
 * Whether a GraphQL request certainly changes no data: every document in it runs a query, or is
 * named by its operationName as a declared read Operation (effect is declared, never inferred). A
 * mutation anywhere it may run, a persisted hash that is no declared read, or anything unclear is
 * a possible write.
 */
function graphqlReadOnly(site: Site, reads: Operation[], origin: string, req: Captured): boolean {
  const docs = graphqlDocs(req.body);
  const onSite = req.url.origin === new URL(origin).origin;
  return (
    docs.length > 0 &&
    docs.every((doc) => {
      const op = graphqlOperation(doc);
      if (op.type === "query") return true;
      return onSite && op.name !== null && reads.some((r) => r.graphql !== undefined && r.name === op.name);
    })
  );
}

export type TriggerVerdict = "target" | "pass" | "abort" | "never";

/**
 * What happens to one request while a write's trigger(page) runs:
 * - a request site.never forbids is aborted and reported ("never"), whatever else would let it
 *   through (a GET, a login host, a declared read, tokenRequest, readOnlyRequests);
 * - the write under check is captured and aborted ("target");
 * - GET/HEAD/OPTIONS pass, and so do non-GET requests to a login host;
 * - a GraphQL request (a POST to site.graphqlPath, or a GraphQL document sent anywhere) is decided
 *   by its documents alone: it passes only when every document runs a query or is a declared read
 *   Operation (graphqlReadOnly). No URL rule (tokenRequest, readOnlyRequests) lets one through, so a
 *   mutation after a fragment or another definition, or a persisted mutation sent as a hash, never
 *   reaches the site;
 * - other non-GET requests pass when they are a declared read Operation, match the login's
 *   tokenRequest or site.readOnlyRequests;
 * - every other request, and every other declared write Operation, is aborted.
 */
export function triggerVerdict(site: Site, target: Operation, writes: Operation[], reads: Operation[], origin: string, req: Captured): TriggerVerdict {
  return triggerDecision(site, target, writes, reads, origin, req).verdict;
}

/** triggerVerdict with the site.never rule that made it "never". */
export function triggerDecision(
  site: Site,
  target: Operation,
  writes: Operation[],
  reads: Operation[],
  origin: string,
  req: Captured,
): { verdict: TriggerVerdict; rule?: NeverRule } {
  const rule = forbiddenRequest(site, capturedRequest(req));
  return rule ? { verdict: "never", rule } : { verdict: otherVerdict(site, target, writes, reads, origin, req) };
}

function otherVerdict(site: Site, target: Operation, writes: Operation[], reads: Operation[], origin: string, req: Captured): TriggerVerdict {
  if (matchesOperation(site, target, origin, req)) return "target";
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return "pass";
  if (writes.some((w) => w !== target && matchesOperation(site, w, origin, req))) return "abort";
  const url = req.url.href;
  if (isLoginHost(site, url)) return "pass";
  if (isGraphqlRequest(site, origin, req)) return graphqlReadOnly(site, reads, origin, req) ? "pass" : "abort";
  if (isDeclaredRead(site, reads, origin, req)) return "pass";
  if (site.auth === "login" && site.login?.tokenRequest !== undefined && tokenMatches(site.login.tokenRequest, url)) return "pass";
  if (isReadOnlyRequest(site, url)) return "pass";
  return "abort";
}

/** A captured request in the form site.never matches: its body as text again. */
function capturedRequest(req: Captured): { method: string; url: string; body?: string } {
  const body = req.raw ?? (req.body === undefined ? undefined : typeof req.body === "string" ? req.body : JSON.stringify(req.body));
  return { method: req.method, url: req.url.href, body };
}

/** site.readOnlyRequests: a string matches as a substring of the URL path, a RegExp is tested against the whole URL. */
export function isReadOnlyRequest(site: Site, url: string): boolean {
  const list = site.readOnlyRequests ?? [];
  if (list.length === 0) return false;
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return false;
  }
  return list.some((p) => (typeof p === "string" ? pathname.includes(p) : new RegExp(p.source, p.flags.replace("g", "")).test(url)));
}

function restPattern(path: string): { re: RegExp; keys: string[] } {
  const keys: string[] = [];
  const src = path
    .split(/((?<=\/):[A-Za-z_]\w*\+?)/)
    .map((part) => {
      const m = /^:([A-Za-z_]\w*)(\+?)$/.exec(part);
      if (m) {
        keys.push(m[1]!);
        return m[2] ? "(.+)" : "([^/]+)"; // :name+ spans one or more segments (#265)
      }
      return escapeRegExp(part);
    })
    .join("");
  return { re: new RegExp(`^${src}/?$`), keys };
}

/** Whether a request is this Operation's: REST by method + path pattern, GraphQL by the operation it runs (operationName, else its only definition). */
export function matchesOperation(site: Site, op: Operation, origin: string, req: Captured): boolean {
  if (req.url.origin !== new URL(operationOrigin(op, site.origin, origin)).origin) return false;
  if (op.graphql !== undefined) {
    if (req.method !== "POST" || req.url.pathname !== site.graphqlPath) return false;
    return graphqlDocs(req.body).some((d) => graphqlOperation(d).name === op.name);
  }
  return !!op.rest && req.method === op.rest.method && restPattern(op.rest.path).re.test(req.url.pathname);
}

/**
 * A REST request that is a declared read Operation. Such requests pass, so pages that load data
 * through POST still render. (GraphQL requests never get here: graphqlReadOnly decides them.)
 */
export function isDeclaredRead(site: Site, reads: Operation[], origin: string, req: Captured): boolean {
  return reads.some((op) => op.rest !== undefined && matchesOperation(site, op, origin, req));
}

/**
 * The variables a captured request carries: GraphQL `variables`, or for REST the path params, the
 * query string and the body's fields (JSON or form), all at the top level. A body that is no object
 * (a JSON array or scalar, or text) is the one variable `body`. draft-contract drafts REST Contracts
 * in the same convention (reference/contracts.md).
 */
export function capturedVariables(op: Operation, req: Captured): unknown {
  if (op.graphql !== undefined) {
    const docs = graphqlDocs(req.body);
    const doc: any = docs.find((d: any) => d?.operationName === op.name) ?? docs[0];
    return doc?.variables ?? {};
  }
  const { re, keys } = restPattern(op.rest!.path);
  const m = re.exec(req.url.pathname);
  const vars: Record<string, unknown> = {};
  keys.forEach((k, i) => (vars[k] = decodeURIComponent(m?.[i + 1] ?? "")));
  for (const [k, v] of req.url.searchParams) vars[k] = v;
  const body = req.body;
  if (body && typeof body === "object" && !Array.isArray(body)) Object.assign(vars, body);
  else if (body !== undefined) vars.body = body;
  return vars;
}

/**
 * The locator a failed trigger step waited for, from Playwright's error ("waiting for
 * getByLabel('Ny note')"): code from the Contract, not user data. Made safe for a Fingerprint
 * segment (no colons, one line, at most 80 characters); "" when the error names none.
 */
export function triggerStep(error: unknown): string {
  const message = (error instanceof Error ? error.message : "").replace(/\x1b\[[0-9;]*m/g, "");
  const waited = /waiting for (.+?)\s*$/m.exec(message)?.[1] ?? "";
  return waited
    .replace(/\s+to be (?:visible|enabled|attached|stable|editable|hidden)\b.*$/, "")
    .replace(/:/g, "=")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

/**
 * `forbidden`: the site.never rules (labels) the trigger's page sent requests for. A write that was
 * not sent is trigger Drift either way: the site may have changed, or the page stopped at such a
 * request; its diff lists them after the first entry (code `site_never`), so the Fingerprint stays.
 */
export function compareWrite(site: Site, op: Operation, req: Captured | undefined, triggerError?: unknown, forbidden: string[] = []): DriftEntry | null {
  const fp = (breakType: "trigger" | "request", path: string, code: string) => driftFingerprint(site, op.name, breakType, path, code);
  const never = forbidden.map((path) => ({ path, code: "site_never" }));
  if (triggerError !== undefined && !req) {
    const code = errorName(triggerError);
    const path = triggerStep(triggerError);
    return { operation: op.name, fingerprint: fp("trigger", path, code), diff: [{ path, code }, ...never] };
  }
  if (!req) return { operation: op.name, fingerprint: fp("trigger", "", "no_request"), diff: [{ path: "", code: "no_request" }, ...never] };
  if (op.rest?.body) {
    // The body's encoding is part of the request's shape: a site that now expects JSON instead of a
    // form post (or the reverse) would reject what the CLI sends. Type names only, never values.
    const expected = op.rest.bodyType ?? "json";
    const received = bodyEncoding(req.contentType);
    if (received !== undefined && received !== expected) {
      return { operation: op.name, fingerprint: fp("request", "", "body_type"), diff: [{ path: "", code: "body_type", expected, received }] };
    }
  }
  if (op.persistedQuery) {
    // A persisted write's hash is part of its request: the frontend's next build sends another, and the server then
    // no longer knows the Contract's (#250). Compared here, since check never sends a write. The hash is never printed.
    const doc: any = graphqlDocs(req.body).find((d: any) => d?.operationName === op.name);
    if (doc?.extensions?.persistedQuery?.sha256Hash !== op.persistedQuery.sha256Hash) {
      const path = "extensions.persistedQuery.sha256Hash";
      return { operation: op.name, fingerprint: fp("request", path, "persisted_hash"), diff: [{ path, code: "persisted_hash" }] };
    }
  }
  const vars = capturedVariables(op, req);
  const parsed = op.variables.safeParse(vars);
  if (parsed.success) return null;
  const diff = zodDiff(parsed.error.issues, vars, op.variables);
  return { operation: op.name, fingerprint: fp("request", diff[0]?.path ?? "", diff[0]?.code ?? ""), diff };
}

const REQUEST_WAIT_MS = 5_000;
const ACTION_TIMEOUT_MS = 15_000;

/**
 * Runs triggers in Chrome, headless unless site.browserWindow (runsHeadless): for auth "none" a
 * temporary profile, deleted afterwards; for a login, the CLI's own profile, or with `fromProfile`
 * (the profile `login --from-profile` used, Client.fromProfile()) a context with no profile on disk
 * holding that profile's cookies and the origin's localStorage, as the CLI's own profile would hold
 * them, so a sign-in carried over from a Capture needs no second sign-in and nothing is written.
 * On the CLI's own profile a page's refresh grant to login.refresh.from is aborted (SPEC §7, #100):
 * its refresh token is the one the CLI renews with. A trigger whose page ends on site.signInWall (auth
 * "none"; a path on the page's own origin, or its selector), or whose page's GET/HEAD read Operation was redirected
 * to one of its paths on the CLI's origin (as plain check would see it), without sending the write is network with `blocked: "sign-in-wall"` (SPEC §10, #217), not Drift. A redirect
 * hop site.never forbids is aborted too (refuseRedirects), and warned about as the route's refusals are.
 */
export function chromeWriteChecker(site: Site, env = process.env, fromProfile?: string): WriteChecker {
  return async (writes, reads, declaredWrites = writes, warn = () => {}) => {
    const out = new Map<string, DriftEntry | null>();
    const seeded = site.auth === "login" && fromProfile !== undefined;
    const temp = site.auth === "none" ? mkdtempSync(join(tmpdir(), `${site.skill}-check-`)) : undefined;
    const headless = runsHeadless(site, env);
    let context: BrowserContext | undefined;
    try {
      if (seeded) context = await launchInMemory(site, headless, env, await profileState(site, fromProfile, env, { localStorage: true }));
      else context = await launch(site, temp ?? ensureProfileDir(site, env), headless, env);
      context.setDefaultTimeout(ACTION_TIMEOUT_MS);
      const origin = effectiveOrigin(site, env);
      const signIn = seeded ? `the sign-in carried over from ${fromProfile}` : "the CLI's Chrome profile";
      for (const op of writes) out.set(op.name, await checkOne(site, context, op, declaredWrites, reads, origin, signIn, warn, !seeded));
    } finally {
      if (context) await closeContext(context);
      if (temp) rmSync(temp, { recursive: true, force: true });
    }
    return out;
  };
}

async function checkOne(
  site: Site,
  context: BrowserContext,
  op: Operation,
  writes: Operation[],
  reads: Operation[],
  origin: string,
  signIn: string,
  warn: (message: string) => void,
  guardsRefresh: boolean,
): Promise<DriftEntry | null> {
  let captured: Captured | undefined;
  let signedOut = false;
  /** Whether a refresh grant this trigger's page sent was aborted on the CLI's own profile. */
  let refreshRefused = false;
  /** Whether the top frame is on a login.paths page now: a later navigation off it clears this (a pass-through is not signed out). */
  let onLoginPath = false;
  /** Whether the top frame is on a site.signInWall path now (auth "none"); as onLoginPath, a later navigation off it clears this. */
  let onWallPath = false;
  /** Whether a read Operation the page called (no page load) was redirected to a site.signInWall path, as plain check would see it walled (auth "none"). */
  let callWalled = false;
  /** Labels of the site.never rules this trigger's requests broke, each reported once. */
  const forbidden = new Map<string, string>();
  const handler = async (route: Route) => {
    const req = route.request();
    const contentType = (await req.allHeaders())["content-type"];
    const raw = req.postData() ?? undefined;
    const c: Captured = { method: req.method(), url: new URL(req.url()), body: parseCaptured(raw ?? null, contentType), contentType, raw };
    const { verdict, rule } = triggerDecision(site, op, writes, reads, origin, c);
    if (verdict === "target") captured ??= c;
    if (rule) forbidden.set(neverRuleLabel(rule), rule.why);
    // On the CLI's own profile the page's refresh token is the CLI's (SPEC §7, #100): no refresh grant leaves, whatever rule would pass it.
    if (guardsRefresh && verdict !== "target" && verdict !== "never" && refreshGrant(site, c.method, c.url.href, c.body)) {
      refreshRefused = true;
      return route.abort();
    }
    return verdict === "pass" ? route.continue() : route.abort();
  };
  await context.route("**/*", handler);
  const page = await context.newPage();
  // A redirect hop never reaches the route: one site.never forbids is aborted here and reported as the route's are.
  if (neverList(site).length > 0) {
    await refuseRedirects(context, page, (req) => {
      const rule = forbiddenRequest(site, req);
      if (rule) forbidden.set(neverRuleLabel(rule), rule.why);
      return rule !== undefined;
    });
  }
  page.on("framenavigated", (frame) => {
    if (frame.parentFrame()) return;
    const at = signedOutUrl(site, frame.url(), origin);
    if (at === "host") signedOut = true;
    onLoginPath = at === "path";
    // On the page's own origin, as pageRequest reads it: the CLI's origin may be an API on another host.
    onWallPath = URL.canParse(frame.url()) && isSignInWall(site, frame.url(), new URL(frame.url()).origin);
  });
  // The page itself is not walled, but its data call is redirected to the wall, so the page's script fails and the
  // trigger finds nothing to click. Only a call plain check makes counts: a GET/HEAD read Operation redirected to one
  // of the paths on the CLI's origin (Client's rule). Any other request (an avatar, a widget that always sends an
  // anonymous visitor to /login) says nothing about the trigger, whose failure stays Drift.
  page.on("request", (r) => {
    let first = r.redirectedFrom();
    if (r.isNavigationRequest() || !first || !isSignInWall(site, r.url(), origin)) return;
    while (first.redirectedFrom()) first = first.redirectedFrom()!;
    const call: Captured = { method: first.method(), url: new URL(first.url()), body: undefined };
    if (["GET", "HEAD"].includes(call.method) && reads.some((op) => matchesOperation(site, op, origin, call))) callWalled = true;
  });
  let triggerError: unknown;
  try {
    await op.trigger!(page);
  } catch (e) {
    triggerError = e;
  }
  for (let waited = 0; !captured && triggerError === undefined && waited < REQUEST_WAIT_MS; waited += 100) await Bun.sleep(100);
  // login.signedOutSelector: a sign-in form rendered in place, with no navigation to tell it by.
  const selector = signedOutSelector(site);
  if (!captured && !signedOut && !onLoginPath && selector) {
    signedOut = await mountsForm(() => page.content(), selector);
  }
  // site.signInWall.selector: the wall served in place, as a read's 2xx HTML answer shows it (Client.shows).
  const wallSelector = signInWallSelector(site);
  const walled = !captured && (onWallPath || callWalled || (wallSelector !== undefined && (await mountsForm(() => page.content(), wallSelector))));
  await page.close().catch(() => {});
  await context.unroute("**/*", handler);
  for (const [label, why] of forbidden) {
    warn(`${op.name}'s trigger sent a request site.never forbids (${label}: ${why}); it was aborted. Change the trigger so it stops before that request.`);
  }
  // Before the signed-out message: a page whose refresh was aborted often goes to its sign-in page next, and only this one names the way out.
  if (!captured && refreshRefused) {
    throw new Failure(
      "session",
      `The CLI's Chrome profile needed to renew its sign-in to ${siteUrl(site)} (a refresh grant to login.refresh.from), which check --writes never lets a page send from that profile: its refresh token is the one the CLI renews with. So ${op.name} could not be checked. A fresh \`login\` helps when the page keeps its access token; if it renews on every load, sign in with \`login --from-profile <the Capture's profile>\` and check again.`,
    );
  }
  if (!captured && (signedOut || onLoginPath)) {
    throw new Failure("session", `${signIn[0]!.toUpperCase()}${signIn.slice(1)} is signed out of ${siteUrl(site)}, so ${op.name} could not be checked.`);
  }
  // The write was never sent, so unlike a write call this wall is a block too (SPEC §10): it passes with time.
  if (walled) {
    throw signInWallFailure(op.name, true);
  }
  return compareWrite(site, op, captured, triggerError, [...forbidden.keys()]);
}
