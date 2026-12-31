// Chrome contexts on the tool-owned profile or in memory, for everything that opens Chrome: sign-in
// (login.ts), write checks (write-check.ts), transport "browser" (transport.ts), WebMCP Operations (webmcp.ts) and
// bootstrap's ctx.pageRequest.
import { existsSync } from "node:fs";
import type { BrowserContext, Cookie, Page, Request } from "playwright-core";
import { blockSignal, SIGN_IN_WALL } from "./bot-wall";
import { chromeLaunchOptions, chromeNotFound, findChrome } from "./chrome";
import { parsedBody } from "./decode-body";
import { Failure, note, ProfileUnavailable } from "./envelope";
import { loginHostName, onSiteDomain, siteDomain } from "./hosts";
import { forbiddenRequest, neverList } from "./never";
import { LOOPBACK_BYPASS, pickProxy, proxyLabel, startProxyRelay, type Relay } from "./proxy";
import { effectiveOrigin, isLoginHost, isSignInWall, isTest, signInWallSelector, tokenMatches, type Env, type NeverRule, type PageRequest, type Site } from "./site";

/**
 * Whether a cookie, by its domain, belongs to the site: what `login --from-profile` carries over.
 * The hosts are the ones the runtime and the Capture tool treat as the site's: a host on the
 * origin's domain (`api.example.com` for `www.example.com`, as the Capture records it), a login
 * host or its subdomain (isLoginHost), or a parent domain of either (`.example.com`).
 */
export function siteCookie(site: Site, cookieDomain: string, env: Env = process.env): boolean {
  const cookieHost = cookieDomain.replace(/^\./, "").toLowerCase();
  const origin = effectiveOrigin(site, env);
  const domain = siteDomain(origin);
  if (onSiteDomain(domain, cookieHost) || isLoginHost(site, `http://${cookieHost}`)) return true;
  const hosts = [new URL(origin).hostname, ...(site.login?.hosts ?? []).map(loginHostName)];
  return hosts.some((h) => onSiteDomain(cookieHost, h));
}

/** What another Chrome profile holds for the site, in Playwright's storageState form. */
export type ProfileState = { cookies: Cookie[]; origins: { origin: string; localStorage: { name: string; value: string }[] }[] };

/**
 * What another Chrome profile holds for the site, read with Playwright and kept in memory: never
 * written, never logged. `cookies`: those for the site origin and its login hosts. Chrome keeps only
 * persistent cookies between runs, so a sign-in held in session cookies does not carry over.
 * `origins`: with `localStorage`, the origin's localStorage (where many frontends cache their
 * token), read on a page whose every request is answered locally, so nothing reaches the site.
 */
export async function profileState(site: Site, dir: string, env: Env = process.env, options: { localStorage?: boolean } = {}): Promise<ProfileState> {
  if (!existsSync(dir)) throw new ProfileUnavailable(`--from-profile: no such Chrome profile dir: ${dir}`);
  let context: BrowserContext;
  try {
    context = await launch(site, dir, true, env);
  } catch (error) {
    if (error instanceof Failure) throw error;
    const why = String((error as Error)?.message ?? error).split("\n")[0];
    throw new ProfileUnavailable(`--from-profile: could not open ${dir} (${why}). If a Capture is still running on it, end it first.`);
  }
  try {
    const cookies = (await context.cookies()).filter((c) => siteCookie(site, c.domain, env));
    if (!options.localStorage) return { cookies, origins: [] };
    const origin = new URL(effectiveOrigin(site, env)).origin;
    await context.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<html></html>" }));
    const page = await context.newPage();
    try {
      await page.goto(origin);
      const localStorage = await page.evaluate(() => Object.entries(window.localStorage).map(([name, value]) => ({ name, value })));
      return { cookies, origins: localStorage.length ? [{ origin, localStorage }] : [] };
    } finally {
      await page.close().catch(() => {});
      await context.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    }
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Whether Chrome that loads the site's pages (transport "browser", check --writes) runs headless:
 * yes unless `site.browserWindow`, for a site that refuses headless Chrome. Tests always run headless.
 */
export const runsHeadless = (site: Site, env: Env = process.env) => !site.browserWindow || isTest(env);

export function chromeMissing(site: Site, env: Env = process.env): Failure | null {
  const chrome = findChrome(env);
  if (chrome.path) return null;
  const kind = site.auth === "login" ? "session" : "input";
  return new Failure(kind, chromeNotFound(chrome));
}

/**
 * `blockServiceWorkers`: pages register none, so every request a page sends goes to the network,
 * where Playwright sees it and its redirects (transport "browser"). `args`: Chrome's own flags (webmcp.ts's WEBMCP_FLAG).
 */
export type LaunchOptions = { blockServiceWorkers?: boolean; args?: string[] };

export async function launch(site: Site, userDataDir: string, headless: boolean, env: Env = process.env): Promise<BrowserContext> {
  const missing = chromeMissing(site, env);
  if (missing) throw missing;
  const { chromium } = await import("playwright-core");
  const { proxy, relay } = await chromeProxy(env);
  try {
    const context = await chromium.launchPersistentContext(userDataDir, {
      ...chromeLaunchOptions(findChrome(env)),
      headless,
      baseURL: effectiveOrigin(site, env),
      viewport: headless ? { width: 1280, height: 900 } : null,
      ...(proxy && { proxy }),
    });
    if (relay) context.on("close", () => relay.close());
    return context;
  } catch (error) {
    relay?.close();
    throw error;
  }
}

/**
 * Chrome with no user-data dir of the CLI's own (an incognito-style context) holding `state` (from
 * profileState()): another profile's sign-in, in memory only, gone when it closes. Close it with
 * closeContext(), which closes the browser too.
 */
export async function launchInMemory(site: Site, headless: boolean, env: Env = process.env, state?: ProfileState, options: LaunchOptions = {}): Promise<BrowserContext> {
  const missing = chromeMissing(site, env);
  if (missing) throw missing;
  const { chromium } = await import("playwright-core");
  const { proxy, relay } = await chromeProxy(env);
  let browser;
  try {
    browser = await chromium.launch({ ...chromeLaunchOptions(findChrome(env)), headless, ...(proxy && { proxy }), ...(options.args && { args: options.args }) });
  } catch (error) {
    relay?.close();
    throw error;
  }
  try {
    const context = await browser.newContext({
      baseURL: effectiveOrigin(site, env),
      viewport: headless ? { width: 1280, height: 900 } : null,
      storageState: state,
      ...(options.blockServiceWorkers && { serviceWorkers: "block" as const }),
    });
    if (relay) context.on("close", () => relay.close());
    return context;
  } catch (error) {
    await browser.close().catch(() => {});
    relay?.close();
    throw error;
  }
}

/**
 * The proxy every Chrome the CLI opens goes through (SITE_CLI_PROXY, proxy.ts; defaultDeps leaves the run's one entry in
 * env), noted by host:port: the entry itself, or for one with a sign-in the local relay, which signs in for Chrome
 * (Chrome's --proxy-server carries no sign-in); never for a loopback URL (LOOPBACK_BYPASS). The caller closes `relay`
 * when Chrome closes. None when unset.
 */
async function chromeProxy(env: Env): Promise<{ proxy?: { server: string; bypass: string }; relay?: Relay }> {
  const picked = pickProxy(env);
  if (!picked) return {};
  note(`Chrome goes through the proxy ${proxyLabel(picked)} (SITE_CLI_PROXY)`);
  if (picked.username === undefined && picked.password === undefined) {
    const u = new URL(picked.url);
    return { proxy: { server: `${u.protocol}//${u.host}`, bypass: LOOPBACK_BYPASS } };
  }
  const relay = await startProxyRelay(picked, { token: false }); // Chrome sends no sign-in (proxy.ts)
  return { proxy: { server: relay.server, bypass: LOOPBACK_BYPASS }, relay };
}

/** Closes a context from launch() or launchInMemory(), and the browser launchInMemory() started. */
export async function closeContext(context: BrowserContext): Promise<void> {
  await context.close().catch(() => {});
  await context.browser()?.close().catch(() => {});
}

/** How long bootstrap's ctx.pageRequest waits for the page to load, and then for the request it asks for. */
export const PAGE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * What ctx.pageRequest saw: the request, the bot protection (or SIGN_IN_WALL) whose page answered instead, no matching
 * request, or the site.never rule a request of the page broke (aborted, never sent).
 */
export type PageSeen = { request: PageRequest } | { blocked: string } | { none: true } | { never: NeverRule };

/** A request as site.never matches it; true when it is forbidden (and the caller aborts it). */
export type Refuse = (req: { method: string; url: string; body?: string }) => boolean;

/** A Playwright request as site.never matches it (Refuse, signInRefuses): its URL as sent, without the #fragment Playwright reports (transport.ts tags each fetch with one). */
export function neverRequest(r: Request): { method: string; url: string; body?: string } {
  return { method: r.method(), url: r.url().split("#")[0]!, body: r.postData() ?? undefined };
}

/** A context route that aborts each request whose first URL `refuse` forbids and continues the rest. */
export async function routeRefusals(context: BrowserContext, refuse: Refuse): Promise<void> {
  await context.route("**/*", (route) => (refuse(neverRequest(route.request())) ? route.abort() : route.continue()));
}

/**
 * Aborts the redirect hops of `page`'s requests that `refuse` forbids. Chrome follows a redirect before any Playwright
 * route sees it (a route gets a request's first URL only), so the page's requests are paused over CDP instead, where
 * every hop stops. A route still decides each request's first URL; a frame or worker in a process of its own (a
 * cross-site iframe) is outside the page's CDP session, so only its first URLs are checked.
 */
export async function refuseRedirects(context: BrowserContext, page: Page, refuse: Refuse): Promise<void> {
  const cdp = await context.newCDPSession(page);
  cdp.on("Fetch.requestPaused", (e) => {
    const { requestId, redirectedRequestId, request } = e;
    if (redirectedRequestId !== undefined && refuse({ method: request.method, url: request.url, body: request.postData })) {
      void cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
    } else void cdp.send("Fetch.continueRequest", { requestId }).catch(() => {});
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
}

/** The site.never rule the sign-in window aborts `req` for (refuseNever): any host but a login host. */
export function signInRefuses(site: Site, req: { method: string; url: string; body?: string }): NeverRule | undefined {
  if (!URL.canParse(req.url) || isLoginHost(site, req.url)) return undefined;
  return forbiddenRequest(site, req);
}

/**
 * The sign-in window's site.never guard (#222): aborts every request of `context`'s pages that site.never forbids, on
 * every host but a login host (isLoginHost), a redirect hop included (refuseRedirects on each page open now, and on each
 * page opened later from when it opens), and tells `onRefuse` of each. A login host's request goes through: a sign-in
 * provider's own `POST /u/login/password` must not stall the sign-in. Every other host is checked, so a site whose origin
 * is an API host still has its www pages guarded. `onRefuse` decides what the refusal means for the sign-in (login.ts).
 * Call it once the first page exists and before it loads anything. With no site.never it adds no route.
 */
export async function refuseNever(site: Site, context: BrowserContext, onRefuse: (req: { method: string; url: string; body?: string }, rule: NeverRule) => void): Promise<void> {
  if (neverList(site).length === 0) return;
  const refuse: Refuse = (req) => {
    const rule = signInRefuses(site, req);
    if (rule) onRefuse(req, rule);
    return rule !== undefined;
  };
  await routeRefusals(context, refuse);
  context.on("page", (page) => void refuseRedirects(context, page, refuse).catch(() => {}));
  await Promise.all(context.pages().map((page) => refuseRedirects(context, page, refuse)));
}

/**
 * bootstrap's ctx.pageRequest: opens `url` in a headless Chrome kept in memory (service workers blocked, so the page's
 * requests reach the network where Playwright sees them) and returns the first request, other than a page load, whose
 * URL matches `match`. The page has `timeoutMs` to load, and then the request `timeoutMs` more. Nothing is clicked or
 * typed. Every request site.never forbids is aborted, redirect hops included (refuseRedirects), and wins: `never`
 * with its rule, even when a matching request came too. With no Chrome, chromeMissing's Failure; a page that does not
 * load, network. A page a bot wall answered that sends no matching request (it may pass its challenge and reload
 * first) is `blocked`; so is one that ended on site.signInWall (`blocked: SIGN_IN_WALL`): one of its paths on the
 * page's own origin (the CLI's origin may be an API on another host), or a page showing its selector.
 */
export async function pageRequest(site: Site, env: Env, url: string, match: string | RegExp, timeoutMs = PAGE_REQUEST_TIMEOUT_MS): Promise<PageSeen> {
  const context = await launchInMemory(site, true, env, undefined, { blockServiceWorkers: true });
  let refused: NeverRule | undefined;
  let seen: Request | undefined;
  let wake = () => {};
  const woken = new Promise<void>((resolve) => (wake = resolve));
  const refuse: Refuse = (req) => {
    const rule = forbiddenRequest(site, req);
    if (!rule) return false;
    refused ??= rule;
    wake();
    return true;
  };
  try {
    await routeRefusals(context, refuse);
    const page = await context.newPage();
    if (neverList(site).length > 0) await refuseRedirects(context, page, refuse);
    // A page load (the page's own, a redirect of it, an iframe's) is never the request asked for, though its URL may match.
    page.on("request", (r) => {
      if (seen || r.isNavigationRequest() || !tokenMatches(match, r.url())) return;
      seen = r;
      wake();
    });
    const answer = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs }).catch((e: Error) => e);
    if (refused) return { never: refused };
    if (answer instanceof Error) {
      if (seen) return { request: await asPageRequest(seen) };
      throw new Failure("network", `Chrome could not load ${url} for site.ts's bootstrap (${String(answer.message).split("\n")[0]}).`);
    }
    const blocked = answer ? blockSignal(answer.status(), new Headers(await answer.allHeaders()), parsedBody(await answer.text().catch(() => ""))) : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!seen) await Promise.race([woken, new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
    if (refused) return { never: refused };
    if (seen) return { request: await asPageRequest(seen) };
    if (blocked) return { blocked };
    return (await onSignInWall(site, page, url)) ? { blocked: SIGN_IN_WALL } : { none: true };
  } finally {
    await closeContext(context);
  }
}

/** Whether the page ended on site.signInWall: one of its paths on the page's own origin, or its selector shown. */
async function onSignInWall(site: Site, page: Page, url: string): Promise<boolean> {
  if (isSignInWall(site, page.url(), new URL(url).origin)) return true;
  const selector = signInWallSelector(site);
  return selector !== undefined && (await page.locator(selector).count().catch(() => 0)) > 0;
}

async function asPageRequest(r: Request): Promise<PageRequest> {
  const body = r.postData();
  return { url: r.url(), headers: await r.allHeaders(), ...(body !== null && { body }) };
}
