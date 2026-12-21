// transport "browser" (SPEC §7): every request leaves from a tab of the user's Chrome open on the
// origin, so the site sees Chrome's own TLS, headers and cookies, including those its scripts set.
// browserTransport().fetch stands in for fetch in Deps: the Client builds, classifies and parses
// exactly as with plain fetch, and site hooks get it as ctx.fetch. One Chrome per run, opened on the
// first request, in memory: the session (session.json) is the sign-in, as with plain fetch, and
// the CLI's profile/ stays the login's alone. close() ends it (main at the end of a run and after
// each MCP tool call, the Client around a sign-in).
import type { BrowserContext, Page, Response as PlaywrightResponse } from "playwright-core";
import { Failure } from "./envelope";
import { closeContext, launchInMemory, runsHeadless } from "./chrome-context";
import { onSiteDomain, siteDomain } from "./hosts";
import { effectiveOrigin, type Env, type Fetch, type Site } from "./site";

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
  let opening: Promise<Page> | null = null;

  async function close(): Promise<void> {
    const c = context;
    context = null;
    opening = null;
    if (c) await closeContext(c);
  }

  async function open(cookieHeader: string | undefined): Promise<Page> {
    const headless = runsHeadless(site, env);
    context = await launchInMemory(site, headless, env, undefined, { blockServiceWorkers: true });
    await setCookies(context, origin, cookieHeader);
    const page = await context.newPage();
    options.note(`opening ${origin} in Chrome${headless ? " (headless)" : ""}; requests go from that tab`);
    await page.goto(`${origin}/`, { waitUntil: "commit", timeout: PAGE_TIMEOUT_MS });
    await loaded(page);
    // A challenge page often sets its cookie and reloads after `load`: let it finish first.
    await page.waitForLoadState("networkidle", { timeout: SETTLE_MS }).catch(() => {});
    if (new URL(page.url()).origin !== new URL(origin).origin) {
      // The front page led elsewhere (a login host): fetch still needs a page on the origin, so this
      // one is answered locally and reaches no one.
      await page.route(`${origin}/`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title></title>" }), { times: 1 });
      await page.goto(`${origin}/`, { timeout: PAGE_TIMEOUT_MS });
    }
    // The session's cookies win over what the front page set, as they do with plain fetch.
    await setCookies(context, origin, cookieHeader);
    return page;
  }

  /** The open tab, or a new one with the session's cookies. Throws the Failure when Chrome is missing, else transportError("page"). */
  async function tab(cookieHeader: string | undefined): Promise<Page> {
    try {
      return await (opening ??= open(cookieHeader));
    } catch (e) {
      await close();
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

    const page = await tab(sent.get("cookie") ?? undefined);
    const headers: Record<string, string> = {};
    sent.forEach((v, k) => {
      if (!BROWSER_OWNED.test(k)) headers[k] = v;
    });

    for (let attempt = 0; ; attempt++) {
      // Chrome's view of every response: the page cannot read Set-Cookie or a manual redirect's Location.
      const seen = new Map<string, PlaywrightResponse>();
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
        if (finalUrl && !seen.has(finalUrl)) {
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
        const location = r?.headers().location;
        if (!r || !location) throw transportError("redirect");
        return new Response(null, { status: r.status(), headers: { location } });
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
      await tab(cookieHeader); // with the session's cookies, as an Operation's first request would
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
async function setCookies(context: BrowserContext, origin: string, header: string | undefined): Promise<void> {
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
