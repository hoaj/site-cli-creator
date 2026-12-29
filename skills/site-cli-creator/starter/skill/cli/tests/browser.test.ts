// Real Chrome against a local site: sign-in capture and check --writes interception.
// Skipped where Google Chrome is not installed (or SITE_CLI_SKIP_BROWSER=1).
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { chromeWriteChecker } from "../src/runtime/check";
import { Failure, type DriftEntry } from "../src/runtime/envelope";
import { chromeLaunchOptions, findChrome } from "../src/runtime/chrome";
import { pageRequest } from "../src/runtime/chrome-context";
import { chromeLogin } from "../src/runtime/login";
import { defineOperation } from "../src/runtime/operation";
import { selftest } from "../src/runtime/selftest";
import { SIGN_IN_WALL } from "../src/runtime/site";
import { profileDir } from "../src/runtime/session";
import { makeSite, proxySignIn, tempHome, testProxy, testSocks } from "./helpers";

const skip = !findChrome().path || process.env.SITE_CLI_SKIP_BROWSER === "1";
const home = tempHome();
const received: string[] = [];
/** The GraphQL documents the site received, by operationName or "?" . */
const graphqlReceived: string[] = [];

const page = (script: string) =>
  new Response(`<!doctype html><html><body><button id="save">Save</button><script>${script}</script></body></html>`, {
    headers: { "content-type": "text/html", "set-cookie": "sid=abc; Path=/" },
  });

const loginHost = Bun.serve({ port: 0, fetch: () => new Response("<form>sign in</form>", { headers: { "content-type": "text/html" } }) });
/** A hosted search API on another host, which the site's /events page asks with a key its script holds (#103). */
const apiHost = Bun.serve({
  port: 0,
  fetch(req) {
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, x-key", "access-control-allow-methods": "POST" };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    return Response.json({ hits: [] }, { headers: cors });
  },
});
/**
 * A sign-in provider on its own host (a login host): its sign-in page posts the password to itself and to the same server
 * by another host name (127.0.0.1, which is no login host), then goes to the site's /account whatever that answered (#222, review).
 */
const providerReceived: string[] = [];
const provider = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST" };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    providerReceived.push(`${req.method} ${url.host}${url.pathname}`);
    if (url.pathname === "/u/login")
      return page(`fetch("/u/login/password", { method: "POST", body: "{}" })
        .then((r) => r.ok && fetch("http://127.0.0.1:" + location.port + "/u/login/password", { method: "POST", body: "{}" }).catch(() => null))
        .then(() => (location.href = new URLSearchParams(location.search).get("to")));`);
    return Response.json({ ok: true }, { headers: cors });
  },
});
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    received.push(`${req.method} ${url.pathname}`);
    if (url.pathname === "/account")
      return page(`fetch("/graphql", { method: "POST", headers: { authorization: "Bearer tok-1", "content-type": "application/json" }, body: JSON.stringify({ operationName: "me", query: "query me { me { id } }" }) });`);
    if (url.pathname === "/logged-out") return Response.redirect(`${loginHost.url.origin}/login`, 302);
    // An OAuth-style sign-in: the page trades for tokens (a refresh token among them), then calls the API.
    if (url.pathname === "/account-refresh")
      return page(`fetch("/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "authorization_code", client_id: "c-1" }) })
        .then((r) => r.json())
        .then((t) => fetch("/graphql", { method: "POST", headers: { authorization: "Bearer " + t.access_token, "content-type": "application/json" }, body: JSON.stringify({ operationName: "me", query: "query me { me { id } }" }) }));`);
    // A second token call (an introspection) after the exchange: its answer carries no refresh token.
    if (url.pathname === "/account-refresh-twice")
      return page(`fetch("/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: "c-1" }) })
        .then((r) => r.json())
        .then((t) => fetch("/oauth/token/introspect", { method: "POST" }).then(() => t))
        .then((t) => fetch("/graphql", { method: "POST", headers: { authorization: "Bearer " + t.access_token, "content-type": "application/json" }, body: JSON.stringify({ operationName: "me", query: "query me { me { id } }" }) }));`);
    if (url.pathname === "/oauth/token/introspect") return Response.json({ active: true });
    // The code exchange as /account-refresh does, then a refresh grant whose answer is still out when the sign-in ends (#100).
    if (url.pathname === "/account-slow-exchange")
      return page(`fetch("/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "authorization_code", client_id: "c-1" }) })
        .then((r) => r.json())
        .then((t) => {
          fetch("/oauth/token?slow=1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: "rt-1" }) }).catch(() => {});
          return fetch("/graphql", { method: "POST", headers: { authorization: "Bearer " + t.access_token, "content-type": "application/json" }, body: JSON.stringify({ operationName: "me", query: "query me { me { id } }" }) });
        });`);
    // A refresh grant the site refuses (or site.never aborts), then the API call with a token the page already held (#100, #222).
    if (url.pathname === "/account-refused-exchange")
      return page(`fetch("/oauth/token?refuse=1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: "rt-0" }) })
        .catch(() => {})
        .then(() => fetch("/graphql", { method: "POST", headers: { authorization: "Bearer tok-1", "content-type": "application/json" }, body: JSON.stringify({ operationName: "me", query: "query me { me { id } }" }) }));`);
    if (url.pathname === "/oauth/token" && url.searchParams.has("refuse")) return Response.json({ error: "invalid_grant" }, { status: 400 });
    if (url.pathname === "/oauth/token" && url.searchParams.has("slow")) await Bun.sleep(8_000);
    if (url.pathname === "/oauth/token") return Response.json({ access_token: "tok-1", refresh_token: "rt-1", expires_in: 300, name: "Kim Secret" });
    // The page renews its sign-in (a refresh grant, or ?grant= another grant) before the button appears (#100).
    // ?onfail=<url>: a failed refresh sends the user to that sign-in page, as an OAuth SPA library does.
    if (url.pathname === "/token-orders")
      return page(`
        const save = document.getElementById("save");
        const query = new URLSearchParams(location.search);
        save.hidden = true;
        fetch("/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: query.get("grant") ?? "refresh_token" }) })
          .then((r) => { if (r.ok) save.hidden = false; }).catch(() => { if (query.get("onfail")) location.assign(query.get("onfail")); });
        save.onclick = () => fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "New" }) }).catch(() => {});`);
    if (url.pathname === "/orders")
      return page(`
        document.getElementById("save").onclick = async () => {
          await fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationName: "orderPage", query: "query orderPage { x }" }) });
          fetch("/api/track", { method: "POST", body: "{}" }).catch(() => {});
          const body = location.hash === "#changed" ? { title: "New" } : { name: "New" };
          fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
        };`);
    // Data loads through a persisted GraphQL query (no query text): the button appears only once it answers.
    if (url.pathname === "/loaded-orders")
      return page(`
        const save = document.getElementById("save");
        save.hidden = true;
        fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationName: "orderList", extensions: { persistedQuery: { sha256Hash: "h" } } }) })
          .then((r) => r.json()).then((j) => { if (j.data) save.hidden = false; });
        save.onclick = () => fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "New" }) }).catch(() => {});`);
    // The page refreshes its token and runs a post-login step (read-only POSTs) before the button appears.
    if (url.pathname === "/refresh-orders")
      return page(`
        const save = document.getElementById("save");
        save.hidden = true;
        fetch("/api/track", { method: "POST", body: "{}" }).catch(() => {});
        Promise.all([
          fetch("/api/token", { method: "POST" }).then((r) => r.json()),
          fetch("/api/session/post-login", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.json()),
        ]).then(() => { save.hidden = false; });
        save.onclick = () => fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "New" }) }).catch(() => {});`);
    // A service worker that answers every fetch itself: its requests must be intercepted too.
    if (url.pathname === "/sw.js")
      return new Response(
        `self.addEventListener("install", (e) => self.skipWaiting());
         self.addEventListener("activate", (e) => e.waitUntil(clients.claim()));
         self.addEventListener("fetch", (e) => e.respondWith(fetch(e.request)));`,
        { headers: { "content-type": "text/javascript" } },
      );
    if (url.pathname === "/sw-orders")
      return page(`
        const ready = () => (window.swReady = true);
        navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready)
          .then(() => (navigator.serviceWorker.controller ? ready() : navigator.serviceWorker.addEventListener("controllerchange", ready)));
        document.getElementById("save").onclick = () => fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "New" }) }).catch(() => {});`);
    // A Save that first sends requests site.never forbids (#101), then the write.
    if (url.pathname === "/never-orders")
      return page(`
        document.getElementById("save").onclick = async () => {
          await fetch("/api/order/place", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
          await fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationName: "PlaceOrder", query: "query PlaceOrder { x }" }) }).catch(() => {});
          fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "New" }) }).catch(() => {});
        };`);
    // A Save that sends the write only after a request site.never forbids answers.
    if (url.pathname === "/never-gate")
      return page(`
        document.getElementById("save").onclick = () =>
          fetch("/api/order/place", { method: "POST", body: "{}" })
            .then(() => fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "New" }) }))
            .catch(() => {});`);
    // A form post (fetch with URLSearchParams sends application/x-www-form-urlencoded).
    if (url.pathname === "/form-orders")
      return page(`
        document.getElementById("save").onclick = () => fetch("/api/orders/5", { method: "PATCH", body: new URLSearchParams({ name: "New" }) }).catch(() => {});`);
    // Before the write, the page sends mutations a first-definition test misses: a fragment first,
    // a query first with operationName selecting the mutation, and a persisted mutation (hash only).
    if (url.pathname === "/sneaky-orders")
      return page(`
        const gql = (body) => fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
        document.getElementById("save").onclick = async () => {
          await gql({ operationName: "fragFirst", query: "fragment F on Order { id }\\nmutation fragFirst { cancelOrder { ...F } }" });
          await gql({ operationName: "selected", query: "query other { x }\\nmutation selected { cancelOrder { id } }" });
          await gql({ operationName: "hashOnly", extensions: { persistedQuery: { sha256Hash: "h" } } });
          await gql({ operationName: "plainQuery", query: "fragment F on Order { id }\\nquery plainQuery { order { ...F } }" });
          fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "New" }) }).catch(() => {});
        };`);
    // The site's own sign-in page (login.paths) and a sign-in form served in place (login.signedOutSelector) (#107).
    // ?forward=1: a signed-in session only passes through on its way to /orders.
    if (url.pathname === "/login")
      return new Response(`<!doctype html><html><body><form id="signin"></form>${url.searchParams.has("forward") ? `<script>setTimeout(() => (location.href = "/orders"), 600)</script>` : ""}</body></html>`, { headers: { "content-type": "text/html" } });
    // A shell page whose scripts mount the sign-in form a moment after load.
    if (url.pathname === "/contains") return new Response(`<!doctype html><html><body><form id="f">Sign in</form></body></html>`, { headers: { "content-type": "text/html" } });
    if (url.pathname === "/shell")
      return new Response(`<!doctype html><html><body><div id="app"></div><script>setTimeout(() => { document.getElementById("app").innerHTML = '<form id="signin"></form>'; }, 800)</script></body></html>`, { headers: { "content-type": "text/html" } });
    if (url.pathname === "/expired") return Response.redirect(`${url.origin}/login`, 302);
    if (url.pathname === "/form-expired") return new Response(`<!doctype html><html><body><form id="signin"></form></body></html>`, { headers: { "content-type": "text/html" } });
    // A valid session that only passes through the sign-in page: it is on it a moment, then goes on to the account.
    if (url.pathname === "/passthrough") return new Response(`<!doctype html><html><body><form id="signin"></form><script>setTimeout(() => (location.href = "/account"), 1200)</script></body></html>`, { headers: { "content-type": "text/html" } });
    if (url.pathname === "/events")
      return page(`fetch("${apiHost.url.origin}/1/indexes/events/query", { method: "POST", headers: { "x-key": "k-1", "content-type": "application/json" }, body: JSON.stringify({ query: "" }) });`);
    if (url.pathname === "/walled") return new Response("<!doctype html><title>Just a moment...</title>", { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } });
    // A page that loads slowly and sends the API request a while after it loaded (review).
    if (url.pathname === "/slow-events") {
      await Bun.sleep(1_200);
      return page(`setTimeout(() => fetch("${apiHost.url.origin}/1/indexes/events/query", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), 1200);`);
    }
    // Requests site.never forbids, sent by a page itself (?do=post), through a redirect of its fetch (?do=hop), or as its own redirect (/to-place) (review).
    if (url.pathname === "/hop-place" || url.pathname === "/to-place") return Response.redirect(`${url.origin}/api/order/place`, 302);
    if (url.pathname === "/never-events")
      return page(url.searchParams.get("do") === "hop"
        ? `fetch("/hop-place").catch(() => {});`
        : `fetch("/api/order/place", { method: "POST", body: "{}" }).catch(() => {}); setTimeout(() => fetch("${apiHost.url.origin}/1/indexes/events/query", { method: "POST", body: "{}" }), 300);`);
    // A sign-in page that sends a request site.never forbids twice, opens a window whose fetch is redirected to one, sends
    // one through a redirect of its own fetch, then signs in (#222).
    if (url.pathname === "/never-account")
      return page(`const place = () => fetch("/api/order/place", { method: "POST", body: "{}" }).catch(() => {});
        const popup = window.open("/never-popup");
        const hopped = () => new Promise((done) => { const t = setInterval(() => popup.hopped && (clearInterval(t), done()), 50); });
        place().then(place).then(hopped).then(() => fetch("/hop-place").catch(() => {}))
          .then(() => fetch("/graphql", { method: "POST", headers: { authorization: "Bearer tok-1", "content-type": "application/json" }, body: JSON.stringify({ operationName: "me", query: "query me { me { id } }" }) }));`);
    // A sign-in page that first sends a request site.never forbids which only shares login.tokenRequest's text (a GraphQL
    // mutation by name, or a REST path under the same prefix), then the request that signs in (#222, review).
    if (url.pathname === "/shared-token-account")
      return page(url.searchParams.get("kind") === "rest"
        ? `fetch("/api/order/place", { method: "POST", body: "{}" }).catch(() => {})
            .then(() => fetch("/api/me", { headers: { authorization: "Bearer tok-1" } }));`
        : `fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationName: "MarkSeen", query: "mutation MarkSeen { markSeen }" }) }).catch(() => {})
            .then(() => fetch("/graphql", { method: "POST", headers: { authorization: "Bearer tok-1", "content-type": "application/json" }, body: JSON.stringify({ operationName: "me", query: "query me { me { id } }" }) }));`);
    // A sign-in page that only sends a request site.never forbids which shares login.tokenRequest's text but carries no
    // authorization header, so it could never have signed in, and then stops: the sign-in ends without a session (#222, review).
    if (url.pathname === "/shared-token-only")
      return page(url.searchParams.get("kind") === "rest"
        ? `fetch("/api/order/place", { method: "POST", body: "{}" }).catch(() => {});`
        : `fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationName: "MarkSeen", query: "mutation MarkSeen { markSeen }" }) }).catch(() => {});`);
    if (url.pathname === "/never-popup") return page(`setTimeout(() => fetch("/hop-place").catch(() => {}).then(() => (window.hopped = true)), 300);`);
    // A Save that first reads through a GET that redirects to a request site.never forbids (review).
    if (url.pathname === "/hop-orders")
      return page(`
        document.getElementById("save").onclick = () => fetch("/hop-place").catch(() => {})
          .then(() => fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "New" }) })).catch(() => {});`);
    // A public page whose data call is redirected to the site's sign-in page, so its Save never appears (#217, review).
    if (url.pathname === "/walled-data")
      return page(`
        const save = document.getElementById("save");
        save.hidden = true;
        fetch("/walled-api").then((r) => r.json()).then(() => { save.hidden = false; }).catch(() => {});
        save.onclick = () => fetch("/api/orders/5", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "New" }) }).catch(() => {});`);
    if (url.pathname === "/walled-api") return Response.redirect(`${url.origin}/login`, 302);
    // A page whose avatar 302s an anonymous visitor to /login, as a header widget does on every load, and whose Save
    // the site renamed: the trigger's step waits in vain, whatever the avatar did (#217, review).
    if (url.pathname === "/avatar-renamed")
      return page(`
        const img = document.createElement("img");
        img.src = "/account/avatar";
        document.body.append(img);
        document.getElementById("save").id = "store";`);
    if (url.pathname === "/account/avatar") return Response.redirect(`${url.origin}/login`, 302);
    if (url.pathname === "/graphql") {
      if (req.method === "POST") graphqlReceived.push((await req.clone().json().catch(() => ({}))).operationName ?? "?");
      return Response.json({ data: { ok: true } });
    }
    return Response.json({ ok: true });
  },
});

afterAll(() => {
  server.stop(true);
  loginHost.stop(true);
  apiHost.stop(true);
  provider.stop(true);
  home.cleanup();
});

const site = () =>
  makeSite({
    origin: server.url.origin,
    auth: "login",
    needsChrome: true,
    login: { startUrl: `${server.url.origin}/account`, hosts: [loginHost.url.host], tokenRequest: "/graphql" },
  });

describe.skipIf(skip)("Chrome", () => {
  /** The write every check --writes test here is about, with its trigger. */
  const rename = (trigger: (p: any) => Promise<void>) =>
    defineOperation({
      name: "PATCH /api/orders/:orderId",
      effect: "write",
      rest: { method: "PATCH", path: "/api/orders/:orderId", body: (v) => ({ name: v.name }) },
      variables: z.object({ orderId: z.string(), name: z.string() }),
      response: z.object({ ok: z.boolean() }),
      trigger,
    });
  /** One write checked (it is its own only declared write), with the warnings about requests site.never forbids. */
  const checkWithWarnings = async (s: ReturnType<typeof makeSite>, op: ReturnType<typeof rename>) => {
    const warnings: string[] = [];
    const out = await chromeWriteChecker(s, { SITE_CLI_HOME: home.dir })([op], [], [op], (m) => warnings.push(m));
    return { out, warnings };
  };

  test("login captures the authorization header and cookies (SITE_CLI_TEST runs it headless)", async () => {
    const signedIn = await chromeLogin(site(), { headless: false, env: { SITE_CLI_TEST: "1", SITE_CLI_HOME: home.dir } });
    expect(signedIn).toEqual({ headers: { authorization: "Bearer tok-1", cookie: "sid=abc" } });
    expect(existsSync(profileDir(home.dir))).toBe(true);
  }, 60_000);

  test("login keeps what login.refresh.keep picks from the request login.refresh.from names and its JSON answer, nothing else (#94)", async () => {
    const s = site();
    s.login!.startUrl = `${server.url.origin}/account-refresh`;
    s.login!.refresh = {
      from: "/oauth/token",
      keep: ({ request, response }) => ({ clientId: String((request as any).client_id), token: String((response as any).refresh_token) }),
      renew: async () => null,
    };
    const signedIn = await chromeLogin(s, { headless: true, env: { SITE_CLI_HOME: home.dir } });
    expect(signedIn).toEqual({ headers: { authorization: "Bearer tok-1", cookie: "sid=abc" }, refresh: { clientId: "c-1", token: "rt-1" } });
  }, 60_000);

  test("a later matching response that keep picks nothing from does not wipe the kept record (review 3)", async () => {
    const s = site();
    s.login!.startUrl = `${server.url.origin}/account-refresh-twice`;
    s.login!.refresh = {
      from: "/oauth/token",
      keep: ({ response }): Record<string, string> => {
        const token = (response as any)?.refresh_token;
        return token ? { token: String(token) } : {};
      },
      renew: async () => null,
    };
    const signedIn = await chromeLogin(s, { headless: true, env: { SITE_CLI_HOME: home.dir } });
    expect(signedIn?.refresh).toEqual({ token: "rt-1" });
  }, 60_000);

  /** login.refresh as a site whose sign-in trades for a refresh token configures it: keep picks the token from the answer. */
  const keepToken = {
    from: "/oauth/token",
    keep: ({ response }: { response: unknown }): Record<string, string> => {
      const token = (response as any)?.refresh_token;
      return token ? { token: String(token) } : {};
    },
    renew: async () => null,
  };

  test("a sign-in whose refresh grant to login.refresh.from is still unanswered when it ends keeps no record (#100)", async () => {
    const s = site();
    s.login!.startUrl = `${server.url.origin}/account-slow-exchange`;
    s.login!.refresh = keepToken;
    const signedIn = await chromeLogin(s, { headless: true, env: { SITE_CLI_HOME: home.dir } });
    expect(signedIn).toEqual({ headers: { authorization: "Bearer tok-1", cookie: "sid=abc" }, exchanged: true });
  }, 60_000);

  test("a refresh grant to login.refresh.from answered with an error counts as an exchange: the old record is not kept (#100)", async () => {
    const s = site();
    s.login!.startUrl = `${server.url.origin}/account-refused-exchange`;
    s.login!.refresh = keepToken;
    const signedIn = await chromeLogin(s, { headless: true, env: { SITE_CLI_HOME: home.dir } });
    expect(signedIn).toEqual({ headers: { authorization: "Bearer tok-1", cookie: "sid=abc" }, exchanged: true });
  }, 60_000);

  test("login --from-profile writes no cookie into the CLI's own profile: nothing but session.json (review)", async () => {
    const source = tempHome();
    const fresh = tempHome();
    try {
      const { chromium } = await import("playwright-core");
      const seeded = await chromium.launchPersistentContext(source.dir, { ...chromeLaunchOptions(findChrome()), headless: true });
      await seeded.addCookies([{ name: "seeded_sid", value: "seeded-value", url: server.url.origin, expires: Math.floor(Date.now() / 1000) + 3600 }]);
      await seeded.close();
      const signedIn = await chromeLogin(site(), { headless: true, fromProfile: source.dir, env: { SITE_CLI_HOME: fresh.dir } });
      expect(signedIn?.headers.cookie).toContain("seeded_sid=seeded-value");
      const files = (dir: string): string[] =>
        existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)])) : [];
      const holding = files(profileDir(fresh.dir)).filter((f) => basename(f).startsWith("Cookies") && readFileSync(f).includes("seeded_sid"));
      expect(holding).toEqual([]);
    } finally {
      source.cleanup();
      fresh.cleanup();
    }
  }, 60_000);

  test("a sign-in, with --from-profile too, aborts every request site.never forbids, a redirect hop and a window it opens included, warns once per request and still signs in (#222)", async () => {
    const source = tempHome();
    try {
      const { chromium } = await import("playwright-core");
      const seeded = await chromium.launchPersistentContext(source.dir, { ...chromeLaunchOptions(findChrome()), headless: true });
      await seeded.addCookies([{ name: "seeded_sid", value: "seeded-value", url: server.url.origin, expires: Math.floor(Date.now() / 1000) + 3600 }]);
      await seeded.close();
      const s = makeSite({ ...site(), never: [{ path: "/api/order/place*", why: "Placing an order" }] });
      s.login!.startUrl = `${server.url.origin}/never-account`;
      for (const fromProfile of [undefined, source.dir]) {
        received.length = 0;
        const notes: string[] = [];
        const signedIn = await chromeLogin(s, { headless: true, fromProfile, note: (m) => notes.push(m), env: { SITE_CLI_HOME: home.dir } });
        expect(signedIn?.headers.authorization).toBe("Bearer tok-1");
        expect(received.filter((r) => r === "GET /hop-place")).toHaveLength(2);
        expect(received.filter((r) => r.endsWith("/api/order/place"))).toEqual([]);
        const host = server.url.host;
        expect(notes.filter((m) => m.includes("site.never"))).toEqual([
          `the sign-in window sent a request site.never forbids (POST ${host}/api/order/place, /api/order/place*: Placing an order); it was aborted and the sign-in goes on. If the sign-in stalls, the host may be a sign-in provider: add it to login.hosts.`,
          `the sign-in window sent a request site.never forbids (GET ${host}/api/order/place, /api/order/place*: Placing an order); it was aborted and the sign-in goes on. If the sign-in stalls, the host may be a sign-in provider: add it to login.hosts.`,
        ]);
      }
    } finally {
      source.cleanup();
    }
  }, 90_000);

  test("a sign-in applies site.never on every host but a login host: the login host's request goes through, another host's is aborted and named, and it signs in (#222, review)", async () => {
    const s = makeSite({ ...site(), never: [{ method: "POST", path: "/*/password*", why: "Changing the password" }] });
    s.login!.hosts = [provider.url.host];
    s.login!.startUrl = `${provider.url.origin}/u/login?to=${encodeURIComponent(`${server.url.origin}/account`)}`;
    s.login!.timeoutMs = 15_000;
    providerReceived.length = 0;
    received.length = 0;
    const notes: string[] = [];
    const signedIn = await chromeLogin(s, { headless: true, note: (m) => notes.push(m), env: { SITE_CLI_HOME: home.dir } });
    expect(providerReceived.filter((r) => r.startsWith("POST"))).toEqual([`POST ${provider.url.host}/u/login/password`]);
    expect(signedIn?.headers.authorization).toBe("Bearer tok-1");
    expect(notes.filter((m) => m.includes("site.never"))).toEqual([
      `the sign-in window sent a request site.never forbids (POST 127.0.0.1:${provider.port}/u/login/password, POST /*/password*: Changing the password); it was aborted and the sign-in goes on. If the sign-in stalls, the host may be a sign-in provider: add it to login.hosts.`,
    ]);
  }, 60_000);

  test("a site whose origin is an API host: site.never still holds on the host of its sign-in page, and it signs in (#222, review)", async () => {
    const s = makeSite({ ...site(), origin: `http://127.0.0.1:${apiHost.port}`, never: [{ path: "/api/order/place*", why: "Placing an order" }] });
    s.login!.startUrl = `${server.url.origin}/never-account`;
    received.length = 0;
    const notes: string[] = [];
    const signedIn = await chromeLogin(s, { headless: true, note: (m) => notes.push(m), env: { SITE_CLI_HOME: home.dir } });
    expect(signedIn?.headers.authorization).toBe("Bearer tok-1");
    expect(received.filter((r) => r.endsWith("/api/order/place"))).toEqual([]);
    expect(notes.filter((m) => m.includes("site.never")).length).toBeGreaterThan(0);
  }, 60_000);

  test("a site.never rule that only shares login.tokenRequest's text aborts that request, warns, and the sign-in goes on (#222, review)", async () => {
    const cases = [
      { kind: "graphql", tokenRequest: "/graphql", never: { graphql: "MarkSeen", why: "Marking a message seen" }, aborted: `POST ${server.url.host}/graphql, GraphQL MarkSeen` },
      { kind: "rest", tokenRequest: "/api/", never: { path: "/api/order/place*", why: "Placing an order" }, aborted: `POST ${server.url.host}/api/order/place, /api/order/place*` },
    ];
    for (const c of cases) {
      const s = makeSite({ ...site(), never: [c.never] });
      s.login!.startUrl = `${server.url.origin}/shared-token-account?kind=${c.kind}`;
      s.login!.tokenRequest = c.tokenRequest;
      graphqlReceived.length = 0;
      received.length = 0;
      const notes: string[] = [];
      const signedIn = await chromeLogin(s, { headless: true, note: (m) => notes.push(m), env: { SITE_CLI_HOME: home.dir } });
      expect(signedIn?.headers.authorization).toBe("Bearer tok-1");
      expect(graphqlReceived).not.toContain("MarkSeen");
      expect(received).not.toContain("POST /api/order/place");
      expect(notes.filter((m) => m.includes("site.never"))).toEqual([
        `the sign-in window sent a request site.never forbids (${c.aborted}: ${c.never.why}); it was aborted and the sign-in goes on. If the sign-in stalls, the host may be a sign-in provider: add it to login.hosts.`,
      ]);
    }
  }, 60_000);

  test("a site.never rule that forbids the request login.tokenRequest names: the sign-in that ends without a session fails with a Failure naming the conflict (#222, review)", async () => {
    const s = makeSite({ ...site(), never: [{ method: "POST", path: "/graphql", why: "Every GraphQL call" }] });
    const notes: string[] = [];
    const error = await chromeLogin(s, { headless: true, note: (m) => notes.push(m), env: { SITE_CLI_HOME: home.dir, SITE_CLI_TEST: "1", SITE_CLI_LOGIN_TIMEOUT_MS: "3000" } }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(notes.filter((m) => m.includes("site.never")).length).toBe(1);
    expect(error).toBeInstanceOf(Failure);
    expect((error as Failure).message).toBe(
      `site.never forbids POST ${server.url.host}/graphql (POST /graphql: Every GraphQL call), which login.tokenRequest needs: narrow the never rule.`,
    );
  }, 60_000);

  test("a site.never rule that forbids a request which only shares login.tokenRequest's text and carries no authorization header: a sign-in that ends without a session returns null, not the conflict (#222, review)", async () => {
    const cases = [
      { kind: "graphql", tokenRequest: "/graphql", never: { graphql: "MarkSeen", why: "Marking a message seen" } },
      { kind: "rest", tokenRequest: "/api/", never: { path: "/api/order/place*", why: "Placing an order" } },
    ];
    for (const c of cases) {
      const s = makeSite({ ...site(), never: [c.never] });
      s.login!.startUrl = `${server.url.origin}/shared-token-only?kind=${c.kind}`;
      s.login!.tokenRequest = c.tokenRequest;
      const notes: string[] = [];
      const signedIn = await chromeLogin(s, { headless: true, note: (m) => notes.push(m), env: { SITE_CLI_HOME: home.dir, SITE_CLI_TEST: "1", SITE_CLI_LOGIN_TIMEOUT_MS: "3000" } });
      expect([c.kind, signedIn]).toEqual([c.kind, null]);
      expect(notes.filter((m) => m.includes("site.never"))).toHaveLength(1);
    }
  }, 60_000);

  test("a refresh grant site.never aborts in the sign-in window is no exchange: the sign-in returns no exchanged flag (#222, review)", async () => {
    const s = makeSite({ ...site(), never: [{ method: "POST", path: "/oauth/token", why: "Renewing the token" }] });
    s.login!.startUrl = `${server.url.origin}/account-refused-exchange`;
    s.login!.refresh = keepToken;
    received.length = 0;
    const signedIn = await chromeLogin(s, { headless: true, note: () => {}, env: { SITE_CLI_HOME: home.dir } });
    expect(received).not.toContain("POST /oauth/token");
    expect(signedIn).toEqual({ headers: { authorization: "Bearer tok-1", cookie: "sid=abc" } });
  }, 60_000);

  test("headless refresh that lands on a login host returns null (logged out)", async () => {
    const s = site();
    s.login!.startUrl = `${server.url.origin}/logged-out`;
    expect(await chromeLogin(s, { headless: true, env: { SITE_CLI_HOME: home.dir } })).toBeNull();
  }, 60_000);

  describe("the site's own sign-in page (#107)", () => {
    const ownSite = () => {
      const s = site();
      s.login = { ...s.login!, hosts: [], paths: ["/login"], signedOutSelector: "form#signin" };
      return s;
    };

    test("a headless sign-in that lands on login.paths, or on a page with the form, ends within the grace period", async () => {
      for (const start of ["/expired", "/form-expired", "/shell"]) {
        const s = ownSite();
        s.login!.startUrl = `${server.url.origin}${start}`;
        const t0 = Date.now();
        expect(await chromeLogin(s, { headless: true, env: { SITE_CLI_HOME: home.dir } })).toBeNull();
        expect([start, Date.now() - t0 < 20_000]).toEqual([start, true]); // not the 30 s timeout
      }
    }, 90_000);

    test("one way to see a form: :contains() works in the headless sign-in, and check --writes waits for a form that mounts after the trigger threw (review 3)", async () => {
      const s = ownSite();
      s.login = { ...s.login!, paths: [], signedOutSelector: "form:contains(Sign in)", startUrl: `${server.url.origin}/contains` };
      expect(await chromeLogin(s, { headless: true, env: { SITE_CLI_HOME: home.dir } })).toBeNull();

      const op = rename(async (p) => {
        await p.goto("/shell");
        await p.waitForTimeout(500);
        throw new Error("the trigger gave up before the form mounted");
      });
      const err = await chromeWriteChecker(ownSite(), { SITE_CLI_HOME: home.dir })([op], []).catch((e) => e);
      expect(err?.kind).toBe("session");
    }, 90_000);

    test("a valid session that only passes through the sign-in page still signs in", async () => {
      const s = ownSite();
      s.login!.startUrl = `${server.url.origin}/passthrough`;
      const out = await chromeLogin(s, { headless: true, env: { SITE_CLI_HOME: home.dir } });
      expect(out?.headers.authorization).toBe("Bearer tok-1");
    }, 60_000);

    test("check --writes: a trigger that lands on login.paths or the form is kind session, not trigger Drift", async () => {
      for (const path of ["/expired", "/form-expired"]) {
        const op = rename(async (p) => {
          await p.goto(path);
          await p.click("#save", { timeout: 500 });
        });
        const checker = chromeWriteChecker(ownSite(), { SITE_CLI_HOME: home.dir });
        const err = await checker([op], []).catch((e) => e);
        expect([path, err?.kind]).toEqual([path, "session"]);
      }
    }, 90_000);
  });

  describe("a pass-through is not signed out (#107, review 2)", () => {
    test("check --writes: a trigger that passes through login.paths and then fails on a missing locator is trigger Drift", async () => {
      const s = site();
      s.login = { ...s.login!, hosts: [], paths: ["/login"] };
      const op = rename(async (p) => {
        await p.goto("/login?forward=1");
        await p.waitForURL("**/orders");
        await p.click("#gone", { timeout: 500 });
      });
      const out = await chromeWriteChecker(s, { SITE_CLI_HOME: home.dir })([op], []);
      const drift = out.get(op.name) as DriftEntry;
      expect(drift.fingerprint).toContain(":trigger:");
    }, 60_000);
  });

  test("check --writes on auth none: a trigger that lands on a signInWall path or shows its selector is blocked sign-in-wall, not trigger Drift; a pass-through is Drift (#217)", async () => {
    const env = { SITE_CLI_HOME: home.dir };
    const wall = (signInWall?: { paths?: string[]; selector?: string }) => makeSite({ origin: server.url.origin, ...(signInWall && { signInWall }) });
    const at = (path: string) =>
      rename(async (p) => {
        await p.goto(path);
        await p.click("#save", { timeout: 500 });
      });
    for (const [signInWall, path] of [[{ paths: ["/login"] }, "/expired"], [{ selector: "form#signin" }, "/form-expired"]] as const) {
      const err = await chromeWriteChecker(wall(signInWall as { paths?: string[]; selector?: string }), env)([at(path)], []).catch((e) => e);
      expect([path, err instanceof Failure, err?.kind, err?.details?.blocked]).toEqual([path, true, "network", SIGN_IN_WALL]);
      expect(err.message).toContain("even from Chrome");
    }
    // Without signInWall the same page is trigger Drift, and so is a page that only passes through the wall.
    expect(((await chromeWriteChecker(wall(), env)([at("/expired")], [])).get("PATCH /api/orders/:orderId") as DriftEntry).diff[0]!.code).toBe("TimeoutError");
    const through = rename(async (p) => {
      await p.goto("/login?forward=1");
      await p.waitForURL("**/orders");
      await p.click("#gone", { timeout: 500 });
    });
    expect(((await chromeWriteChecker(wall({ paths: ["/login"] }), env)([through], [])).get("PATCH /api/orders/:orderId") as DriftEntry).fingerprint).toContain(":trigger:");
  }, 90_000);

  test("check --writes on auth none: a signInWall path is read on the page's own origin, as pageRequest reads it, when the CLI's origin is an API on another host (#217, review)", async () => {
    const env = { SITE_CLI_HOME: home.dir };
    const op = rename(async (p) => {
      await p.goto(`${server.url.origin}/expired`);
      await p.click("#save", { timeout: 500 });
    });
    const err = await chromeWriteChecker(makeSite({ origin: apiHost.url.origin, signInWall: { paths: ["/login"] } }), env)([op], []).catch((e) => e);
    expect([err instanceof Failure, err?.kind, err?.details?.blocked]).toEqual([true, "network", SIGN_IN_WALL]);
  }, 60_000);

  /** The read Operation /walled-data loads its Save from: plain check would report it as blocked sign-in-wall. */
  const walledRead = defineOperation({
    name: "GET /walled-api",
    effect: "read",
    rest: { method: "GET", path: "/walled-api" },
    variables: z.object({}),
    response: z.object({ ok: z.boolean() }),
  });

  test("check --writes on auth none: a trigger whose page's read Operation is redirected to a signInWall path is blocked sign-in-wall, not trigger Drift (#217, review)", async () => {
    const env = { SITE_CLI_HOME: home.dir };
    const op = rename(async (p) => {
      await p.goto("/walled-data");
      await p.click("#save", { timeout: 1_000 });
    });
    const err = await chromeWriteChecker(makeSite({ origin: server.url.origin, signInWall: { paths: ["/login"] } }), env)([op], [walledRead]).catch((e) => e);
    expect([err instanceof Failure, err?.kind, err?.details?.blocked]).toEqual([true, "network", SIGN_IN_WALL]);
    // Without signInWall it is trigger Drift.
    expect(((await chromeWriteChecker(makeSite({ origin: server.url.origin }), env)([op], [walledRead])).get(op.name) as DriftEntry).diff[0]!.code).toBe("TimeoutError");
  }, 60_000);

  test("check --writes on auth none: a page request that is none of the skill's Operations redirected to a signInWall path leaves a trigger that fails trigger Drift (#217, review)", async () => {
    const env = { SITE_CLI_HOME: home.dir };
    const s = makeSite({ origin: server.url.origin, signInWall: { paths: ["/login"] } });
    // The avatar 302s to /login on every load; the Save the trigger waits for was renamed: that is the site's change.
    const op = rename(async (p) => {
      await p.goto("/avatar-renamed");
      await p.click("#save", { timeout: 1_000 });
    });
    expect(((await chromeWriteChecker(s, env)([op], [walledRead])).get(op.name) as DriftEntry).diff[0]!.code).toBe("TimeoutError");
  }, 60_000);

  test("check --writes intercepts the write, compares its shape and aborts every write", async () => {
    received.length = 0;
    const s = makeSite({ origin: server.url.origin });
    const ok = rename(async (p) => {
      await p.goto("/orders");
      await p.click("#save");
    });
    const changed = defineOperation({ ...ok, trigger: async (p) => { await p.goto("/orders#changed"); await p.click("#save"); } });
    const missing = defineOperation({ ...ok, trigger: async (p) => { await p.goto("/orders"); await p.click("#gone", { timeout: 500 }); } });
    const checker = chromeWriteChecker(s, { SITE_CLI_HOME: home.dir });

    expect((await checker([ok], [])).get(ok.name)).toBeNull();
    const drift = (await checker([changed], [])).get(ok.name) as DriftEntry;
    expect(drift.fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:request:name:invalid_type");
    expect(JSON.stringify(drift)).not.toContain("New");
    // The trigger Drift names the step that failed: the locator it waited for (Contract code, no user data).
    const gone = (await checker([missing], [])).get(ok.name) as DriftEntry;
    expect(gone.fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:trigger:locator('#gone'):TimeoutError");
    expect(gone.diff).toEqual([{ path: "locator('#gone')", code: "TimeoutError" }]);

    expect(received).toContain("POST /graphql");
    expect(received.filter((r) => r.startsWith("PATCH") || r === "POST /api/track")).toEqual([]);
  }, 90_000);

  test("check --writes lets declared reads through, so a page that loads through POST still renders", async () => {
    received.length = 0;
    const s = makeSite({ origin: server.url.origin });
    const orderList = defineOperation({
      name: "orderList",
      effect: "read",
      graphql: "query orderList { orderList { id } }",
      variables: z.object({}),
      response: z.object({ data: z.unknown() }),
    });
    const op = rename(async (p) => {
      await p.goto("/loaded-orders");
      await p.click("#save", { timeout: 3_000 });
    });
    const checker = chromeWriteChecker(s, { SITE_CLI_HOME: home.dir });
    expect((await checker([op], [orderList])).get(op.name)).toBeNull();
    expect(received).toContain("POST /graphql");
    // Without the read declared, the persisted query might write, so it is aborted and the page never renders.
    expect(((await checker([op], [])).get(op.name) as DriftEntry).fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:trigger:locator('#save'):TimeoutError");
    expect(received.filter((r) => r.startsWith("PATCH"))).toEqual([]);
  }, 90_000);

  test("check --writes lets the tokenRequest and readOnlyRequests through, and still aborts undeclared writes", async () => {
    received.length = 0;
    const login = { startUrl: `${server.url.origin}/account`, hosts: [loginHost.url.host], tokenRequest: "/api/token" };
    const op = rename(async (p) => {
      await p.goto("/refresh-orders");
      await p.click("#save", { timeout: 3_000 });
    });
    const env = { SITE_CLI_HOME: home.dir };
    const declared = makeSite({ origin: server.url.origin, auth: "login", needsChrome: true, login, readOnlyRequests: ["/api/session/post-login"] });
    expect((await chromeWriteChecker(declared, env)([op], [])).get(op.name)).toBeNull();
    expect(received).toContain("POST /api/token");
    expect(received).toContain("POST /api/session/post-login");
    expect(received.filter((r) => r.startsWith("PATCH") || r === "POST /api/track")).toEqual([]);

    // Without readOnlyRequests the post-login POST is aborted, the page never shows the button: trigger drift.
    received.length = 0;
    const undeclared = makeSite({ origin: server.url.origin, auth: "login", needsChrome: true, login });
    expect(((await chromeWriteChecker(undeclared, env)([op], [])).get(op.name) as DriftEntry).fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:trigger:locator('#save'):TimeoutError");
    expect(received).not.toContain("POST /api/session/post-login");
    expect(received.filter((r) => r.startsWith("PATCH") || r === "POST /api/track")).toEqual([]);
  }, 90_000);

  test("check --writes aborts the page's refresh grant on the CLI's own profile although readOnlyRequests lists it, and ends as session; a code exchange passes, and a seeded check lets it through (#100)", async () => {
    const env = { SITE_CLI_HOME: home.dir };
    const login = { startUrl: `${server.url.origin}/account`, hosts: [loginHost.url.host], tokenRequest: "/api/token", refresh: { from: "/oauth/token", keep: () => ({}), renew: async () => null } };
    const s = makeSite({ origin: server.url.origin, auth: "login", needsChrome: true, login, readOnlyRequests: ["/oauth/token"] });
    const on = (path: string) =>
      rename(async (p) => {
        await p.goto(path);
        await p.click("#save", { timeout: 3_000 });
      });
    received.length = 0;
    const refused = await chromeWriteChecker(s, env)([on("/token-orders")], []).catch((e) => e);
    expect(refused).toBeInstanceOf(Failure);
    expect(refused.kind).toBe("session");
    expect(refused.message).toContain("login.refresh.from");
    expect(refused.message).toContain("--from-profile");
    expect(received).not.toContain("POST /oauth/token");

    // Another grant (a code exchange) starts a new token family: it passes, and the write is checked.
    received.length = 0;
    expect((await chromeWriteChecker(s, env)([on("/token-orders?grant=authorization_code")], [])).get("PATCH /api/orders/:orderId")).toBeNull();
    expect(received).toContain("POST /oauth/token");

    // A trigger that fails with no refresh grant refused is trigger Drift, as ever.
    const missing = rename(async (p) => {
      await p.goto("/orders");
      await p.click("#missing", { timeout: 1_000 });
    });
    expect(((await chromeWriteChecker(s, env)([missing], [])).get(missing.name) as DriftEntry).diff[0]!.code).toBe("TimeoutError");

    // Seeded from another profile (login --from-profile), the CLI's record is a family of its own: the refresh passes.
    const source = tempHome();
    try {
      received.length = 0;
      expect((await chromeWriteChecker(s, env, source.dir)([on("/token-orders")], [])).get("PATCH /api/orders/:orderId")).toBeNull();
      expect(received).toContain("POST /oauth/token");
    } finally {
      source.cleanup();
    }
    expect(received.filter((r) => r.startsWith("PATCH"))).toEqual([]);
  }, 120_000);

  test("check --writes whose aborted refresh grant sends the page to a sign-in page (a login host or login.paths) still names login --from-profile (#100)", async () => {
    const env = { SITE_CLI_HOME: home.dir };
    const login = { startUrl: `${server.url.origin}/account`, hosts: [loginHost.url.host], paths: ["/login"], tokenRequest: "/api/token", refresh: { from: "/oauth/token", keep: () => ({}), renew: async () => null } };
    const s = makeSite({ origin: server.url.origin, auth: "login", needsChrome: true, login });
    for (const onfail of [`${loginHost.url.origin}/login`, "/login"]) {
      const trigger = rename(async (p) => {
        await p.goto(`/token-orders?onfail=${encodeURIComponent(onfail)}`);
        await p.click("#save", { timeout: 3_000 });
      });
      received.length = 0;
      const refused = await chromeWriteChecker(s, env)([trigger], []).catch((e) => e);
      expect(refused).toBeInstanceOf(Failure);
      expect(refused.kind).toBe("session");
      expect(refused.message).toContain("login.refresh.from");
      expect(refused.message).toContain("--from-profile");
      expect(received).not.toContain("POST /oauth/token");
    }
  }, 120_000);

  test("check --writes aborts and reports a trigger's request site.never forbids, although readOnlyRequests and a query would let it through (#101)", async () => {
    received.length = 0;
    graphqlReceived.length = 0;
    const s = makeSite({
      origin: server.url.origin,
      readOnlyRequests: ["/api/order/place"],
      never: [
        { method: "POST", path: "/api/order/place*", why: "Placing an order: the user always pays" },
        { graphql: "PlaceOrder", why: "Placing an order: the user always pays" },
      ],
    });
    const op = rename(async (p) => {
      await p.goto("/never-orders");
      await p.click("#save");
    });
    const { out, warnings } = await checkWithWarnings(s, op);
    expect(out.get(op.name)).toBeNull();
    expect(warnings).toEqual([
      "PATCH /api/orders/:orderId's trigger sent a request site.never forbids (POST /api/order/place*: Placing an order: the user always pays); it was aborted. Change the trigger so it stops before that request.",
      "PATCH /api/orders/:orderId's trigger sent a request site.never forbids (GraphQL PlaceOrder: Placing an order: the user always pays); it was aborted. Change the trigger so it stops before that request.",
    ]);
    expect(received).not.toContain("POST /api/order/place");
    expect(graphqlReceived).not.toContain("PlaceOrder");
    expect(received.filter((r) => r.startsWith("PATCH"))).toEqual([]);
  }, 90_000);

  test("check --writes: a trigger that reaches only a site.never request is trigger Drift naming the rule, with its warning (review 2, review 4)", async () => {
    received.length = 0;
    const s = makeSite({ origin: server.url.origin, never: [{ method: "POST", path: "/api/order/place*", why: "Placing an order" }] });
    const op = rename(async (p) => {
      await p.goto("/never-gate");
      await p.click("#save");
    });
    const { out, warnings } = await checkWithWarnings(s, op);
    const drift = out.get(op.name) as DriftEntry;
    expect(drift.fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:trigger::no_request");
    expect(drift.diff).toEqual([
      { path: "", code: "no_request" },
      { path: "POST /api/order/place*", code: "site_never" },
    ]);
    expect(warnings).toEqual([
      "PATCH /api/orders/:orderId's trigger sent a request site.never forbids (POST /api/order/place*: Placing an order); it was aborted. Change the trigger so it stops before that request.",
    ]);
    expect(received.filter((r) => r === "POST /api/order/place" || r.startsWith("PATCH"))).toEqual([]);
  }, 90_000);

  test("check --writes: a forbidden request on load does not hide trigger Drift (review 3)", async () => {
    const s = makeSite({ origin: server.url.origin, never: [{ method: "POST", path: "/api/order/place*", why: "Placing an order" }] });
    const op = rename(async (p) => {
      await p.goto("/never-gate");
      await p.evaluate(() => fetch("/api/order/place", { method: "POST", body: "{}" }).catch(() => {}));
      await p.click("#gone", { timeout: 500 });
    });
    const { out, warnings } = await checkWithWarnings(s, op);
    const drift = out.get(op.name) as DriftEntry;
    expect(drift.fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:trigger:locator('#gone'):TimeoutError");
    expect(drift.diff).toEqual([
      { path: "locator('#gone')", code: "TimeoutError" },
      { path: "POST /api/order/place*", code: "site_never" },
    ]);
    expect(warnings).toHaveLength(1);
  }, 90_000);

  test("check --writes aborts a redirect hop site.never forbids, which Chrome follows before any route sees it (#103, review)", async () => {
    received.length = 0;
    const s = makeSite({ origin: server.url.origin, never: [{ path: "/api/order/place*", why: "Placing an order" }] });
    const op = rename(async (p) => {
      await p.goto("/hop-orders");
      await p.click("#save");
    });
    const { out, warnings } = await checkWithWarnings(s, op);
    expect(out.get(op.name)).toBeNull();
    expect(warnings).toEqual([
      "PATCH /api/orders/:orderId's trigger sent a request site.never forbids (/api/order/place*: Placing an order); it was aborted. Change the trigger so it stops before that request.",
    ]);
    expect(received).toContain("GET /hop-place");
    expect(received.filter((r) => r.endsWith("/api/order/place") || r.startsWith("PATCH"))).toEqual([]);
  }, 60_000);

  test("check --writes reads a form post by its content-type: a form Contract passes, a JSON one drifts", async () => {
    received.length = 0;
    const s = makeSite({ origin: server.url.origin });
    const trigger = async (p: any) => {
      await p.goto("/form-orders");
      await p.click("#save");
    };
    const form = defineOperation({ ...rename(trigger), rest: { method: "PATCH", path: "/api/orders/:orderId", bodyType: "form", body: (v) => ({ name: v.name }) } });
    const checker = chromeWriteChecker(s, { SITE_CLI_HOME: home.dir });
    expect((await checker([form], [])).get(form.name)).toBeNull();
    const asJson = (await checker([rename(trigger)], [])).get(form.name) as DriftEntry;
    expect(asJson.fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:request::body_type");
    expect(asJson.diff).toEqual([{ path: "", code: "body_type", expected: "json", received: "form" }]);
    expect(received.filter((r) => r.startsWith("PATCH"))).toEqual([]);
  }, 90_000);

  test("check --writes aborts a GraphQL mutation that is not the first definition, or sent as a hash, although tokenRequest matches /graphql", async () => {
    received.length = 0;
    graphqlReceived.length = 0;
    const op = rename(async (p) => {
      await p.goto("/sneaky-orders");
      await p.click("#save");
    });
    expect((await chromeWriteChecker(site(), { SITE_CLI_HOME: home.dir })([op], [])).get(op.name)).toBeNull();
    // Only the query got through; every mutation (and the write) was aborted.
    expect(graphqlReceived).toEqual(["plainQuery"]);
    expect(received.filter((r) => r.startsWith("PATCH"))).toEqual([]);
  }, 90_000);

  test("selftest: fetch, Chrome launch on a temp profile, and one request aborted with net::ERR_FAILED", async () => {
    received.length = 0;
    const out = await selftest({ url: `${server.url.origin}/`, chrome: true, fetch: (i, init) => fetch(i, init), env: {} });
    expect(out).toEqual({ ok: true, fetch: 200, chrome: true, abort: true });
    expect(received.filter((r) => r.includes("__selftest_abort__"))).toEqual([]);
  }, 60_000);

  test("check --writes intercepts writes a service worker sends", async () => {
    received.length = 0;
    const s = makeSite({ origin: server.url.origin });
    const op = rename(async (p) => {
      await p.goto("/sw-orders");
      await p.waitForFunction(() => (window as any).swReady === true);
      await p.click("#save");
    });
    expect((await chromeWriteChecker(s, { SITE_CLI_HOME: home.dir })([op], [])).get(op.name)).toBeNull();
    expect(received).toContain("GET /sw.js");
    expect(received.filter((r) => r.startsWith("PATCH"))).toEqual([]);
  }, 90_000);

  describe("bootstrap's ctx.pageRequest (#103)", () => {
    const env = { SITE_CLI_HOME: home.dir };
    const s = () => makeSite({ origin: apiHost.url.origin, bootstrapNeedsChrome: true });

    test("pageRequest returns the first request a page's script sends to another host, the headers its script set included", async () => {
      const seen = await pageRequest(s(), env, `${server.url.origin}/events`, "/1/indexes/");
      expect("request" in seen).toBe(true);
      const r = (seen as { request: { url: string; headers: Record<string, string>; body?: string } }).request;
      expect(r.url).toBe(`${apiHost.url.origin}/1/indexes/events/query`);
      expect(r.headers["x-key"]).toBe("k-1");
      expect(r.body).toBe(JSON.stringify({ query: "" }));
    }, 60_000);

    test("pageRequest on a page that sends no matching request: none", async () => {
      expect(await pageRequest(s(), env, `${server.url.origin}/contains`, "/1/indexes/", 1_000)).toEqual({ none: true });
    }, 60_000);

    test("pageRequest on a page a bot wall answered, with no matching request: blocked", async () => {
      expect(await pageRequest(s(), env, `${server.url.origin}/walled`, "/1/indexes/", 1_000)).toEqual({ blocked: "cloudflare" });
    }, 60_000);

    test("pageRequest on a page that ends on site.signInWall, with no matching request: blocked sign-in-wall (#213)", async () => {
      // The page is on the site, not on the API origin: its sign-in paths are read on the page's own origin.
      const wall = (signInWall: { paths?: string[]; selector?: string }) => makeSite({ origin: apiHost.url.origin, bootstrapNeedsChrome: true, signInWall });
      expect(await pageRequest(wall({ paths: ["/login"] }), env, `${server.url.origin}/expired`, "/1/indexes/", 1_000)).toEqual({ blocked: SIGN_IN_WALL });
      expect(await pageRequest(wall({ selector: "form#f" }), env, `${server.url.origin}/contains`, "/1/indexes/", 1_000)).toEqual({ blocked: SIGN_IN_WALL });
      expect(await pageRequest(s(), env, `${server.url.origin}/expired`, "/1/indexes/", 1_000)).toEqual({ none: true });
    }, 60_000);

    test("pageRequest never returns the page's own document request, though its URL matches (review)", async () => {
      const seen = await pageRequest(s(), env, `${server.url.origin}/events?next=/1/indexes/`, "/1/indexes/");
      expect((seen as { request: { url: string } }).request?.url).toBe(`${apiHost.url.origin}/1/indexes/events/query`);
    }, 60_000);

    test("pageRequest gives the page its whole time to load, then the request its whole time (review)", async () => {
      const seen = await pageRequest(s(), env, `${server.url.origin}/slow-events`, "/1/indexes/", 2_000);
      expect((seen as { request: { url: string } }).request?.url).toBe(`${apiHost.url.origin}/1/indexes/events/query`);
    }, 60_000);

    test("pageRequest aborts every request site.never forbids, a redirect hop and the page's own redirect included, and reports the rule (review)", async () => {
      const rule = { path: "/api/order/place*", why: "Placing an order" };
      const never = makeSite({ origin: apiHost.url.origin, bootstrapNeedsChrome: true, never: [rule] });
      received.length = 0;
      // The page's own POST, though the page then sends the matching request.
      expect(await pageRequest(never, env, `${server.url.origin}/never-events?do=post`, "/1/indexes/", 1_500)).toEqual({ never: rule });
      expect(await pageRequest(never, env, `${server.url.origin}/never-events?do=hop`, "/1/indexes/", 1_500)).toEqual({ never: rule });
      expect(await pageRequest(never, env, `${server.url.origin}/to-place`, "/1/indexes/", 1_500)).toEqual({ never: rule });
      expect(received).toContain("GET /hop-place");
      expect(received).toContain("GET /to-place");
      expect(received.filter((r) => r.endsWith("/api/order/place"))).toEqual([]);
    }, 60_000);

    test("SITE_CLI_PROXY: a loopback page (this machine's own server) never goes through the proxy, with a sign-in or without (#238)", async () => {
      const proxy = await testProxy(() => ({ type: "text/html", body: "" }));
      try {
        for (const entry of [`http://planted-user:planted-pass@127.0.0.1:${proxy.port}`, `http://127.0.0.1:${proxy.port}`]) {
          const seen = await pageRequest(s(), { ...env, SITE_CLI_PROXY: entry }, `${server.url.origin}/events`, "/1/indexes/");
          expect((seen as { request: { url: string } }).request?.url).toBe(`${apiHost.url.origin}/1/indexes/events/query`);
        }
        // Chrome's own background requests (to Google) still go through it; none to this machine.
        expect(proxy.heads.map((h) => h.split("\r\n")[0]).filter((l) => /localhost|127\.0\.0\.1/.test(l!))).toEqual([]);
      } finally {
        proxy.close();
      }
    }, 60_000);

    test("SITE_CLI_PROXY: Chrome goes through the local relay, which signs in to an http proxy or a SOCKS5 server for it (#238)", async () => {
      const PAGE = `<!doctype html><script>fetch("/api/after-proxy")</script>`;
      const proxy = await testProxy(() => ({ type: "text/html", body: PAGE }));
      const target = Bun.serve({ port: 0, fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
      const socks = await testSocks("planted-user", "planted-pass", target.port!);
      try {
        // site.test resolves nowhere: only the proxy reaches it.
        const s = makeSite({ origin: "http://site.test", bootstrapNeedsChrome: true });
        for (const entry of [`http://planted-user:planted-pass@127.0.0.1:${proxy.port}`, `socks5://planted-user:planted-pass@127.0.0.1:${socks.port}`]) {
          const seen = await pageRequest(s, { ...env, SITE_CLI_PROXY: entry }, "http://site.test/page", "/api/after-proxy");
          expect((seen as { request: { url: string } }).request?.url).toBe("http://site.test/api/after-proxy");
        }
        // Chrome's own background requests go through it too.
        expect(proxy.heads.map((h) => h.split("\r\n")[0])).toContain("GET http://site.test/page HTTP/1.1");
        for (const head of proxy.heads) expect(proxySignIn(head)).toBe("planted-user:planted-pass");
        expect(socks.asked).toContain("site.test:80");
        expect(new Set(socks.signIns)).toEqual(new Set(["planted-user:planted-pass"]));
      } finally {
        proxy.close();
        socks.close();
        target.stop(true);
      }
    }, 60_000);
  });
});
