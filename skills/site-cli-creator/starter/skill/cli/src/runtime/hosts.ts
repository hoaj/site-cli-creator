// Host names: which belong to the site, and how a login host entry is read. Imports nothing, so site.ts and never.ts both use it.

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
