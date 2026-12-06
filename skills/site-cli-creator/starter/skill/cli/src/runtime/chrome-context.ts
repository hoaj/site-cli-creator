// Chrome contexts on the tool-owned profile or in memory, for everything that opens Chrome: sign-in
// (login.ts), write checks (write-check.ts), transport "browser" (transport.ts) and bootstrap's ctx.pageRequest.
import { existsSync } from "node:fs";
import type { BrowserContext, Cookie, Page, Request } from "playwright-core";
import { blockSignal, SIGN_IN_WALL } from "./bot-wall";
import { chromeLaunchOptions, chromeNotFound, findChrome } from "./chrome";
import { parsedBody } from "./decode-body";
import { Failure, ProfileUnavailable } from "./envelope";
import { loginHostName, onSiteDomain, siteDomain } from "./hosts";
import { effectiveOrigin, isLoginHost, isSignInWall, isTest, signInWallSelector, tokenMatches, type Env, type PageRequest, type Site } from "./site";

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
 * where Playwright sees it and its redirects (transport "browser").
 */
export type LaunchOptions = { blockServiceWorkers?: boolean };

export async function launch(site: Site, userDataDir: string, headless: boolean, env: Env = process.env): Promise<BrowserContext> {
  const missing = chromeMissing(site, env);
  if (missing) throw missing;
  const { chromium } = await import("playwright-core");
  return chromium.launchPersistentContext(userDataDir, {
    ...chromeLaunchOptions(findChrome(env)),
    headless,
    baseURL: effectiveOrigin(site, env),
    viewport: headless ? { width: 1280, height: 900 } : null,
  });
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
  const browser = await chromium.launch({ ...chromeLaunchOptions(findChrome(env)), headless });
  try {
    return await browser.newContext({
      baseURL: effectiveOrigin(site, env),
      viewport: headless ? { width: 1280, height: 900 } : null,
      storageState: state,
      ...(options.blockServiceWorkers && { serviceWorkers: "block" as const }),
    });
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

/** Closes a context from launch() or launchInMemory(), and the browser launchInMemory() started. */
export async function closeContext(context: BrowserContext): Promise<void> {
  await context.close().catch(() => {});
  await context.browser()?.close().catch(() => {});
}

/** How long bootstrap's ctx.pageRequest waits for the page to load, and then for the request it asks for. */
export const PAGE_REQUEST_TIMEOUT_MS = 30_000;

/** What ctx.pageRequest saw: the request, the bot protection (or SIGN_IN_WALL) whose page answered instead, or no matching request. */
export type PageSeen = { request: PageRequest } | { blocked: string } | { none: true };

/**
 * bootstrap's ctx.pageRequest: opens `url` in a headless Chrome kept in memory (service workers blocked, so the page's
 * requests reach the network where Playwright sees them) and returns the first request whose URL matches `match`.
 * Nothing is clicked or typed, and the page's requests are not aborted. With no Chrome, chromeMissing's Failure; a page
 * that does not load, network. A page a bot wall answered that sends no matching request (it may pass its challenge
 * and reload first) is `blocked`; so is one that ended on site.signInWall (`blocked: SIGN_IN_WALL`): one of its paths on
 * the page's own origin (the CLI's origin may be an API on another host), or a page showing its selector.
 */
export async function pageRequest(site: Site, env: Env, url: string, match: string | RegExp, timeoutMs = PAGE_REQUEST_TIMEOUT_MS): Promise<PageSeen> {
  const context = await launchInMemory(site, true, env, undefined, { blockServiceWorkers: true });
  try {
    const page = await context.newPage();
    const seen = page.waitForRequest((r) => tokenMatches(match, r.url()), { timeout: timeoutMs }).catch(() => null);
    const answer = await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs }).catch((e: Error) => e);
    if (answer instanceof Error) {
      const early = await Promise.race([seen, Promise.resolve(null)]);
      if (early) return { request: await asPageRequest(early) };
      throw new Failure("network", `Chrome could not load ${url} for site.ts's bootstrap (${String(answer.message).split("\n")[0]}).`);
    }
    const blocked = answer ? blockSignal(answer.status(), new Headers(await answer.allHeaders()), parsedBody(await answer.text().catch(() => ""))) : undefined;
    const r = await seen;
    if (r) return { request: await asPageRequest(r) };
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
