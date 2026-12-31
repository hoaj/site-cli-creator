// Whether bot protection, a sign-in wall or a rate limit refused a request (SPEC §10), read from the answer alone.

/**
 * The `blocked` value of a signed-out site's sign-in wall (site.signInWall, recognised in call.ts): no bot protection,
 * and it passes with time rather than with a request that looks more like the browser.
 */
export const SIGN_IN_WALL = "sign-in-wall";

/**
 * The `blocked` value of a 429 that outlasted its Retry-After wait or the retries (call.ts, SPEC §10): the site limits how
 * often it is asked. No bot protection and no bug in the plugin: it passes with time.
 */
export const RATE_LIMIT = "rate-limit";
/** The longest Retry-After the CLI waits for, once; a longer one fails at once (SPEC §10). */
export const RETRY_AFTER_CAP_MS = 60_000;
/** A 429's Retry-After in ms: delta-seconds, or an HTTP date (`… GMT`, never below 0); undefined when absent or unreadable. */
export function retryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  if (!/GMT$/i.test(v)) return undefined;
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * Markers in an answer that is not JSON (readBody gave text) that only a bot protection's challenge
 * or block page carries, at any status (a challenge can come as 200). Not what vendors put on every
 * page of a site they protect (Cloudflare's challenge-platform script, Imperva's _Incapsula_Resource,
 * PerimeterX's client script, DataDome's x-datadome header). Matched, never kept: only the vendor
 * name leaves blockSignal. First match wins.
 */
const BLOCK_PAGES: [RegExp, string][] = [
  [/_cf_chl_opt|<title>Just a moment\.\.\.<\/title>|Attention Required! \| Cloudflare/i, "cloudflare"],
  [/captcha-delivery\.com/i, "datadome"],
  [/px-captcha|_pxCaptcha/i, "perimeterx"],
  [/Incapsula incident/i, "imperva"],
  // Shown to some addresses on every request, with status 200.
  [/<title>One moment, please\.\.\.<\/title>|Access denied by Imunify360/i, "imunify360"],
  // Akamai's Access Denied page writes them as HTML entities.
  // Its reference has four parts (#18.5b3c1002.1700000000.1a2b3c): an ordinary "Reference #2.1" is no block.
  [/errors(?:\.|&#46;)edgesuite(?:\.|&#46;)net|Reference(?: |&#32;)(?:#|&#35;)\d+(?:(?:\.|&#46;)[0-9a-f]+){3}\b/i, "akamai"],
];
/** A refusal of an API call as JSON (DataDome's captcha url, PerimeterX's block script, Imunify360's message), never data. */
const BLOCK_JSON: [RegExp, string][] = [
  [/captcha-delivery\.com/i, "datadome"],
  [/"blockScript"\s*:/, "perimeterx"],
  [/Access denied by Imunify360/i, "imunify360"],
];
/**
 * A captcha or "checking your browser" wall: only as a refusal, and never a page with a password
 * field, since a sign-in page carries a captcha too.
 */
const CAPTCHA_WALL = /g-recaptcha|h-captcha|hcaptcha\.com|recaptcha\/api|checking your browser/i;
const SIGN_IN_FORM = /type\s*=\s*["']?password/i;
const REFUSALS = new Set([403, 429, 503]);
/** How much of an answer is searched for a block: a block page is small, a site's data may not be. */
const BLOCK_SCAN_CHARS = 100_000;
/** Hosts a bot protection redirects a refused request to. */
const BLOCK_HOSTS: [RegExp, string][] = [
  [/(?:^|\.)captcha-delivery\.com$/i, "datadome"],
  [/(?:^|\.)challenges\.cloudflare\.com$/i, "cloudflare"],
  [/(?:^|\.)(?:px-cloud\.net|perimeterx\.net)$/i, "perimeterx"],
];

/**
 * The bot protection that refused a request, or undefined (SPEC §10): Cloudflare's `cf-mitigated`
 * header (set on a challenge only); AWS WAF's `x-amzn-waf-action` header of `challenge` or `captcha`;
 * a block page's markers in an answer that is not JSON, at any status; a JSON refusal's markers; a captcha wall as a refusal on a page with no sign-in form.
 */
export function blockSignal(status: number, headers: Headers, body: unknown): string | undefined {
  if (headers.has("cf-mitigated")) return "cloudflare";
  // AWS WAF sets it on its challenge (often 202 with an empty body) and captcha answers only, at any status.
  const waf = headers.get("x-amzn-waf-action")?.trim().toLowerCase();
  if (waf === "challenge" || waf === "captcha") return "aws-waf";
  if (body !== null && typeof body === "object") {
    if (status < 400) return undefined;
    const text = JSON.stringify(body).slice(0, BLOCK_SCAN_CHARS);
    return BLOCK_JSON.find(([marker]) => marker.test(text))?.[1];
  }
  if (typeof body !== "string") return undefined;
  const page = body.slice(0, BLOCK_SCAN_CHARS);
  const vendor = BLOCK_PAGES.find(([marker]) => marker.test(page))?.[1];
  if (vendor) return vendor;
  return REFUSALS.has(status) && CAPTCHA_WALL.test(page) && !SIGN_IN_FORM.test(page) ? "captcha" : undefined;
}

/** The bot protection a redirect leads to, by its host, or undefined. */
export function blockHost(location: URL): string | undefined {
  return BLOCK_HOSTS.find(([host]) => host.test(location.hostname))?.[1];
}
