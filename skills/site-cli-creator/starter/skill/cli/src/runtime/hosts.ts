// Host names: which belong to the site, how a login host entry is read, and an Operation's rest.host (operationOrigin,
// restHostProblems). Imports nothing, so site.ts and never.ts both use it.

/**
 * The site's domain: the origin's host name without `www.`. It and its subdomains are the site's
 * hosts, the ones the generator's Capture tool records (`api.example.com` for `www.example.com`).
 */
export function siteDomain(origin: string): string {
  return new URL(origin).hostname.toLowerCase().replace(/^www\./, "");
}

/** Whether a host name is on the site's domain (siteDomain): the domain itself or a subdomain. */
export function onSiteDomain(domain: string, host: string): boolean {
  const h = host.toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

/** A host name from a login host entry (`login.example.com`, `localhost:4100`, or a URL). */
export function loginHostName(entry: string): string {
  try {
    return new URL(entry.includes("://") ? entry : `http://${entry}`).hostname.toLowerCase();
  } catch {
    return entry.toLowerCase();
  }
}

/**
 * The origin an Operation's request goes to: its rest.host over https (#263), else the effective `origin`. Under a test's
 * SITE_CLI_ORIGIN (an effective origin that is not the site's) it stays there.
 */
export function operationOrigin(op: { rest?: { host?: string } }, siteOrigin: string, origin: string): string {
  const host = op.rest?.host;
  return host !== undefined && origin === siteOrigin.replace(/\/+$/, "") ? `https://${host.toLowerCase()}` : origin;
}

/** origin, referer and sec-fetch-*: they say which page sent a request, so the origin's values are never another host's (#263). */
export const originOnlyHeader = (name: string): boolean => /^(?:origin|referer|sec-fetch-[a-z-]+)$/i.test(name);

/** What is wrong with the Operations' rest.host and rest.sends (#263); the host and header names are printed as written. */
export function restHostProblems(origin: unknown, operations: readonly { name: unknown; rest?: { host?: unknown; sends?: unknown } }[]): string[] {
  const out: string[] = [];
  for (const op of operations) {
    if (typeof op.rest !== "object" || op.rest === null) continue;
    const name = String(op.name);
    const { host, sends } = op.rest;
    if (sends !== undefined) {
      if (host === undefined) out.push(`${name}: rest.sends is only for an Operation with rest.host: on the origin the Session's headers and site.headers always go`);
      else if (
        typeof sends !== "object" ||
        sends === null ||
        Array.isArray(sends) ||
        !Object.entries(sends).every(([k, v]) =>
          k === "siteHeaders" ? Array.isArray(v) && v.every((h) => typeof h === "string" && h !== "") : (k === "authorization" || k === "cookie") && v === true,
        )
      ) {
        out.push(`${name}: rest.sends must be { authorization?: true, cookie?: true, siteHeaders?: string[] }`);
      } else {
        for (const h of (sends as { siteHeaders?: string[] }).siteHeaders ?? []) {
          if (originOnlyHeader(h)) out.push(`${name}: rest.sends.siteHeaders names ${h}: origin, referer and sec-fetch-* say which page sent a request, so the origin's values never go to rest.host`);
        }
      }
    }
    if (host === undefined) continue;
    if (typeof host !== "string" || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(host)) {
      out.push(`${name}: rest.host must be a host name such as api.example.com, without a scheme, port or path`);
      continue;
    }
    if (typeof origin !== "string" || !URL.canParse(origin)) {
      out.push(`${name}: rest.host needs site.origin (an http(s) URL) to check it against`);
      continue;
    }
    const domain = siteDomain(origin);
    if (host.toLowerCase() === new URL(origin).hostname) out.push(`${name}: rest.host ${host} is the origin's own host: leave rest.host out`);
    else if (!onSiteDomain(domain, host)) {
      out.push(`${name}: rest.host ${host} is not on the site's domain ${domain}: an API on another domain is a CLI skill of its own (site-cli-creator's reference/contracts.md, API on another host)`);
    }
  }
  return out;
}
