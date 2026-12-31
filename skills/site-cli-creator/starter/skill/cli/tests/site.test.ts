// site.ts helpers: config problems, the test-only origin override, login hosts, JWT claims.
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { defineOperation } from "../src/runtime/operation";
import { chromeMissing, loginTimeoutMs, siteCookie } from "../src/runtime/login";
import { decodeJwt, effectiveOrigin, isLoginHost, isRedirectHost, rebase, refreshGrant, siteProblems, tokenMatches } from "../src/runtime/site";
import { loginSite, makeSite } from "./helpers";

describe("siteProblems", () => {
  test("siteProblems refuses a rest.host off the site's domain, and a malformed one (#263)", () => {
    const op = (rest: Record<string, unknown>) => defineOperation({ name: "GET /api/items", effect: "read", rest: { method: "GET", path: "/api/items", ...rest } as any, variables: z.object({}), response: z.unknown() });
    const problems = (rest: Record<string, unknown>) => siteProblems(makeSite(), [op(rest)]);
    expect(problems({ host: "api.shop.example.test", sends: { authorization: true, cookie: true, siteHeaders: ["x-requested-with"] } })).toEqual([]);
    const www = makeSite({ origin: "https://www.shop.example.test" });
    expect(siteProblems(www, [op({ host: "api.shop.example.test" })])).toEqual([]);
    expect(siteProblems(www, [op({ host: "shop.example.test" })])).toEqual([]);
    expect(problems({ host: "api.other.test" })).toEqual([
      "GET /api/items: rest.host api.other.test is not on the site's domain shop.example.test: an API on another domain is a CLI skill of its own (site-cli-creator's reference/contracts.md, API on another host)",
    ]);
    expect(problems({ host: "shop.example.test" })).toEqual(["GET /api/items: rest.host shop.example.test is the origin's own host: leave rest.host out"]);
    for (const host of ["https://api.shop.example.test", "api.shop.example.test:8443", "api.shop.example.test/x", "", 42]) {
      expect(problems({ host }), String(host)).toEqual(["GET /api/items: rest.host must be a host name such as api.example.com, without a scheme, port or path"]);
    }
    expect(problems({ sends: { authorization: true } })).toEqual(["GET /api/items: rest.sends is only for an Operation with rest.host: on the origin the Session's headers and site.headers always go"]);
    for (const sends of [{ authorization: "yes" }, { cookie: "yes" }, { siteHeaders: true }, { siteHeaders: [""] }, { other: true }]) {
      expect(problems({ host: "api.shop.example.test", sends })).toEqual(["GET /api/items: rest.sends must be { authorization?: true, cookie?: true, siteHeaders?: string[] }"]);
    }
    expect(problems({ host: "api.shop.example.test", sends: { siteHeaders: ["x-requested-with", "Sec-Fetch-Site"] } })).toEqual([
      "GET /api/items: rest.sends.siteHeaders names Sec-Fetch-Site: origin, referer and sec-fetch-* say which page sent a request, so the origin's values never go to rest.host",
    ]);
    expect(siteProblems(makeSite())).toEqual([]);
  });

  test("a filled-in site has none", () => {
    expect(siteProblems(makeSite())).toEqual([]);
    expect(siteProblems(loginSite())).toEqual([]);
  });

  test("headers must be a map of header names to string values; cookie and authorization belong to the session (#111)", () => {
    expect(siteProblems(makeSite({ headers: { "x-requested-with": "XMLHttpRequest", referer: "https://shop.example.test/" } }))).toEqual([]);
    expect(siteProblems(makeSite({ headers: { "x-a": 1 as any } }))[0]).toContain("headers");
    expect(siteProblems(makeSite({ headers: { "bad name": "v" } }))[0]).toContain("headers");
    expect(siteProblems(makeSite({ headers: { Cookie: "a=1" } }))[0]).toContain("cookie");
    expect(siteProblems(makeSite({ headers: { authorization: "Bearer x" } }))[0]).toContain("authorization");
    // A value fetch would refuse, or the same header twice in another case, is a config error, not a crash on the first request (review).
    expect(siteProblems(makeSite({ headers: { referer: "https://x.test/\n" } }))[0]).toContain("headers");
    expect(siteProblems(makeSite({ headers: { referer: "https://x.test/\u2603" } }))[0]).toContain("headers");
    expect(siteProblems(makeSite({ headers: { Referer: "a", referer: "b" } }))[0]).toContain("twice");
    // What describes a body or a hop, or fetch controls itself, is not a site header (review).
    // A Headers or a Map has no own entries: it would be ignored without a word (review 3).
    expect(siteProblems(makeSite({ headers: new Headers({ referer: "x" }) as any }))[0]).toContain("headers");
    expect(siteProblems(makeSite({ headers: new Map([["referer", "x"]]) as any }))[0]).toContain("headers");
    for (const name of ["content-type", "Content-Length", "content-language", "content-location", "host", "proxy-authorization", "transfer-encoding", "connection"]) {
      expect(siteProblems(makeSite({ headers: { [name]: "x" } }))[0], name).toContain(name.toLowerCase());
    }
  });

  test("redirectHosts must be a RegExp (#238)", () => {
    expect(siteProblems(makeSite({ redirectHosts: /shop\.example\.dk/ }))).toEqual([]);
    expect(siteProblems(makeSite({ redirectHosts: "shop.example.dk" as any }))[0]).toContain("redirectHosts");
    // The whole host name, https only; a g or y flag does not make test() skip matches.
    const sticky = makeSite({ redirectHosts: /shop\.example\.dk|www\.shop\.example\.se/gy });
    for (let i = 0; i < 2; i++) expect(isRedirectHost(sticky, new URL("https://shop.example.dk/x"))).toBe(true);
    for (const url of ["http://shop.example.dk/x", "https://shop.example.dk.elsewhere.test/x", "https://www.shop.example.dk/x", "https://shop.example.se/x"]) {
      expect(isRedirectHost(sticky, new URL(url)), url).toBe(false);
    }
  });

  test("site, when set, must be an http(s) URL (#308)", () => {
    expect(siteProblems(makeSite({ site: "https://www.shop.example" }))).toEqual([]);
    for (const site of ["www.shop.example", "ftp://shop.example", "", "Shop"]) {
      expect(siteProblems(makeSite({ site })), JSON.stringify(site)).toContain("site must be an http(s) URL");
    }
  });

  // add-skill replaces the placeholders in this file too; then the unfilled case can't be built here.
  const starterCopy = ("__AUTH__" as string).startsWith("__");
  test.skipIf(!starterCopy)("unfilled placeholders are reported", () => {
    expect(siteProblems(makeSite({ auth: "__AUTH__" as any, origin: "__ORIGIN__" }))).toEqual([
      'auth must be "login" or "none"',
      "origin must be an http(s) URL",
    ]);
  });

  test("a login skill without a login block and a bad readOnlyRequests are reported", () => {
    expect(siteProblems(makeSite({ auth: "login" }))).toEqual(['auth "login" needs a login block']);
    expect(siteProblems(makeSite({ readOnlyRequests: ["/api/token", /\/post-login$/] }))).toEqual([]);
    expect(siteProblems(makeSite({ readOnlyRequests: [""] }))).toEqual(["readOnlyRequests must be a list of non-empty URL path substrings or RegExps"]);
    expect(siteProblems(makeSite({ readOnlyRequests: "/api/token" as any }))).toHaveLength(1);
  });

  test("transport is fetch or browser; browserWindow only with transport browser (#93)", () => {
    expect(siteProblems(makeSite({ transport: "fetch" }))).toEqual([]);
    expect(siteProblems(makeSite({ transport: "browser", browserWindow: true }))).toEqual([]);
    expect(siteProblems(makeSite({ transport: "curl" as any }))).toEqual(['transport must be "fetch" or "browser"']);
    expect(siteProblems(makeSite({ browserWindow: true }))).toEqual(['browserWindow needs transport "browser"']);
  });

  test("login.refresh needs renew, and keep when it names a request to keep from (#94)", () => {
    const renew = async () => null;
    const withRefresh = (refresh: any) => siteProblems(loginSite({ login: { ...loginSite().login!, refresh } }));
    expect(withRefresh({ renew })).toEqual([]);
    expect(withRefresh({ from: "/oauth/token", keep: () => ({}), renew })).toEqual([]);
    expect(withRefresh({ from: "/oauth/token" })).toEqual(["login.refresh needs a renew function", "login.refresh.from needs a keep function"]);
    expect(withRefresh({ from: "", keep: () => ({}), renew })).toEqual(["login.refresh.from must be a non-empty URL path substring or a RegExp"]);
    expect(withRefresh({ from: /\/oauth\/token/g, keep: () => ({}), renew })).toEqual(["login.refresh.from must be a RegExp without the g or y flag (its test() would skip matches)"]);
  });

  test("login.sessionProbe must be a path on the origin, so the session never goes to another host", () => {
    const probe = (sessionProbe: string) => siteProblems(loginSite({ login: { ...loginSite().login!, sessionProbe } }));
    expect(probe("/api/me")).toEqual([]);
    for (const bad of ["api/me", "https://other.example.test/api/me", "//other.example.test/api/me", ""]) {
      expect(probe(bad)).toEqual(["login.sessionProbe must be a path on the origin, starting with a single /"]);
    }
  });
});

describe("login timeout", () => {
  const site = loginSite();
  const withTimeout = { ...site, login: { ...site.login!, timeoutMs: 120_000 } };
  const noTimeout = { ...site, login: { ...site.login!, timeoutMs: undefined } };

  test("headed sign-in waits site.login.timeoutMs (10 min by default); the headless refresh at most 30 s", () => {
    expect(loginTimeoutMs(withTimeout, false, {})).toBe(120_000);
    expect(loginTimeoutMs(noTimeout, false, {})).toBe(600_000);
    expect(loginTimeoutMs(withTimeout, true, {})).toBe(30_000);
    expect(loginTimeoutMs(noTimeout, true, {})).toBe(30_000);
  });

  test("SITE_CLI_LOGIN_TIMEOUT_MS replaces it only with SITE_CLI_TEST=1", () => {
    expect(loginTimeoutMs(withTimeout, false, { SITE_CLI_LOGIN_TIMEOUT_MS: "2000" })).toBe(120_000);
    expect(loginTimeoutMs(withTimeout, false, { SITE_CLI_TEST: "1", SITE_CLI_LOGIN_TIMEOUT_MS: "2000" })).toBe(2_000);
    expect(loginTimeoutMs(withTimeout, true, { SITE_CLI_TEST: "1", SITE_CLI_LOGIN_TIMEOUT_MS: "2000" })).toBe(2_000);
    expect(loginTimeoutMs(withTimeout, false, { SITE_CLI_TEST: "1", SITE_CLI_LOGIN_TIMEOUT_MS: "soon" })).toBe(120_000);
  });
});

describe("origin override", () => {
  const site = makeSite({ origin: "https://shop.example.test/" });

  test("SITE_CLI_ORIGIN applies only with SITE_CLI_TEST=1; trailing slashes are dropped", () => {
    expect(effectiveOrigin(site, {})).toBe("https://shop.example.test");
    expect(effectiveOrigin(site, { SITE_CLI_ORIGIN: "http://127.0.0.1:9" })).toBe("https://shop.example.test");
    expect(effectiveOrigin(site, { SITE_CLI_TEST: "1", SITE_CLI_ORIGIN: "http://127.0.0.1:9/" })).toBe("http://127.0.0.1:9");
  });

  test("rebase moves URLs under the site origin only", () => {
    const env = { SITE_CLI_TEST: "1", SITE_CLI_ORIGIN: "http://127.0.0.1:9" };
    expect(rebase("https://shop.example.test/account?x=1", site, env)).toBe("http://127.0.0.1:9/account?x=1");
    expect(rebase("https://shop.example.test", site, env)).toBe("http://127.0.0.1:9");
    expect(rebase("https://shop.example.testing/account", site, env)).toBe("https://shop.example.testing/account");
    expect(rebase("https://login.example.test/", site, env)).toBe("https://login.example.test/");
  });
});

test("login hosts match the host, the host with port, and subdomains", () => {
  const site = loginSite({ login: { startUrl: "https://shop.example.test/", hosts: ["login.example.test", "127.0.0.1:4000"], tokenRequest: "/api/" } });
  expect(isLoginHost(site, "https://login.example.test/authorize")).toBe(true);
  expect(isLoginHost(site, "https://eu.login.example.test/x")).toBe(true);
  expect(isLoginHost(site, "http://127.0.0.1:4000/login")).toBe(true);
  expect(isLoginHost(site, "https://notlogin.example.test/")).toBe(false);
  expect(isLoginHost(site, "not a url")).toBe(false);
  expect(isLoginHost(makeSite(), "https://login.example.test/")).toBe(false);
});

test("tokenRequest is a substring or a RegExp", () => {
  expect(tokenMatches("/api/", "https://x.test/api/me")).toBe(true);
  expect(tokenMatches("/api/", "https://x.test/graphql")).toBe(false);
  expect(tokenMatches(/\/graphql$/, "https://x.test/graphql")).toBe(true);
});

test("refreshGrant: a non-GET to login.refresh.from whose body is a refresh grant; not a code exchange, a token mint, a GET or GraphQL (#100)", () => {
  const refresh = { from: "/oauth/token", keep: () => ({}), renew: async () => null };
  const s = loginSite({ login: { ...loginSite().login!, refresh } });
  const u = `${s.origin}/oauth/token`;
  expect(refreshGrant(s, "POST", u, { grant_type: "refresh_token", refresh_token: "x" })).toBe(true);
  expect(refreshGrant(s, "POST", u, { refresh_token: "x" })).toBe(true);
  expect(refreshGrant(s, "POST", u, { refreshToken: "x" })).toBe(true);
  // A login host still matches `from`.
  expect(refreshGrant(s, "POST", "https://login.example.test/oauth/token", { grant_type: "refresh_token" })).toBe(true);
  // A token mint ({ client_id }, reference/contracts.md) or a code exchange starts a new token family.
  expect(refreshGrant(s, "POST", u, { client_id: "c" })).toBe(false);
  expect(refreshGrant(s, "POST", u, { grant_type: "authorization_code", code: "x" })).toBe(false);
  for (const body of [{}, "x", undefined, ["refresh_token"]]) expect(refreshGrant(s, "POST", u, body)).toBe(false);
  expect(refreshGrant(s, "GET", u, { grant_type: "refresh_token" })).toBe(false);
  expect(refreshGrant(s, "POST", `${s.origin}/api/orders`, { grant_type: "refresh_token" })).toBe(false);
  expect(refreshGrant(loginSite(), "POST", u, { grant_type: "refresh_token" })).toBe(false);
  expect(refreshGrant(makeSite(), "POST", u, { grant_type: "refresh_token" })).toBe(false);
  // Only top-level fields count: a GraphQL request is judged by its documents.
  const graphql = loginSite({ login: { ...loginSite().login!, refresh: { ...refresh, from: "/graphql" } } });
  expect(refreshGrant(graphql, "POST", `${s.origin}/graphql`, { query: "mutation R { refreshToken }", variables: { refreshToken: "x" } })).toBe(false);
});

test("decodeJwt reads the claims of a bearer token (base64url, no padding)", () => {
  const claims = { sub: "C-9", name: "ø~?>" };
  const token = `Bearer h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
  expect(decodeJwt(token)).toEqual(claims);
  expect(() => decodeJwt("opaque-token")).toThrow("not a JWT");
});

test("missing Chrome: session for a login skill, input for auth none (check --writes)", () => {
  const env = { SITE_CLI_CHROME: "/nowhere/chrome" };
  expect(chromeMissing(loginSite(), env)!.kind).toBe("session");
  const none = chromeMissing(makeSite(), env)!;
  expect(none.kind).toBe("input");
  expect(none.message).toContain("/nowhere/chrome");
  expect(chromeMissing(makeSite(), { SITE_CLI_CHROME: process.execPath })).toBeNull();
});

test("login --from-profile carries over the cookies of every host the site uses: its domain's hosts, login hosts and their subdomains, parent domains (review)", () => {
  const site = loginSite({ origin: "https://www.example.test", login: { startUrl: "https://www.example.test/", hosts: ["login.idp.test", "127.0.0.1:4000"], tokenRequest: "/api/" } });
  for (const domain of ["www.example.test", ".example.test", "example.test", "api.example.test", ".api.example.test", "login.idp.test", ".idp.test", "eu.login.idp.test", "127.0.0.1"]) {
    expect(siteCookie(site, domain, {}), domain).toBe(true);
  }
  for (const domain of ["evil.test", "notexample.test", "example.test.evil.com", "other.idp.test"]) {
    expect(siteCookie(site, domain, {}), domain).toBe(false);
  }
});
