// transport "browser" (SPEC §7): every request leaves from a tab of the user's Chrome open on the
// origin, so the site sees Chrome's own TLS, headers and cookies, including those its scripts set.
// browserTransport().fetch stands in for fetch in Deps: the Client builds, classifies and parses
// exactly as with plain fetch, and site hooks get it as ctx.fetch. One Chrome per run, opened on the
// first request, in memory: the session (session.json) is the sign-in, as with plain fetch, and
// the CLI's profile/ stays the login's alone. close() ends it (main at the end of a run and after
// each MCP tool call, the Client around a sign-in). Every request of its tabs that site.never forbids is
// aborted, from launch: the front page's own scripts and redirect hops too, not only the Client's (#276).
import { randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "playwright-core";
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
  /** Each tab's requests as Chrome's network reported them, each followed by its own request (chromeRequests, #285). */
  const requests = new WeakMap<Page, Requests>();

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
      if (guarded) await refuseRedirects(browser, page, refuse); // a redirect hop too, before the page loads anything
      requests.set(page, await chromeRequests(browser, page));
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
    // A request to another host of the site's domain (an Operation's rest.host, #263) goes from the origin's tab. With
    // rest.sends.cookie the Client sends "include", and the Session's cookies, set on the origin's host, are set on that
    // host too; without it the Client sends "same-origin", and no cookie goes, as with the page's own fetch. A request
    // that leaves credentials unset (a hook's ctx.fetch) sets none there either (#263 review).
    const cookie = sent.get("cookie");
    const credentials: RequestCredentials = init.credentials ?? "include";
    if (cookie && init.credentials === "include" && at === origin && target.origin !== new URL(origin).origin && onSiteDomain(siteDomain(origin), target.hostname)) await setCookies(context!, target.origin, cookie);
    const headers: Record<string, string> = {};
    sent.forEach((v, k) => {
      if (!BROWSER_OWNED.test(k)) headers[k] = v;
    });

    for (let attempt = 0; ; attempt++) {
      // The page cannot read Set-Cookie or a manual redirect's Location: Chrome's network events tell them, for this
      // request alone. Its URL carries a fragment of its own, which Chrome never sends but reports (#285).
      const tag = `#site-cli-${randomUUID()}`;
      const own = requests.get(page)!.follow(tag);
      try {
        let answer: PageAnswer;
        try {
          answer = await page.evaluate(
            async ({ url, method, headers, body, redirect, credentials, timeout }) => {
              try {
                const r = await globalThis.fetch(url, { method, headers, body, redirect, credentials, cache: "no-store", signal: AbortSignal.timeout(timeout) });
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
            { url: tagged(url, tag), method, headers, body, redirect, credentials, timeout: REQUEST_TIMEOUT_MS },
          );
        } catch {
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

        if ("error" in answer) throw transportError(answer.error);
        if ("redirect" in answer) {
          const hop = await own.hop(EVENT_MS);
          if (!hop?.location) throw transportError("redirect");
          return new Response(null, { status: hop.status, headers: { location: hop.location } });
        }
        // Chrome's own headers when it reported them (Set-Cookie included), else what the page saw.
        const out = new Headers();
        for (const [k, v] of (await own.headers(EVENT_MS)) ?? answer.headers) out.append(k, v);
        // The bytes as Chrome got them: readBody decodes them by their charset, as for plain fetch.
        return new Response(NULL_BODY.has(answer.status) ? null : Buffer.from(answer.body, "base64"), { status: answer.status, headers: out });
      } finally {
        own.end();
      }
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
/** One `Network.responseReceivedExtraInfo`: an answer's status and headers as Chrome got them. */
type RawAnswer = { status: number; headers: [string, string][] };
/**
 * One request of a tab, followed through Chrome's network events by its own CDP requestId, which its redirects keep:
 * `hop(ms)` its manual redirect's status and Location, `headers(ms)` its final answer's headers as Chrome got them
 * (Set-Cookie included), undefined when Chrome reports none. Each waits up to `ms`, since Chrome's events may come after
 * the page's answer. `end()` stops following it.
 */
type Followed = { hop(ms: number): Promise<Hop | undefined>; headers(ms: number): Promise<[string, string][] | undefined>; end(): void };
/** `follow(tag)`: the request whose URL has the fragment `tag`, sent after this call. */
type Requests = { follow(tag: string): Followed };

/**
 * The final answer's raw headers among a request's ExtraInfo events: the last with its status. A redirect's have a 3xx of
 * their own, and Chrome's internal redirects (HSTS's http to https) have none, so hops are never counted.
 */
const finalHeaders = (answers: RawAnswer[], status: number) => answers.findLast((a) => a.status === status)?.headers;

/** `url` with `tag` as its fragment: fetch never sends a fragment, and Chrome reports it as the request's `urlFragment`. */
function tagged(url: string, tag: string): string {
  const u = new URL(url);
  u.hash = tag;
  return u.href;
}

/** CDP headers as pairs: Chrome joins a header's repeated values (Set-Cookie) with a newline. */
const headerPairs = (headers: Record<string, string>): [string, string][] => Object.entries(headers).flatMap(([k, v]) => v.split("\n").map((part): [string, string] => [k, part]));

/** The requests `page` sends, read from Chrome's network events over a CDP session of its own (#276, #285). */
export async function chromeRequests(context: BrowserContext, page: Page): Promise<Requests> {
  /** `answered`: the final answer, once Chrome reported it: its status, and whether its raw headers come (`hasExtraInfo`). */
  type Entry = { requestId?: string; hops: Hop[]; answered?: { status: number; raw: boolean }; changed(): void };
  const byTag = new Map<string, Entry>();
  const byId = new Map<string, Entry>();
  /** Each request's raw headers, kept from its ExtraInfo events whether or not its first event has come: CDP orders neither. */
  const raw = new Map<string, RawAnswer[]>();
  const cdp = await context.newCDPSession(page);
  cdp.on("Network.requestWillBeSent", ({ requestId, type, request, redirectResponse: r }) => {
    if (!r) {
      // Its first event: the fetch's own (a CORS preflight is of another type and has a requestId of its own).
      const entry = type === "Fetch" && request.urlFragment ? byTag.get(request.urlFragment) : undefined;
      if (entry && entry.requestId === undefined) {
        entry.requestId = requestId;
        byId.set(requestId, entry);
      }
      return;
    }
    const entry = byId.get(requestId);
    if (!entry) return;
    entry.hops.push({ status: r.status, location: Object.entries(r.headers).find(([k]) => k.toLowerCase() === "location")?.[1] });
    entry.changed();
  });
  cdp.on("Network.responseReceived", ({ requestId, hasExtraInfo, response }) => {
    const entry = byId.get(requestId);
    if (!entry) return;
    entry.answered = { status: response.status, raw: hasExtraInfo };
    entry.changed();
  });
  // One per answer from the network, a redirect's included.
  cdp.on("Network.responseReceivedExtraInfo", ({ requestId, statusCode, headers }) => {
    const answers = raw.get(requestId) ?? [];
    raw.set(requestId, answers);
    answers.push({ status: statusCode, headers: headerPairs(headers) });
    byId.get(requestId)?.changed();
  });
  await cdp.send("Network.enable");
  /** The first `ready()` that is not undefined, or undefined after `ms`. */
  const wait = <T>(entry: Entry, ms: number, ready: () => T | undefined) =>
    new Promise<T | undefined>((resolve) => {
      const done = (value: T | undefined) => {
        entry.changed = () => {};
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => done(undefined), ms);
      entry.changed = () => {
        const value = ready();
        if (value !== undefined) done(value);
      };
      entry.changed();
    });
  return {
    follow(tag) {
      const entry: Entry = { hops: [], changed: () => {} };
      byTag.set(tag, entry);
      return {
        hop: (ms) => wait(entry, ms, () => entry.hops[0]),
        headers: async (ms) =>
          (
            await wait(entry, ms, () => {
              if (!entry.answered) return undefined;
              if (!entry.answered.raw) return { final: undefined };
              const final = finalHeaders(raw.get(entry.requestId!) ?? [], entry.answered.status);
              return final && { final };
            })
          )?.final,
        end() {
          byTag.delete(tag);
          if (entry.requestId === undefined) return;
          byId.delete(entry.requestId);
          raw.delete(entry.requestId);
        },
      };
    },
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
