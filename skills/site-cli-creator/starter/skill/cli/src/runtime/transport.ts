// transport "browser" (SPEC §7): every request leaves from a tab of the user's Chrome open on the
// origin, so the site sees Chrome's own TLS, headers and cookies, including those its scripts set.
// browserTransport().fetch stands in for fetch in Deps: the Client builds, classifies and parses
// exactly as with plain fetch, and site hooks get it as ctx.fetch. One Chrome per run, opened on the
// first request, in memory: the session (session.json) is the sign-in, as with plain fetch, and
// the CLI's profile/ stays the login's alone. close() ends it (main at the end of a run and after
// each MCP tool call, the Client around a sign-in). Every request of its tabs that site.never forbids is
// aborted, from launch: the front page's own scripts and redirect hops too, not only the Client's (#276).
import type { BrowserContext, Page, Response as PlaywrightResponse } from "playwright-core";
import { Failure } from "./envelope";
import { closeContext, launchInMemory, refuseRedirects, routeRefusals, runsHeadless, type Refuse } from "./chrome-context";
import { onSiteDomain, siteDomain } from "./hosts";
import { forbiddenRequest, neverList, neverRuleLabel, requestLabel } from "./never";
import { effectiveOrigin, isRedirectHost, type Env, type Fetch, type Site } from "./site";

/** `cookies()`: what Chrome holds for the origin, by name, the tab opened first (SiteCtx.cookies). */
export type BrowserTransport = { fetch: Fetch; cookies(cookieHeader?: string): Promise<Record<string, string>>; close(): Promise<void> };

const PAGE_TIMEOUT_MS = 30_000;
/** How long the front page may keep loading after `load` (a challenge that reloads, late scripts). */
const SETTLE_MS = 5_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** How long a response event may trail the page's answer. */
const EVENT_MS = 2_000;
/** How often a GET is sent again when the page navigated away while it was in flight. */
const NAVIGATION_RETRIES = 2;
/** Headers Chrome sets itself and a page may not; the cookie jar supplies cookies. */
const BROWSER_OWNED = /^(cookie2?|host|origin|referer|user-agent|content-length|connection|keep-alive|accept-encoding|accept-charset|te|trailer|transfer-encoding|upgrade|via|expect|date|dnt|proxy-.*|sec-.*)$/i;
const NULL_BODY = new Set([101, 204, 205, 304]);

/** `body` is the answer's bytes, base64: the page's Response.text() is always UTF-8, which breaks an ISO-8859-1 page (#108). */
type PageAnswer = { redirect: true } | { status: number; url: string; headers: [string, string][]; body: string } | { error: string };

/** A transport failure the Client reports as network after its retries, like a refused connection. */
const transportError = (code: string) => Object.assign(new Error(`browser request failed: ${code}`), { code: `browser-${code}` });

/**
 * Waits for the page's `load`. On some pages it never fires (#230): then what is still loading is stopped, so no late
 * answer replaces the session's cookies and no late reload interrupts a request.
 */
async function loaded(page: Page): Promise<void> {
  await page.waitForLoadState("load", { timeout: PAGE_TIMEOUT_MS }).catch(() => page.evaluate(() => window.stop()).catch(() => {}));
}

export function browserTransport(site: Site, options: { env: Env; note(message: string): void }): BrowserTransport {
  const { env } = options;
  const origin = effectiveOrigin(site, env);
  let context: BrowserContext | null = null;
  /**
   * The open tabs, by origin: the site's, and one on each site.redirectHosts host a read went to (#246), so that read
   * is same-origin there, as a fetch from the site's tab is not (a host that sends no CORS headers refuses it).
   */
  const tabs = new Map<string, Promise<Page>>();
  /**
   * site.never on the tabs (#276): a request a tab's page sends that it forbids is aborted and noted once. The
   * Client's own requests never get here (guardFetch refuses them first); the page's scripts and redirect hops do.
   */
  const guarded = neverList(site).length > 0;
  const noted = new Set<string>();
  const refuse: Refuse = (req) => {
    const rule = forbiddenRequest(site, req);
    if (!rule) return false;
    const request = requestLabel(req.method, req.url);
    if (!noted.has(request)) {
      noted.add(request);
      options.note(`the site's page in Chrome sent a request site.never forbids (${request}, ${neverRuleLabel(rule)}: ${rule.why}); it was aborted`);
    }
    return true;
  };
  /**
   * Each guarded tab's manual redirects as Chrome's network reported them, by URL. Under site.never's route Playwright
   * sends no response event for a manual redirect, so its Location comes from here (#276).
   */
  const redirects = new WeakMap<Page, Hops>();

  async function close(): Promise<void> {
    const c = context;
    context = null;
    tabs.clear();
    if (c) await closeContext(c);
  }

  /** A tab on `at` (an origin), its front page loaded and the cookies of `cookieHeader` set there. Chrome opens with the site's. */
  async function open(at: string, cookieHeader: string | undefined): Promise<Page> {
    const headless = runsHeadless(site, env);
    if (at === origin) {
      const launched = (context = await launchInMemory(site, headless, env, undefined, { blockServiceWorkers: true }));
      if (guarded) {
        await routeRefusals(launched, refuse);
        // No popups: a tab sends requests and needs none, and a popup's redirect hops would go unchecked until a guard
        // reached it, after its first requests (review).
        await launched.addInitScript(() => {
          window.open = () => null;
        });
      }
    } else await tab(origin, undefined);
    const browser = context!;
    await setCookies(browser, at, cookieHeader);
    const page = await browser.newPage();
    try {
      if (guarded) {
        await refuseRedirects(browser, page, refuse); // a redirect hop too, before the page loads anything
        redirects.set(page, await chromeRedirects(browser, page));
      }
      options.note(`opening ${at} in Chrome${headless ? " (headless)" : ""}; requests ${at === origin ? "go" : "to it go"} from that tab`);
      await page.goto(`${at}/`, { waitUntil: "commit", timeout: PAGE_TIMEOUT_MS });
      await loaded(page);
      // A challenge page often sets its cookie and reloads after `load`: let it finish first.
      await page.waitForLoadState("networkidle", { timeout: SETTLE_MS }).catch(() => {});
      if (new URL(page.url()).origin !== new URL(at).origin) {
        // The front page led elsewhere (a login host): fetch still needs a page on the origin, so this
        // one is answered locally and reaches no one.
        await page.route(`${at}/`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title></title>" }), { times: 1 });
        await page.goto(`${at}/`, { timeout: PAGE_TIMEOUT_MS });
      }
      // The session's cookies win over what the front page set, as they do with plain fetch.
      await setCookies(browser, at, cookieHeader);
      return page;
    } catch (e) {
      if (at !== origin) await page.close().catch(() => {}); // the site's tab stays; on the site's own, tab() closes Chrome
      throw e;
    }
  }

  /**
   * The open tab on `at`, or a new one with the session's cookies. Throws the Failure when Chrome is missing, else
   * transportError("page"). A redirectHosts host's tab that fails to open is dropped alone: the site's tab stays.
   */
  async function tab(at: string, cookieHeader: string | undefined): Promise<Page> {
    let page = tabs.get(at);
    if (!page) tabs.set(at, (page = open(at, cookieHeader)));
    try {
      return await page;
    } catch (e) {
      if (at === origin) await close();
      else if (tabs.get(at) === page) tabs.delete(at);
      throw e instanceof Failure ? e : transportError("page");
    }
  }

  const fetch: Fetch = async (input, init = {}) => {
    const source = input instanceof Request ? input : undefined;
    const url = new URL(source ? source.url : String(input)).href;
    const sent = new Headers(source?.headers);
    new Headers(init.headers).forEach((v, k) => sent.set(k, v));
    const method = (init.method ?? source?.method ?? "GET").toUpperCase();
    const raw = init.body !== undefined ? init.body : source && method !== "GET" && method !== "HEAD" ? await source.text() : undefined;
    const body = requestBody(raw, sent);
    const redirect = init.redirect ?? "follow";

    // A read of a site.redirectHosts host (fetchFollowing's hop, whose cookie header is the one plain fetch would send
    // there) goes from a tab on that host; any other request from the site's tab, as the site's own pages send it.
    const target = new URL(url);
    const read = method === "GET" || method === "HEAD";
    const at = read && target.origin !== new URL(origin).origin && isRedirectHost(site, target) ? target.origin : origin;
    const page = await tab(at, sent.get("cookie") ?? undefined);
    const headers: Record<string, string> = {};
    sent.forEach((v, k) => {
      if (!BROWSER_OWNED.test(k)) headers[k] = v;
    });

    for (let attempt = 0; ; attempt++) {
      // Chrome's view of every response: the page cannot read Set-Cookie or a manual redirect's Location.
      const seen = new Map<string, PlaywrightResponse>();
      const hops = redirects.get(page);
      const since = hops?.count() ?? 0;
      const onResponse = (r: PlaywrightResponse) => {
        if (r.request().resourceType() === "fetch") seen.set(r.url(), r);
      };
      page.on("response", onResponse);
      let answer: PageAnswer;
      try {
        answer = await page.evaluate(
          async ({ url, method, headers, body, redirect, timeout }) => {
            try {
              const r = await globalThis.fetch(url, { method, headers, body, redirect, credentials: "include", cache: "no-store", signal: AbortSignal.timeout(timeout) });
              if (r.type === "opaqueredirect") return { redirect: true as const };
              const pairs: [string, string][] = [];
              r.headers.forEach((v, k) => pairs.push([k, v]));
              const bytes = new Uint8Array(await r.arrayBuffer());
              let binary = "";
              for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
              return { status: r.status, url: r.url, headers: pairs, body: btoa(binary) };
            } catch (e) {
              return { error: e instanceof Error ? e.name : "error" };
            }
          },
          { url, method, headers, body, redirect, timeout: REQUEST_TIMEOUT_MS },
        );
        const finalUrl = "redirect" in answer ? url : "url" in answer ? answer.url : undefined;
        if (finalUrl && !seen.has(finalUrl) && !(hops && "redirect" in answer)) {
          await page.waitForEvent("response", { predicate: (r) => r.url() === finalUrl, timeout: EVENT_MS }).then(onResponse, () => {});
        }
      } catch {
        page.off("response", onResponse);
        if (page.isClosed()) {
          await close(); // the tab is gone: the next request opens a new one
          throw transportError("tab");
        }
        // The page navigated while the request was in flight (a reload, a redirect of its own). A GET
        // is safe to send again once it has loaded; anything else may have reached the site.
        await loaded(page);
        if ((method === "GET" || method === "HEAD") && attempt < NAVIGATION_RETRIES) continue;
        throw transportError("navigated");
      }
      page.off("response", onResponse);

      if ("error" in answer) throw transportError(answer.error);
      if ("redirect" in answer) {
        const r = seen.get(url);
        const hop = r ? { status: r.status(), location: r.headers().location } : await hops?.after(url, since, EVENT_MS);
        if (!hop?.location) throw transportError("redirect");
        return new Response(null, { status: hop.status, headers: { location: hop.location } });
      }
      // Chrome's own headers when it reported them (Set-Cookie included), else what the page saw.
      const reported = seen.get(answer.url);
      const out = new Headers();
      if (reported) for (const h of await reported.headersArray()) out.append(h.name, h.value);
      else for (const [k, v] of answer.headers) out.append(k, v);
      // The bytes as Chrome got them: readBody decodes them by their charset, as for plain fetch.
      return new Response(NULL_BODY.has(answer.status) ? null : Buffer.from(answer.body, "base64"), { status: answer.status, headers: out });
    }
  };

  const cookies = async (cookieHeader?: string): Promise<Record<string, string>> => {
    try {
      await tab(origin, cookieHeader); // with the session's cookies, as an Operation's first request would
    } catch (e) {
      if (e instanceof Failure) throw e; // Chrome is missing
      // The site did not load in Chrome: the hook cannot read its cookies, so it stops as a fetch would.
      throw new Failure("network", `${origin} isn't responding (${(e as Error).message}).`);
    }
    if (!context) return {};
    // Every cookie on the site's domain, whatever its Path (an XSRF cookie on /api) or host; on a
    // name two share, the one the origin's root is sent wins.
    const domain = siteDomain(origin);
    const all = (await context.cookies().catch(() => [])).filter((c) => onSiteDomain(domain, c.domain.replace(/^\./, "")));
    const root = await context.cookies(`${origin}/`).catch(() => []);
    return Object.fromEntries([...all, ...root].map((c) => [c.name, c.value]));
  };

  return { fetch, cookies, close };
}

type Hop = { status: number; location: string | undefined };
/**
 * A tab's manual redirects: `count()` of those seen so far, and `after(url, since, ms)` the latest redirect of `url` seen
 * after `count()` was `since`, waiting up to `ms` for it, since Chrome's event may come after the page's answer.
 */
type Hops = { count(): number; after(url: string, since: number, ms: number): Promise<Hop | undefined> };

/** The manual redirects `page`'s fetches get, read from Chrome's network events (a request sent on to the Location). */
async function chromeRedirects(context: BrowserContext, page: Page): Promise<Hops> {
  const hops = new Map<string, Hop & { n: number }>();
  const waiting = new Set<() => void>();
  let n = 0;
  const cdp = await context.newCDPSession(page);
  cdp.on("Network.requestWillBeSent", ({ type, redirectResponse: r }) => {
    if (!r || type !== "Fetch") return;
    const location = Object.entries(r.headers).find(([k]) => k.toLowerCase() === "location")?.[1];
    hops.set(r.url, { status: r.status, location, n: ++n });
    for (const wake of waiting) wake();
  });
  await cdp.send("Network.enable");
  const fresh = (url: string, since: number) => {
    const hop = hops.get(url);
    return hop && hop.n > since ? { status: hop.status, location: hop.location } : undefined;
  };
  return {
    count: () => n,
    after: (url, since, ms) =>
      new Promise((resolve) => {
        const done = (hop: Hop | undefined) => {
          waiting.delete(check);
          clearTimeout(timer);
          resolve(hop);
        };
        const check = () => {
          const hop = fresh(url, since);
          if (hop) done(hop);
        };
        const timer = setTimeout(() => done(undefined), ms);
        waiting.add(check);
        check();
      }),
  };
}

/** A body the page can send: text, or a form (URLSearchParams, typed as fetch would). */
function requestBody(raw: unknown, headers: Headers): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string") return raw;
  if (raw instanceof URLSearchParams) {
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    return raw.toString();
  }
  throw new TypeError(`transport "browser" sends text and URLSearchParams bodies only`);
}

/** The cookies of a session's cookie header, set on the origin (path /), replacing any of the same name. */
export async function setCookies(context: BrowserContext, origin: string, header: string | undefined): Promise<void> {
  if (!header) return;
  const cookies = header
    .split(";")
    .map((part) => part.trim())
    .map((part) => {
      const eq = part.indexOf("=");
      return eq > 0 ? { name: part.slice(0, eq), value: part.slice(eq + 1), url: `${origin}/` } : null;
    })
    .filter((c): c is { name: string; value: string; url: string } => c !== null);
  if (cookies.length) await context.addCookies(cookies);
}
