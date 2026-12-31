// Tests for the fixture website (fixtures/site) and the expected agent code
// (fixtures/expected) the end-to-end tests copy into a generated skill: the
// site on its own, the expected code against a stand-in runtime, and the
// expected code on the real Starter runtime (sign-in, every Drift class, check).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import type { z } from "zod";
import { copyExpected, fillTokens, OPERATION_NAMES } from "../fixtures/expected/copy";
import { findChrome } from "../starter/skill/cli/src/runtime/chrome";
import { extractHtml } from "../starter/skill/cli/src/runtime/html";
import { ACCOUNT, CALENDAR_EVENTS, EVENTS, GROUP_EVENTS, GROUPS, INVOICES, NEXT_BUILD_ID, NOTICES, PLACES, SEARCH_KEY, USER } from "../fixtures/site/data";
import { loginOriginFor } from "../fixtures/site/hosts";
import { calendarPage, frontendQueries, GRAPHQL_CLIENT, NOTE_FORM, noticesPage, QUERIES, WEBMCP_TOOLS } from "../fixtures/site/pages";
import { DRIFTS, startFixtureSite, whileDrifted, type Drift, type FixtureSite } from "../fixtures/site/server";
import { Client } from "../starter/skill/cli/src/runtime/call";
import type { Site } from "../starter/skill/cli/src/runtime/site";
import { schemaDiff, webmcpTransport } from "../starter/skill/cli/src/runtime/webmcp";

const PLUGIN_ROOT = resolve(import.meta.dir, "../../..");
const STARTER_CLI = resolve(import.meta.dir, "../starter/skill/cli");
const CHROME = findChrome(process.env).path;
const HAS_CHROME = CHROME !== undefined;

// ---- plain HTTP clients for both auth modes ---------------------------------

type Headers = Record<string, string>;

function cookieFrom(res: Response, name: string): string {
  const hit = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  if (!hit) throw new Error(`no ${name} cookie`);
  return hit.split(";")[0]!;
}

function decodeJwt(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
}

/** Signs in on the login host and follows the code back to the site, then requests a token, as the browser does. */
async function loginHeaders(site: FixtureSite): Promise<Headers> {
  const login = await fetch(`${site.loginUrl}/login?autologin=1`, { redirect: "manual" });
  expect(login.status).toBe(303);
  const callback = login.headers.get("location")!;
  expect(callback.startsWith(`${site.url}/auth/callback?code=`)).toBe(true);
  const back = await fetch(callback, { redirect: "manual" });
  expect(back.status).toBe(303);
  const cookie = cookieFrom(back, "shop_sid");
  const token = await fetch(`${site.url}/oauth/token`, { method: "POST", headers: { cookie } });
  expect(token.status).toBe(200);
  const { access_token } = (await token.json()) as { access_token: string };
  return { authorization: `Bearer ${access_token}`, cookie };
}

async function csrfHeaders(site: FixtureSite): Promise<Headers> {
  const front = await fetch(`${site.url}/`);
  expect(front.status).toBe(200);
  const cookie = cookieFrom(front, "csrf_token");
  return { cookie, "x-csrf-token": cookie.split("=")[1]! };
}

async function gql(site: FixtureSite, headers: Headers, operationName: string, query: string, variables: object = {}) {
  const res = await fetch(`${site.url}/graphql`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ operationName, query, variables }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const ACCOUNT_Q = "query getAccount($customerId: ID) { getAccount(customerId: $customerId) { id name email phone } }";
const SUBS_Q = "query listSubscriptions($accountId: ID!) { listSubscriptions(accountId: $accountId) { id status startDate price features { code } } }";
const NOTE_Q = "mutation addNote($accountId: ID!, $text: String!) { addNote(accountId: $accountId, text: $text) { id text } }";
const NOTE_BODY_Q = "mutation addNote($accountId: ID!, $body: String!) { addNote(accountId: $accountId, body: $body) { id text } }";

// ---- the server --------------------------------------------------------------

describe("fixture site, auth none", () => {
  let site: FixtureSite;
  beforeAll(() => {
    site = startFixtureSite({ auth: "none" });
  });
  afterAll(() => site.stop());

  test("the front page sets a readable csrf cookie and serves the frontend", async () => {
    const res = await fetch(`${site.url}/`);
    expect(res.headers.getSetCookie()[0]).toMatch(/^csrf_token=\w+; Path=\/; SameSite=Strict$/);
    expect(await res.text()).toContain('id="add-note"');
    const again = await fetch(`${site.url}/`, { headers: { cookie: cookieFrom(res, "csrf_token") } });
    expect(again.headers.getSetCookie()).toEqual([]);
  });

  test("data APIs answer 403 without a matching x-csrf-token header", async () => {
    const h = await csrfHeaders(site);
    expect((await gql(site, {}, "getAccount", ACCOUNT_Q)).status).toBe(403);
    expect((await gql(site, { cookie: h.cookie! }, "getAccount", ACCOUNT_Q)).status).toBe(403);
    expect((await gql(site, { ...h, "x-csrf-token": "forged" }, "getAccount", ACCOUNT_Q)).status).toBe(403);
    expect((await gql(site, { cookie: "csrf_token=unknown", "x-csrf-token": "unknown" }, "getAccount", ACCOUNT_Q)).status).toBe(403);
    expect((await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { headers: { cookie: h.cookie! } })).status).toBe(403);
    expect((await gql(site, h, "getAccount", ACCOUNT_Q)).status).toBe(200);
  });

  test("GraphQL answers only the selected fields, with nulls, arrays, aliases and __typename", async () => {
    const h = await csrfHeaders(site);
    const account = await gql(site, h, "getAccount", ACCOUNT_Q);
    expect(account.body).toEqual({ data: { getAccount: { id: ACCOUNT.id, name: ACCOUNT.name, email: ACCOUNT.email, phone: null } } });
    const subs = (await gql(site, h, "listSubscriptions", SUBS_Q, { accountId: ACCOUNT.id })).body.data.listSubscriptions;
    expect(Object.keys(subs[0]).sort()).toEqual(["features", "id", "price", "startDate", "status"]);
    expect(subs.some((s: any) => s.price === null && s.startDate === null)).toBe(true);
    expect(subs.some((s: any) => s.features.length > 0)).toBe(true);
    expect(subs.some((s: any) => s.status !== "active")).toBe(true);
    const aliased = await gql(site, h, "a", 'query a { who: getAccount { __typename id } subs: listSubscriptions(accountId: "A-55102") { id } }');
    expect(aliased.body.data.who).toEqual({ __typename: "Account", id: ACCOUNT.id });
    expect(aliased.body.data.subs.length).toBe(4);
  });

  test("unknown fields and arguments, syntax errors and missing variables are rejected like a GraphQL server", async () => {
    const h = await csrfHeaders(site);
    const validation = async (query: string) => {
      const res = await gql(site, h, "q", query);
      expect(res.status).toBe(400);
      expect(res.body.errors[0].extensions.code).toBe("GRAPHQL_VALIDATION_FAILED");
      return res.body.errors[0].message as string;
    };
    expect(await validation("query q { getAccount { id bogus } }")).toBe('Cannot query field "bogus" on type "Account".');
    expect(await validation('query q { getAccount(customer: "C-1") { id } }')).toBe('Unknown argument "customer" on field "Query.getAccount".');
    expect(await validation("query q { listSubscriptions { id } }")).toBe(
      'Field "listSubscriptions" argument "accountId" of type "ID!" is required, but it was not provided.',
    );
    expect(await validation("query q { getAccount }")).toBe('Field "getAccount" of type "Account" must have a selection of subfields.');
    expect(await validation("query q($x: ID) { getAccount(customerId: $y) { id } }")).toBe('Variable "$y" is not defined by operation "q".');
    expect((await gql(site, h, "q", "query q { getAccount { id ")).body.errors[0].extensions.code).toBe("GRAPHQL_PARSE_FAILED");
    expect((await gql(site, h, "q", "query q { ...F }")).body.errors[0].extensions.code).toBe("GRAPHQL_PARSE_FAILED");
    expect((await gql(site, h, "other", "query q { getAccount { id } }")).body.errors[0].message).toBe("Unknown operation.");
    const missing = await gql(site, h, "listSubscriptions", SUBS_Q);
    expect(missing.status).toBe(400);
    expect(missing.body.errors[0].extensions.code).toBe("BAD_USER_INPUT");
    const wrongAccount = await gql(site, h, "listSubscriptions", SUBS_Q, { accountId: "A-0" });
    expect(wrongAccount.status).toBe(200);
    expect(wrongAccount.body).toEqual({
      data: { listSubscriptions: null },
      errors: [{ message: "Account not found.", path: ["listSubscriptions"], extensions: { code: "NOT_FOUND" } }],
    });
    const notJson = await fetch(`${site.url}/graphql`, { method: "POST", headers: h, body: "{" });
    expect(notJson.status).toBe(400);
  });

  test("POST /__drift switches Drift at run time, only when control is on, and sessions survive it", async () => {
    expect((await fetch(`${site.url}/__drift?name=auth`, { method: "POST" })).status).toBe(404); // no control in tests' site
    const live = startFixtureSite({ auth: "login", control: true });
    try {
      const h = await loginHeaders(live);
      const invoices = () => fetch(`${live.url}/api/invoices?accountId=${ACCOUNT.id}`, { headers: h, redirect: "manual" });
      expect((await invoices()).status).toBe(200);
      const on = await fetch(`${live.url}/__drift?name=remove-rest`, { method: "POST" });
      expect(await on.json()).toEqual({ drift: "remove-rest" });
      expect((await fetch(`${live.url}/api/invoices/${INVOICES[0]!.id}`, { headers: h, redirect: "manual" })).status).toBe(404);
      expect((await fetch(`${live.url}/__drift?name=none`, { method: "POST" })).status).toBe(200);
      expect((await fetch(`${live.url}/api/invoices/${INVOICES[0]!.id}`, { headers: h, redirect: "manual" })).status).toBe(200);
      expect((await invoices()).status).toBe(200); // still signed in
      expect((await fetch(`${live.url}/__drift?name=bogus`, { method: "POST" })).status).toBe(400);
    } finally {
      live.stop();
    }
  });

  test("REST lists invoices and returns one with nullable fields and lines", async () => {
    const h = await csrfHeaders(site);
    const list = (await (await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { headers: h })).json()) as any;
    expect(list.invoices.map((i: any) => i.id)).toEqual(INVOICES.map((i) => i.id));
    expect(list.invoices[0].lines).toBeUndefined();
    const one = (await (await fetch(`${site.url}/api/invoices/${INVOICES[1]!.id}`, { headers: h })).json()) as any;
    expect(one.dueDate).toBeNull();
    expect(one.lines.length).toBe(3);
    expect((await fetch(`${site.url}/api/invoices/INV-nope`, { headers: h })).status).toBe(404);
    expect((await fetch(`${site.url}/api/invoices?accountId=A-0`, { headers: h })).status).toBe(400);
  });

  test("addNote stores the note and validates its text", async () => {
    const h = await csrfHeaders(site);
    const before = site.notes().length;
    const res = await gql(site, h, "addNote", NOTE_Q, { accountId: ACCOUNT.id, text: "Ring efter kl. 17" });
    expect(res.body.data.addNote.text).toBe("Ring efter kl. 17");
    expect(site.notes().length).toBe(before + 1);
    expect(site.requests().at(-1)).toEqual({ method: "POST", host: new URL(site.url).host, path: "/graphql", operationName: "addNote" });
    const blank = await gql(site, h, "addNote", NOTE_Q, { accountId: ACCOUNT.id, text: "  " });
    expect(blank.body.errors[0].extensions.code).toBe("BAD_USER_INPUT");
    expect(site.notes().length).toBe(before + 1);
  });

  test("the request log names each GraphQL request's own operation, even when requests overlap", async () => {
    const h = await csrfHeaders(site);
    const from = site.requests().length;
    await Promise.all([
      gql(site, h, "getAccount", ACCOUNT_Q),
      gql(site, h, "listSubscriptions", SUBS_Q, { accountId: ACCOUNT.id }),
      fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { headers: h }),
      gql(site, h, "getAccount", ACCOUNT_Q),
    ]);
    const seen = site.requests().slice(from);
    expect(seen.filter((r) => r.path === "/graphql").map((r) => r.operationName).sort()).toEqual(["getAccount", "getAccount", "listSubscriptions"]);
    expect(seen.find((r) => r.path === "/api/invoices")!.operationName).toBeUndefined();
  });

  test("the html-layout drift renders the same notices, streets included, so a repair can find every field (#124)", () => {
    const streets = (layout: "list" | "moved", each: string, css: string) =>
      extractHtml(noticesPage(NOTICES, null, layout), { notices: { each, fields: { streets: { css, lines: true } } } });
    const want = { ok: true as const, value: { notices: NOTICES.map((n) => ({ streets: n.streets })) } };
    expect(streets("list", "li.notice", "p.streets")).toEqual(want);
    expect(streets("moved", "div.card", "span.road-list")).toEqual(want);
  });

  test("the events page holds no event or key; its search API on the other host answers only with the key (#103)", async () => {
    const page = await (await fetch(`${site.url}/events`)).text();
    for (const e of EVENTS) expect(page).not.toContain(e.title);
    expect(page).not.toContain(SEARCH_KEY);
    expect(page).toContain(`${site.loginUrl}/1/indexes/events/query`);
    const search = (key?: string) =>
      fetch(`${site.loginUrl}/1/indexes/events/query`, { method: "POST", headers: { "content-type": "application/json", ...(key && { "x-search-key": key }) }, body: JSON.stringify({ query: "" }) });
    expect((await search()).status).toBe(403);
    expect((await search("wrong")).status).toBe(403);
    const found = await search(SEARCH_KEY);
    expect(found.status).toBe(200);
    expect(((await found.json()) as { hits: unknown[] }).hits).toEqual(EVENTS);
    const preflight = await fetch(`${site.loginUrl}/1/indexes/events/query`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(site.url);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("x-search-key");
  });

  test("the calendar page assigns its events to a variable in an inline script, among other code (#112)", () => {
    expect(extractHtml(calendarPage(CALENDAR_EVENTS), { events: { css: "script", jsVar: "calendarEvents" } })).toEqual({ ok: true, value: { events: CALENDAR_EVENTS } });
  });

  test("there is no login in public mode, on either host", async () => {
    expect((await fetch(`${site.url}/login`)).status).toBe(404);
    expect((await fetch(`${site.url}/oauth/token`, { method: "POST" })).status).toBe(404);
    expect((await fetch(`${site.url}/auth/callback?code=x`)).status).toBe(404);
    expect((await fetch(`${site.loginUrl}/login?autologin=1`, { redirect: "manual" })).status).toBe(404);
  });
});

describe("fixture site, auth login", () => {
  let site: FixtureSite;
  beforeAll(() => {
    site = startFixtureSite({ auth: "login" });
  });
  afterAll(() => site.stop());

  test("sign-in lives on a separate login host of the same server", () => {
    expect(site.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(site.loginUrl).toBe(site.url.replace("127.0.0.1", "localhost"));
    expect(loginOriginFor(site.url)).toBe(site.loginUrl);
    expect(() => loginOriginFor("http://example.com")).toThrow(/127\.0\.0\.1/);
  });

  test("the account page redirects to the login host without a session", async () => {
    const res = await fetch(`${site.url}/`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${site.loginUrl}/login`);
    expect(await (await fetch(`${site.loginUrl}/login`)).text()).toContain('name="password"');
    expect((await fetch(`${site.url}/login`)).status).toBe(404);
    expect((await fetch(`${site.loginUrl}/graphql`, { method: "POST" })).status).toBe(404);
  });

  test("the login form works only after the page has started a sign-in flow with a POST on the login host (#85)", async () => {
    const page = await (await fetch(`${site.loginUrl}/login`)).text();
    expect(page).toContain('<button type="submit" disabled>');
    expect(page).toContain('fetch("/u/flow/begin", { method: "POST"');
    expect((await fetch(`${site.loginUrl}/u/flow/begin`, { method: "POST", body: "{}" })).status).toBe(200);
  });

  test("the login form accepts test/test only, and its code works once", async () => {
    const post = (username: string, password: string) =>
      fetch(`${site.loginUrl}/login`, { method: "POST", body: new URLSearchParams({ username, password }), redirect: "manual" });
    const wrong = await post("test", "wrong");
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain('role="alert"');
    const ok = await post(USER.username, USER.password);
    expect(ok.status).toBe(303);
    const callback = ok.headers.get("location")!;
    const back = await fetch(callback, { redirect: "manual" });
    expect(back.headers.get("location")).toBe("/");
    expect(cookieFrom(back, "shop_sid")).toMatch(/^shop_sid=\w+$/);
    const replay = await fetch(callback, { redirect: "manual" });
    expect(replay.status).toBe(302);
    expect(replay.headers.get("location")).toBe(`${site.loginUrl}/login`);
    expect(replay.headers.getSetCookie()).toEqual([]);
  });

  test("the bearer is JWT-shaped with account_ref and person_ref claims", async () => {
    const { authorization } = await loginHeaders(site);
    const claims = decodeJwt(authorization!.slice("Bearer ".length));
    expect(claims.account_ref).toBe(USER.accountRef);
    expect(claims.person_ref).toBe(USER.personRef);
    expect((await fetch(`${site.url}/oauth/token`, { method: "POST" })).status).toBe(401);
  });

  test("data APIs need both the bearer and the session cookie", async () => {
    const h = await loginHeaders(site);
    const other = await loginHeaders(site);
    const vars = { customerId: USER.customerId };
    expect((await gql(site, {}, "getAccount", ACCOUNT_Q, vars)).status).toBe(401);
    expect((await gql(site, { authorization: h.authorization! }, "getAccount", ACCOUNT_Q, vars)).status).toBe(401);
    expect((await gql(site, { cookie: h.cookie! }, "getAccount", ACCOUNT_Q, vars)).status).toBe(401);
    expect((await gql(site, { authorization: h.authorization!, cookie: other.cookie! }, "getAccount", ACCOUNT_Q, vars)).status).toBe(401);
    expect((await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { headers: { cookie: h.cookie! }, redirect: "manual" })).status).toBe(401);
    expect((await gql(site, h, "getAccount", ACCOUNT_Q, vars)).status).toBe(200);
  });

  test("a signed-out REST read is redirected to the login host", async () => {
    const res = await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${site.loginUrl}/login`);
  });

  test("post-login turns the token claims into the customerId the chain starts from", async () => {
    const h = await loginHeaders(site);
    const claims = decodeJwt(h.authorization!.slice(7));
    const postLogin = (body: object, headers: Headers = h) =>
      fetch(`${site.url}/api/session/post-login`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const res = await postLogin({ accountRef: claims.account_ref, personRef: claims.person_ref });
    const body = (await res.json()) as any;
    expect(Object.keys(body.personalInfo).sort()).toEqual(["cpr", "customerId", "email", "phone"]);
    expect(body.personalInfo.customerId).toBe(USER.customerId);
    expect((await postLogin({ accountRef: "acc_x", personRef: claims.person_ref })).status).toBe(403);
    expect((await postLogin({ accountRef: claims.account_ref, personRef: claims.person_ref }, { cookie: h.cookie! })).status).toBe(401);

    // The chain: customerId → getAccount → accountId → listSubscriptions.
    const wrong = await gql(site, h, "getAccount", ACCOUNT_Q, { customerId: "C-1" });
    expect(wrong.body.errors[0].extensions.code).toBe("FORBIDDEN");
    const account = await gql(site, h, "getAccount", ACCOUNT_Q, { customerId: body.personalInfo.customerId });
    const subs = await gql(site, h, "listSubscriptions", SUBS_Q, { accountId: account.body.data.getAccount.id });
    expect(subs.body.data.listSubscriptions.length).toBe(4);
  });

  test("revokeTokens invalidates bearers but keeps the login session", async () => {
    const h = await loginHeaders(site);
    site.revokeTokens();
    expect((await gql(site, h, "getAccount", ACCOUNT_Q, { customerId: USER.customerId })).status).toBe(401);
    const token = await fetch(`${site.url}/oauth/token`, { method: "POST", headers: { cookie: h.cookie! } });
    expect(token.status).toBe(200);
  });

  test("/oauth/token renews with a refresh token once, with the frontend's client id; expireAccessTokens keeps refresh tokens (#94)", async () => {
    const h = await loginHeaders(site);
    const first = (await (await fetch(`${site.url}/oauth/token`, { method: "POST", headers: { cookie: h.cookie!, "content-type": "application/json" }, body: JSON.stringify({ grant_type: "login_cookie", client_id: "shop-web" }) })).json()) as { refresh_token: string };
    expect(typeof first.refresh_token).toBe("string");
    site.expireAccessTokens();
    expect((await gql(site, h, "getAccount", ACCOUNT_Q, { customerId: USER.customerId })).status).toBe(401);
    const renew = (refresh: string, client = "shop-web") =>
      fetch(`${site.url}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: client }) });
    expect((await renew(first.refresh_token, "other-client")).status).toBe(400);
    const renewed = await renew(first.refresh_token);
    expect(renewed.status).toBe(200);
    const t = (await renewed.json()) as { access_token: string; refresh_token: string };
    expect(t.refresh_token).not.toBe(first.refresh_token);
    expect((await renew(first.refresh_token)).status).toBe(400); // rotated: the old one is spent
    const fresh = { ...h, authorization: `Bearer ${t.access_token}` };
    expect((await gql(site, fresh, "getAccount", ACCOUNT_Q, { customerId: USER.customerId })).status).toBe(200);
    site.revokeTokens();
    expect((await renew(t.refresh_token)).status).toBe(400); // revokeTokens ends refresh tokens too
  });

  test("blockSignIn makes every sign-in fail until it is lifted", async () => {
    site.blockSignIn(true);
    try {
      const auto = await fetch(`${site.loginUrl}/login?autologin=1`, { redirect: "manual" });
      expect(auto.status).toBe(200);
      expect(await auto.text()).toContain('role="alert"');
      const form = new URLSearchParams({ username: USER.username, password: USER.password });
      expect((await fetch(`${site.loginUrl}/login`, { method: "POST", body: form, redirect: "manual" })).status).toBe(503);
    } finally {
      site.blockSignIn(false);
    }
    expect((await fetch(`${site.loginUrl}/login?autologin=1`, { redirect: "manual" })).status).toBe(303);
  });

  test("the login host remembers a sign-in in a cookie: it signs in again at once, even while blockSignIn holds, until revokeSessions", async () => {
    const first = await fetch(`${site.loginUrl}/login?autologin=1`, { redirect: "manual" });
    expect(first.status).toBe(303);
    const idp = first.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith("idp_sid="));
    expect(idp).toBeDefined();
    expect(first.headers.getSetCookie().find((c) => c.startsWith("idp_sid="))).toContain("Max-Age=");
    site.blockSignIn(true);
    try {
      const again = await fetch(`${site.loginUrl}/login`, { headers: { cookie: idp! }, redirect: "manual" });
      expect(again.status).toBe(303);
      expect(again.headers.get("location")).toStartWith(`${site.url}/auth/callback?code=`);
      expect((await fetch(`${site.loginUrl}/login`, { redirect: "manual" })).status).toBe(200);
    } finally {
      site.blockSignIn(false);
    }
    site.revokeSessions();
    expect((await fetch(`${site.loginUrl}/login`, { headers: { cookie: idp! }, redirect: "manual" })).status).toBe(200);
  });

  test("revokeSessions ends the session: REST redirects to sign-in, GraphQL answers 401", async () => {
    const h = await loginHeaders(site);
    site.revokeSessions();
    const rest = await fetch(`${site.url}/api/invoices/${INVOICES[0]!.id}`, { headers: h, redirect: "manual" });
    expect(rest.status).toBe(302);
    expect(rest.headers.get("location")).toBe(`${site.loginUrl}/login`);
    expect((await gql(site, h, "getAccount", ACCOUNT_Q, { customerId: USER.customerId })).status).toBe(401);
    expect((await fetch(`${site.url}/`, { headers: h, redirect: "manual" })).status).toBe(302);
    expect((await fetch(`${site.url}/oauth/token`, { method: "POST", headers: { cookie: h.cookie! } })).status).toBe(401);
  });

  test("GET /api/me is 200 signed in and 401 signed out", async () => {
    const h = await loginHeaders(site);
    expect((await fetch(`${site.url}/api/me`, { headers: h })).status).toBe(200);
    expect((await fetch(`${site.url}/api/me`, { redirect: "manual" })).status).toBe(401);
  });

  test("serveAnonymous: a signed-out request gets an anonymous answer (no invoices, 404 on one, GraphQL data null), /api/me still 401", async () => {
    const h = await loginHeaders(site);
    site.serveAnonymous(true);
    try {
      const account = await gql(site, {}, "getAccount", ACCOUNT_Q, { customerId: USER.customerId });
      expect(account.status).toBe(200);
      expect(account.body).toEqual({ data: null, errors: [{ message: "Not found.", extensions: { code: "NOT_FOUND" } }] });
      expect((await gql(site, h, "getAccount", ACCOUNT_Q, { customerId: USER.customerId })).body.data.getAccount.id).toBe(ACCOUNT.id);
      const list = await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { redirect: "manual" });
      expect(list.status).toBe(200);
      expect(await list.json()).toEqual({ invoices: [], total: 0 });
      expect((await fetch(`${site.url}/api/invoices/${INVOICES[0]!.id}`, { redirect: "manual" })).status).toBe(404);
      expect((await fetch(`${site.url}/api/me`, { redirect: "manual" })).status).toBe(401);
      // Signed in, nothing changes.
      expect(((await (await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { headers: h })).json()) as any).total).toBe(INVOICES.length);
      expect((await fetch(`${site.url}/api/invoices/${INVOICES[0]!.id}`, { headers: h })).status).toBe(200);
    } finally {
      site.serveAnonymous(false);
    }
    expect((await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { redirect: "manual" })).status).toBe(302);
  });
});

describe("drift switches", () => {
  const sites: FixtureSite[] = [];
  afterAll(() => sites.forEach((s) => s.stop()));

  /** One observation of the site that every switch must change. */
  async function observe(site: FixtureSite) {
    const h = site.auth === "login" ? await loginHeaders(site) : await csrfHeaders(site);
    const accountVars = site.auth === "login" ? { customerId: USER.customerId } : {};
    const account = await gql(site, h, "getAccount", ACCOUNT_Q, accountVars);
    const subs = await gql(site, h, "listSubscriptions", SUBS_Q, { accountId: ACCOUNT.id });
    const one = await fetch(`${site.url}/api/invoices/${INVOICES[0]!.id}`, { headers: h });
    const note = await gql(site, h, "addNote", NOTE_Q, { accountId: ACCOUNT.id, text: "x" });
    const page = await (await fetch(`${site.url}/`, { headers: h })).text();
    return {
      account: { status: account.status, body: account.body },
      subs: { status: subs.status, body: subs.body },
      invoice: one.status,
      note: { status: note.status, errors: note.body.errors },
      page: { label: /<label for="note-text">([^<]*)</.exec(page)?.[1], sendsBody: page.includes("$body") },
    };
  }

  for (const auth of ["none", "login"] as const) {
    test(`every switch changes behaviour (auth ${auth}), and null restores it`, async () => {
      const site = startFixtureSite({ auth });
      sites.push(site);
      const normal = await observe(site);
      expect(normal.subs.status).toBe(200);
      expect(normal.invoice).toBe(200);
      expect(normal.note).toEqual({ status: 200, errors: undefined });
      expect(normal.page).toEqual({ label: "Ny note", sendsBody: false });
      const at = async (drift: Drift) => {
        site.setDrift(drift);
        try {
          return await observe(site);
        } finally {
          site.setDrift(null);
        }
      };

      const renamed = (await at("rename-field")).subs.body.data.listSubscriptions;
      expect(renamed.every((s: any) => !("status" in s) && typeof s.state === "string")).toBe(true);

      const retyped = (await at("type-change")).subs.body.data.listSubscriptions;
      expect(retyped.map((s: any) => s.price)).toEqual(normal.subs.body.data.listSubscriptions.map((s: any) => (s.price === null ? null : s.price.toFixed(2))));

      const removed = await at("remove-rest");
      expect(removed.invoice).toBe(404);
      expect(removed.subs.status).toBe(200);

      const invalid = (await at("graphql-validation")).subs;
      expect(invalid.status).toBe(400);
      expect(invalid.body.errors[0]).toEqual({
        message: 'Cannot query field "price" on type "Subscription".',
        extensions: { code: "GRAPHQL_VALIDATION_FAILED" },
      });

      const reshaped = await at("write-shape");
      expect(reshaped.note.status).toBe(400);
      expect(reshaped.note.errors.map((e: any) => e.message)).toEqual([
        'Unknown argument "text" on field "Mutation.addNote".',
        'Field "addNote" argument "body" of type "String!" is required, but it was not provided.',
      ]);
      expect(reshaped.page.sendsBody).toBe(true);
      expect(reshaped.subs.status).toBe(200);

      const ui = await at("ui-change");
      expect(ui.page.label).toBe("Skriv en besked");
      expect(ui.note.status).toBe(200);

      for (const [drift, status] of [["auth", 401], ["server-error", 500], ["rate-limit", 429]] as const) {
        const seen = await at(drift);
        expect([seen.account.status, seen.subs.status, seen.invoice, seen.note.status]).toEqual([status, status, status, status]);
      }

      const rejected = await at("input-rejected");
      expect(rejected.subs.status).toBe(400);
      expect(rejected.subs.body.errors[0].extensions.code).toBe("BAD_USER_INPUT");
      expect(rejected.subs.body.errors[0].message).not.toContain(ACCOUNT.id);
      expect(rejected.invoice).toBe(400);

      const { note: _note, ...again } = await observe(site);
      const { note: _n, ...base } = normal;
      expect(again).toEqual(base);
    });
  }

  test("GET /notices/<id> serves one notice; an id that names none is redirected to /notices (#273)", async () => {
    const site = startFixtureSite({ auth: "none" });
    sites.push(site);
    const one = await fetch(`${site.url}/notices/${NOTICES[0]!.id}`);
    expect(one.status).toBe(200);
    const page = await one.text();
    expect(page).toContain('class="notice"');
    expect(page).toContain(NOTICES[0]!.title);
    const none = await fetch(`${site.url}/notices/no-such-notice`, { redirect: "manual" });
    expect([none.status, none.headers.get("location")]).toEqual([302, "/notices"]);
  });

  test("write-shape: the new mutation shape is what the site now accepts", async () => {
    const site = startFixtureSite({ auth: "none" });
    sites.push(site);
    site.setDrift("write-shape");
    const res = await gql(site, await csrfHeaders(site), "addNote", NOTE_BODY_Q, { accountId: ACCOUNT.id, body: "ny form" });
    expect(res.body.data.addNote.text).toBe("ny form");
  });

  test("the auth switch leaves the login flow itself working, so it reads as Drift after a fresh login", async () => {
    const site = startFixtureSite({ auth: "login" });
    sites.push(site);
    site.setDrift("auth");
    const h = await loginHeaders(site);
    const res = await fetch(`${site.url}/api/session/post-login`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ accountRef: USER.accountRef, personRef: USER.personRef }),
    });
    expect(res.status).toBe(200);
  });

  test("bot-wall: a data API answers an HTML challenge with 403 unless a browser request carries the cookie the front page's script sets (#93)", async () => {
    const site = startFixtureSite({ auth: "none" });
    sites.push(site);
    site.setDrift("bot-wall");
    const h = await csrfHeaders(site);
    const url = `${site.url}/api/invoices?accountId=${ACCOUNT.id}`;
    const blocked = await fetch(url, { headers: h });
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get("content-type")).toContain("text/html");
    expect(await (await fetch(`${site.url}/`, { headers: { cookie: h.cookie! } })).text()).toContain('document.cookie = "shop_bw=1');
    const withCookie = { ...h, cookie: `${h.cookie}; shop_bw=1` };
    expect((await fetch(url, { headers: withCookie })).status).toBe(403); // a copied cookie alone does not pass
    const browser = { ...withCookie, "sec-fetch-mode": "cors" };
    expect((await fetch(url, { headers: browser })).status).toBe(200);
    expect((await gql(site, browser, "getAccount", "query getAccount { getAccount { id } }")).status).toBe(200);
  });

  test("page-wall: the site's pages answer an HTML challenge with 403 to headless Chrome only; data APIs are untouched (#119)", async () => {
    const site = startFixtureSite({ auth: "none" });
    sites.push(site);
    site.setDrift("page-wall");
    const headless = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.0.0 Safari/537.36" };
    for (const path of ["/", "/notices"]) {
      const walled = await fetch(`${site.url}${path}`, { headers: headless });
      expect(walled.status).toBe(403);
      expect(await walled.text()).toContain("Just a moment...");
    }
    const headed = { "user-agent": headless["user-agent"].replace("HeadlessChrome", "Chrome") };
    expect((await fetch(`${site.url}/`, { headers: headed })).status).toBe(200);
    const h = await csrfHeaders(site);
    expect((await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { headers: { ...h, ...headless } })).status).toBe(200);
  });

  test("sign-in-wall: every second REST read of a public site is redirected to its own sign-in page, which answers", async () => {
    const site = startFixtureSite({ auth: "none" });
    sites.push(site);
    site.setDrift("sign-in-wall");
    const h = await csrfHeaders(site);
    const url = `${site.url}/api/invoices?accountId=${ACCOUNT.id}`;
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push(await fetch(url, { headers: h, redirect: "manual" }));
    expect(answers.map((r) => r.status)).toEqual([200, 302, 200, 302]);
    expect(answers[1]!.headers.get("location")).toBe(`/login?next=${encodeURIComponent(`/api/invoices?accountId=${ACCOUNT.id}`)}`);
    const page = await fetch(`${site.url}/login?next=%2F`);
    expect([page.status, await page.text()]).toEqual([200, expect.stringContaining('<form method="post" action="/login">')]);
  });

  test("ua-wall: a data API answers an HTML challenge with 403 to a request without a Chrome user-agent (#111)", async () => {
    const site = startFixtureSite({ auth: "none" });
    sites.push(site);
    site.setDrift("ua-wall");
    const h = await csrfHeaders(site);
    const url = `${site.url}/api/invoices?accountId=${ACCOUNT.id}`;
    expect((await fetch(url, { headers: h })).status).toBe(403);
    expect((await fetch(url, { headers: { ...h, "user-agent": "Bun/1.4.3" } })).status).toBe(403);
    const chrome = { ...h, "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" };
    expect((await fetch(url, { headers: chrome })).status).toBe(200);
  });

  test("input-rejected-fields: REST calls with a variable answer 400 with errors keyed by that variable", async () => {
    const site = startFixtureSite({ auth: "login" });
    sites.push(site);
    const h = await loginHeaders(site);
    site.setDrift("input-rejected-fields");
    const list = await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { headers: h });
    expect(list.status).toBe(400);
    expect(await list.json()).toEqual({ errorMessages: [], errors: { accountId: "This value is not accepted." } });
    const one = await fetch(`${site.url}/api/invoices/${INVOICES[0]!.id}`, { headers: h });
    expect(one.status).toBe(400);
    expect(((await one.json()) as any).errors).toEqual({ id: "This value is not accepted." });
  });

  for (const auth of ["none", "login"] as const) {
    test(`GET /calendar is public (auth ${auth}); js-var-renamed assigns its events to another variable (#112)`, async () => {
      const site = startFixtureSite({ auth });
      sites.push(site);
      const read = async (jsVar: string) => {
        const res = await fetch(`${site.url}/calendar`, { redirect: "manual" });
        expect(res.status).toBe(200);
        return extractHtml(await res.text(), { events: { css: "script", jsVar } });
      };
      expect(await read("calendarEvents")).toEqual({ ok: true, value: { events: CALENDAR_EVENTS } });
      await whileDrifted(site, "js-var-renamed", async () => {
        expect(await read("calendarEvents")).toEqual({ ok: true, value: { events: null } });
        expect(await read("events")).toEqual({ ok: true, value: { events: CALENDAR_EVENTS } });
      });
    });
  }

  test("unknown switches are refused", () => {
    const site = startFixtureSite({ auth: "none" });
    sites.push(site);
    expect(() => site.setDrift("nope" as Drift)).toThrow(/unknown drift/);
    expect(DRIFTS.length).toBe(19);
  });
});

describe("opt-in patterns: persisted queries, a client-header wall, a Next.js area (#249, #250, #251)", () => {
  const sites: FixtureSite[] = [];
  afterAll(() => sites.forEach((s) => s.stop()));
  const start = (opts: Omit<Parameters<typeof startFixtureSite>[0], "auth">) => {
    const site = startFixtureSite({ auth: "none", ...opts });
    sites.push(site);
    return site;
  };
  const SUBS_VARS = { accountId: ACCOUNT.id };

  /** A GraphQL request by hash, with `query` text as well when given. */
  async function byHash(site: FixtureSite, headers: Headers, operationName: string, sha256Hash: string, variables: object = {}, query?: string) {
    const res = await fetch(`${site.url}/graphql`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ operationName, variables, ...(query === undefined ? {} : { query }), extensions: { persistedQuery: { version: 1, sha256Hash } } }),
    });
    return { status: res.status, body: (await res.json()) as any };
  }
  const MISS = { errors: [{ message: "PersistedQueryNotFound", extensions: { code: "PERSISTED_QUERY_NOT_FOUND" } }] };

  test("--persisted safelist: the SHA-256 of the frontend's query text runs it, query text is refused naming the safelist, an unknown hash is PersistedQueryNotFound", async () => {
    const site = start({ persisted: "safelist" });
    const h = await csrfHeaders(site);
    const hash = sha256(QUERIES.listSubscriptions);
    const known = await byHash(site, h, "listSubscriptions", hash, SUBS_VARS);
    expect(known.status).toBe(200);
    expect(known.body.data.listSubscriptions.length).toBe(4);
    expect(known.body.data.listSubscriptions[0].__typename).toBe("Subscription");
    for (const refused of [await gql(site, h, "listSubscriptions", SUBS_Q, SUBS_VARS), await byHash(site, h, "listSubscriptions", hash, SUBS_VARS, QUERIES.listSubscriptions)]) {
      expect(refused.status).toBe(400);
      expect(refused.body.errors[0].extensions.code).toBe("PERSISTED_QUERY_ID_REQUIRED");
      expect(refused.body.errors[0].message).toContain("safelist");
    }
    expect(await byHash(site, h, "listSubscriptions", "0".repeat(64), SUBS_VARS)).toEqual({ status: 200, body: MISS });
    // Its frontend ships the hashes of all its operations, the mutation's included, and no query text.
    const page = await (await fetch(`${site.url}/`)).text();
    for (const query of Object.values(frontendQueries(NOTE_FORM))) expect(page).toContain(sha256(query));
    expect(page).not.toContain("listSubscriptions(accountId");
    expect(page).not.toContain("apollographql-client-name");
  });

  test("--persisted apq: the same hashes run, and so does query text; its frontend ships the text", async () => {
    const site = start({ persisted: "apq" });
    const h = await csrfHeaders(site);
    expect((await byHash(site, h, "listSubscriptions", sha256(QUERIES.listSubscriptions), SUBS_VARS)).status).toBe(200);
    const text = await gql(site, h, "listSubscriptions", SUBS_Q, SUBS_VARS);
    expect(text.status).toBe(200);
    expect(Object.keys(text.body.data.listSubscriptions[0]).sort()).toEqual(["features", "id", "price", "startDate", "status"]);
    expect(await byHash(site, h, "listSubscriptions", "f".repeat(64), SUBS_VARS)).toEqual({ status: 200, body: MISS });
    const page = await (await fetch(`${site.url}/`)).text();
    expect(page).toContain("listSubscriptions(accountId");
    expect(page).toContain("crypto.subtle.digest");
  });

  test("the persisted-hash drift: the frontend sends new hashes and the old ones answer PersistedQueryNotFound until it is off", async () => {
    const site = start({ persisted: "safelist" });
    const h = await csrfHeaders(site);
    const old = sha256(QUERIES.listSubscriptions);
    const rebuilt = sha256(frontendQueries(NOTE_FORM, true).listSubscriptions!);
    expect(rebuilt).not.toBe(old);
    await whileDrifted(site, "persisted-hash", async () => {
      expect(await byHash(site, h, "listSubscriptions", old, SUBS_VARS)).toEqual({ status: 200, body: MISS });
      const now = await byHash(site, h, "listSubscriptions", rebuilt, SUBS_VARS);
      expect(now.status).toBe(200);
      expect(now.body.data.listSubscriptions.map((s: any) => s.id)).toEqual(["S-1001", "S-1002", "S-1003", "S-0904"]);
      expect("__typename" in now.body.data.listSubscriptions[0]).toBe(false);
      const page = await (await fetch(`${site.url}/`, { headers: { cookie: h.cookie! } })).text();
      expect(page).toContain(rebuilt);
      expect(page).not.toContain(old);
    });
    expect((await byHash(site, h, "listSubscriptions", old, SUBS_VARS)).status).toBe(200);
  });

  test("--client-header: /graphql answers 403 with an empty body unless apollographql-client-name is the frontend's; REST is untouched", async () => {
    const site = start({ clientHeader: true });
    const h = await csrfHeaders(site);
    const post = (headers: Headers) =>
      fetch(`${site.url}/graphql`, { method: "POST", headers: { ...h, ...headers, "content-type": "application/json" }, body: JSON.stringify({ operationName: "getAccount", query: ACCOUNT_Q }) });
    for (const headers of [{}, { "apollographql-client-name": "other-app" }] as Headers[]) {
      const walled = await post(headers);
      expect(walled.status).toBe(403);
      expect(await walled.text()).toBe("");
    }
    const ok = await post({ "apollographql-client-name": GRAPHQL_CLIENT["apollographql-client-name"] });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).data.getAccount.name).toBe(ACCOUNT.name);
    expect((await fetch(`${site.url}/api/invoices?accountId=${ACCOUNT.id}`, { headers: h })).status).toBe(200);
    expect(await (await fetch(`${site.url}/`)).text()).toContain(JSON.stringify(GRAPHQL_CLIENT));
  });

  test("--next: each page holds __NEXT_DATA__ with its route and query, and its data route answers its pageProps; another build is 404", async () => {
    const site = start({ next: true });
    const nextData = (html: string) => JSON.parse(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s.exec(html)![1]!);
    const group = GROUPS[0]!;
    for (const path of [`/${group.urlname}/events`, `/${group.urlname}/events/`]) {
      const res = await fetch(`${site.url}${path}`);
      expect(res.status).toBe(200);
      expect(nextData(await res.text())).toMatchObject({ page: "/[urlname]/events", query: { urlname: group.urlname }, buildId: NEXT_BUILD_ID, locale: "en-US", props: { pageProps: { group } } });
    }
    const groupData = await fetch(`${site.url}/_next/data/${NEXT_BUILD_ID}/en-US/${group.urlname}/events.json`);
    expect(groupData.status).toBe(200);
    const groupProps = ((await groupData.json()) as any).pageProps;
    expect(groupProps.group).toEqual(group);
    expect(groupProps.events.map((e: any) => e.id)).toEqual(GROUP_EVENTS.filter((e) => e.group === group.urlname).map((e) => e.id));

    const place = PLACES[0]!;
    const placePage = await (await fetch(`${site.url}/find/${place.slug}`)).text();
    expect(nextData(placePage)).toMatchObject({ page: "/find/[location]", query: { location: place.slug }, props: { pageProps: { place } } });
    expect(placePage).toContain(`href="/find/${PLACES[1]!.slug}"`);
    const placeProps = ((await (await fetch(`${site.url}/_next/data/${NEXT_BUILD_ID}/en-US/find/${place.slug}.json`)).json()) as any).pageProps;
    const near = GROUPS.filter((g) => g.place === place.slug).map((g) => g.urlname);
    expect(placeProps.events.map((e: any) => e.group.urlname)).toEqual(GROUP_EVENTS.filter((e) => near.includes(e.group)).map((e) => e.group));

    for (const gone of [`/_next/data/old-build/en-US/${group.urlname}/events.json`, `/_next/data/${NEXT_BUILD_ID}/en-US/nobody/events.json`]) {
      const res = await fetch(`${site.url}${gone}`);
      expect([res.status, await res.json()]).toEqual([404, { notFound: true }]);
    }
    expect((await fetch(`${site.url}/nobody/events`)).status).toBe(404);
    // Off by default: the area is not served.
    expect((await fetch(`${start({}).url}/${group.urlname}/events`)).status).toBe(404);
  });

  test("--webmcp: only with the flag does the account page register list_invoices and add_note; the webmcp-schema drift renames add_note's input to note (#247)", async () => {
    const plain = start({});
    for (const drift of [null, "webmcp-schema"] as const) {
      plain.setDrift(drift);
      expect(await (await fetch(`${plain.url}/`)).text()).not.toContain("registerTool");
    }
    const site = start({ webmcp: true });
    const page = await (await fetch(`${site.url}/`)).text();
    for (const name of WEBMCP_TOOLS) expect(page).toContain(`name: "${name}"`);
    expect(page).toContain('required: ["text"]');
    const drifted = await whileDrifted(site, "webmcp-schema", async () => (await fetch(`${site.url}/`)).text());
    expect(drifted).toContain('required: ["note"]');
    expect(drifted).not.toContain('required: ["text"]');
  });
});

describe("server.ts as a script", () => {
  const SERVER = join(import.meta.dir, "../fixtures/site/server.ts");

  test("prints its URLs as JSON and serves, with a drift switched on", async () => {
    const proc = Bun.spawn(["bun", SERVER, "--auth", "none", "--port", "0", "--drift", "remove-rest"], { stdout: "pipe", stderr: "pipe" });
    try {
      const { value } = await proc.stdout.getReader().read();
      const info = JSON.parse(new TextDecoder().decode(value).trim().split("\n")[0]!) as { url: string; loginUrl: string; auth: string; drift: string };
      expect(info).toMatchObject({ auth: "none", drift: "remove-rest" });
      expect(info.loginUrl).toBe(loginOriginFor(info.url));
      expect((await fetch(`${info.url}/`)).status).toBe(200);
    } finally {
      proc.kill();
    }
  });

  test("opt-in flags: --persisted, --client-header and --next are printed and served", async () => {
    const proc = Bun.spawn(["bun", SERVER, "--auth", "none", "--port", "0", "--persisted", "safelist", "--client-header", "--next"], { stdout: "pipe", stderr: "pipe" });
    try {
      const { value } = await proc.stdout.getReader().read();
      const info = JSON.parse(new TextDecoder().decode(value).trim().split("\n")[0]!) as { url: string };
      expect(info).toMatchObject({ persisted: "safelist", clientHeader: true, next: true });
      expect((await fetch(`${info.url}/${GROUPS[0]!.urlname}/events`)).status).toBe(200);
      expect((await fetch(`${info.url}/graphql`, { method: "POST", body: "{}" })).status).toBe(403);
    } finally {
      proc.kill();
    }
  });

  test("opt-in flag --webmcp is printed, and the account page registers the tools, with a drift switched on (#247)", async () => {
    const proc = Bun.spawn(["bun", SERVER, "--auth", "none", "--port", "0", "--webmcp", "--drift", "webmcp-schema"], { stdout: "pipe", stderr: "pipe" });
    try {
      const { value } = await proc.stdout.getReader().read();
      const info = JSON.parse(new TextDecoder().decode(value).trim().split("\n")[0]!) as { url: string };
      expect(info).toMatchObject({ webmcp: true, drift: "webmcp-schema" });
      const page = await (await fetch(`${info.url}/`)).text();
      expect(page).toContain('name: "add_note"');
      expect(page).toContain('required: ["note"]');
    } finally {
      proc.kill();
    }
  });

  test("opt-in flags: an unknown --persisted mode is refused with exit 2", async () => {
    const proc = Bun.spawn(["bun", SERVER, "--auth", "none", "--persisted", "always"], { stdout: "pipe", stderr: "pipe" });
    expect(await proc.exited).toBe(2);
    expect(await new Response(proc.stderr).text()).toContain("--persisted must be apq or safelist");
  });

  for (const [what, args] of [
    ["a missing --auth", []],
    ["an unknown drift", ["--auth", "none", "--drift", "nope"]],
    ["a bad port", ["--auth", "login", "--port", "x"]],
  ] as const) {
    test(`rejects ${what} with exit 2 and a usage line`, async () => {
      const proc = Bun.spawn(["bun", SERVER, ...args], { stdout: "pipe", stderr: "pipe" });
      expect(await proc.exited).toBe(2);
      expect(await new Response(proc.stderr).text()).toContain("usage: bun fixtures/site/server.ts");
    });
  }
});

// ---- the expected agent code -------------------------------------------------

const TOKENS = (auth: "login" | "none", origin: string) => ({
  plugin: "shop",
  skill: `shop-${auth}`,
  repo: "acme/shop-plugin",
  generatorVersion: "0.1.0",
  origin,
});

describe("copyExpected", () => {
  test("fills every token, derives the login host, and refuses leftovers", () => {
    const filled = fillTokens('"__ORIGIN__" "__LOGIN_ORIGIN__" "__LOGIN_HOST__" __PLUGIN__:__SKILL__ __REPO__ __GENERATOR_VERSION__', TOKENS("login", "http://127.0.0.1:4100/"));
    expect(filled).toBe('"http://127.0.0.1:4100" "http://localhost:4100" "localhost:4100" shop:shop-login acme/shop-plugin 0.1.0');
    expect(() => fillTokens("__OWNER__", TOKENS("none", "http://127.0.0.1:1"))).toThrow(/unfilled placeholder __OWNER__/);
  });
});

/**
 * Loads the expected code with a minimal stand-in runtime (the define*
 * functions are identities) so its Contracts can be checked against the
 * fixture site independently of the Starter code.
 */
async function loadExpected(auth: "login" | "none", origin: string) {
  const dir = mkdtempSync(join(tmpdir(), `fixture-expected-${auth}-`));
  symlinkSync(join(PLUGIN_ROOT, "node_modules"), join(dir, "node_modules"));
  const src = join(dir, "src");
  mkdirSync(join(src, "runtime"), { recursive: true });
  for (const name of ["site", "operation"]) {
    const fn = `define${name[0]!.toUpperCase()}${name.slice(1)}`;
    writeFileSync(join(src, "runtime", `${name}.ts`), `export const ${fn} = <T>(x: T): T => x;\n`);
  }
  // A needs entry picked from another Operation's result, as the runtime's pickFrom builds it.
  writeFileSync(join(src, "runtime", "operation.ts"), "export const defineOperation = <T>(x: T): T => x;\nexport const pickFrom = (op: { name: string }, pick: (result: any) => unknown) => ({ from: op.name, pick });\n");
  // Commands end with an input error through the runtime's helper.
  writeFileSync(
    join(src, "runtime", "command.ts"),
    "export const defineCommand = <T>(x: T): T => x;\nexport const inputFailure = (message: string): never => { throw Object.assign(new Error(message), { kind: \"input\" }); };\n",
  );
  const files = copyExpected(auth, src, TOKENS(auth, origin));
  return { dir, src, files, ...(await importExpected(src)) };
}

async function importExpected(src: string) {
  const load = async (rel: string) => (await import(join(src, rel))).default;
  const op = (n: string) => load(`operations/${n}.ts`);
  const cmd = (n: string) => load(`commands/${n}.ts`);
  return {
    site: await load("site.ts"),
    ops: {
      getAccount: await op("getAccount"),
      listSubscriptions: await op("listSubscriptions"),
      listInvoices: await op("listInvoices"),
      getInvoice: await op("getInvoice"),
      addNote: await op("addNote"),
      listNotices: await op("listNotices"),
    },
    commands: {
      subscriptionShow: await cmd("subscription-show"),
      invoiceList: await cmd("invoice-list"),
      invoiceShow: await cmd("invoice-show"),
      noteAdd: await cmd("note-add"),
      noticeList: await cmd("notice-list"),
    },
  };
}

type Op = { name: string; effect: string; graphql?: string; rest?: any; html?: any; variables: z.ZodType; response: z.ZodType; needs?: any; trigger?: (p: Page) => Promise<void> };

/** A bare-bones ctx.call: validates variables, performs the call, parses the response with the Contract. */
function makeCall(origin: string, headers: Headers) {
  return async (op: Op, vars: unknown) => {
    const variables = op.variables.parse(vars) as Record<string, string>;
    let res: Response;
    if (op.graphql) {
      res = await fetch(`${origin}/graphql`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ operationName: op.name, query: op.graphql, variables }),
      });
    } else {
      const path = (op.rest.path as string).replace(/:(\w+)/g, (_, k) => encodeURIComponent(variables[k]!));
      const params = Object.entries(op.rest.query?.(variables) ?? {}).filter(([, v]) => v !== undefined) as [string, string][];
      const query = params.length ? `?${new URLSearchParams(params)}` : "";
      res = await fetch(`${origin}${path}${query}`, { method: op.rest.method, headers });
    }
    if (!res.ok) throw new Error(`${op.name}: HTTP ${res.status}`);
    if (op.html) {
      const picked = extractHtml(await res.text(), op.html.fields);
      if (!picked.ok) throw new Error(`${op.name}: html ${picked.path} ${picked.code}`);
      return op.response.parse(picked.value);
    }
    const body = (await res.json()) as any;
    if (body.errors) throw new Error(`${op.name}: ${body.errors[0].extensions.code}`);
    return op.response.parse(body);
  };
}

/** A site hook's ctx as the runtime builds it (Client.siteCtx) with plain fetch, in memory. */
function hookCtx(site: Site, headers: Headers) {
  const session = { headers, ids: {}, savedAt: new Date().toISOString() };
  const deps = { fetch, env: {}, login: async () => null, sleep: async () => {}, retryDelays: [], note: () => {} };
  return new Client(site, deps, { session, reauth: false }).siteCtx(session, false);
}

for (const auth of ["none", "login"] as const) {
  describe(`expected code, auth ${auth}`, () => {
    let site: FixtureSite;
    let x: Awaited<ReturnType<typeof loadExpected>>;
    let headers: Headers;
    let ids: Record<string, string>;

    beforeAll(async () => {
      site = startFixtureSite({ auth });
      x = await loadExpected(auth, site.url);
      if (auth === "login") {
        headers = await loginHeaders(site);
        ids = await x.site.login.postLogin(hookCtx(x.site, headers));
      } else {
        headers = (await x.site.bootstrap(hookCtx(x.site, {}))).headers;
        ids = {};
      }
    }, 60_000);
    afterAll(() => {
      site.stop();
      rmSync(x.dir, { recursive: true, force: true });
    });

    const ctx = () => ({ call: makeCall(site.url, headers), session: { headers, ids }, note: () => {} });

    test("copies with every placeholder filled and ../runtime imports", () => {
      expect(x.files).toEqual([
        "site.ts",
        "operations/addNote.ts",
        "operations/getAccount.ts",
        "operations/getInvoice.ts",
        "operations/listInvoices.ts",
        "operations/listNotices.ts",
        "operations/listSubscriptions.ts",
        "commands/invoice-list.ts",
        "commands/invoice-show.ts",
        "commands/note-add.ts",
        "commands/notice-list.ts",
        "commands/subscription-show.ts",
      ]);
      for (const f of x.files) {
        const text = readFileSync(join(x.src, f), "utf8");
        expect(text).not.toMatch(/__[A-Z_]+__/);
        const runtimeImports = [...text.matchAll(/from "(\.{1,2}\/runtime\/\w+)"/g)].map((m) => m[1]!);
        expect(runtimeImports.length).toBeGreaterThan(0);
        for (const imp of runtimeImports) expect(existsSync(join(x.src, f, "..", `${imp}.ts`))).toBe(true);
      }
      expect(x.site).toMatchObject({ plugin: "shop", skill: `shop-${auth}`, repo: "acme/shop-plugin", origin: site.url, auth });
    });

    test("site.ts keeps add-skill's dailyCheck line, as the agent's own site.ts must (review 3)", () => {
      expect(readFileSync(join(x.src, "site.ts"), "utf8")).toMatch(/^\s*dailyCheck: true,/m);
    });

    test("site.ts sets up the session the mode needs", () => {
      if (auth === "login") {
        expect(x.site.login.startUrl).toBe(`${site.loginUrl}/login?autologin=1`);
        expect(x.site.login.hosts).toEqual([new URL(site.loginUrl).host]);
        expect(x.site.login.hosts).not.toContain(new URL(site.url).host);
        expect(x.site.login.tokenRequest).toBe("/graphql");
        expect(ids).toEqual({ customerId: USER.customerId }); // nothing personal is kept
        expect(x.site.bootstrap).toBeUndefined();
      } else {
        expect(Object.keys(headers).sort()).toEqual(["cookie", "x-csrf-token"]);
        expect(x.site.login).toBeUndefined();
      }
    });

    test("Contracts declare names, effects and the chain", () => {
      for (const [file, name] of Object.entries(OPERATION_NAMES)) expect(x.ops[file as keyof typeof x.ops].name).toBe(name);
      expect(Object.values(x.ops).filter((o: any) => o.effect === "write").map((o: any) => o.name)).toEqual(["addNote"]);
      // The notices come only as a server-rendered page: an HTML Operation, checkable with no input.
      expect(x.ops.listNotices.html.fields.notices).toMatchObject({ each: "li.notice", in: "ul.notices" });
      expect(x.ops.listNotices.needs).toBeUndefined();
      expect(typeof x.ops.addNote.trigger).toBe("function");
      for (const op of Object.values(x.ops) as Op[]) if (op.name !== "addNote") expect(op.trigger).toBeUndefined();
      expect(x.ops.listSubscriptions.needs.accountId.from).toBe("getAccount");
      expect(x.ops.getInvoice.needs.id.from).toBe(OPERATION_NAMES.listInvoices);
      if (auth === "login") expect(x.ops.getAccount.needs.customerId).toEqual({ from: "session", key: "customerId" });
      else expect(x.ops.getAccount.needs).toBeUndefined();
    });

    test("the notices Contract reads a streets element that is gone (null) and an empty one ([]) as Drift, each its own (#165)", () => {
      const page = noticesPage(NOTICES, null, "list");
      const issues = (html: string) => {
        const picked = extractHtml(html, x.ops.listNotices.html.fields);
        if (!picked.ok) throw new Error(`html ${picked.path} ${picked.code}`);
        const parsed = (x.ops.listNotices.response as z.ZodType).safeParse(picked.value);
        return parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".")}:${i.code}`);
      };
      expect(issues(page)).toEqual([]);
      const gone = issues(page.replace(/<p class="streets">[^]*?(?=<p class="when">)/g, ""));
      const empty = issues(page.replace(/(<p class="streets">)[^]*?(?=<p class="when">)/g, "$1"));
      expect(gone).toEqual(NOTICES.map((_, i) => `notices.${i}.streets:invalid_type`));
      expect(empty).toEqual(NOTICES.map((_, i) => `notices.${i}.streets:too_small`));
    });

    test("commands produce their output from the live fixture", async () => {
      const shown = await x.commands.subscriptionShow.run({ all: false }, ctx());
      expect(shown.customer).toBe(ACCOUNT.name);
      expect(shown.subscriptions.map((s: any) => s.status)).toEqual(["active", "active", "active"]);
      expect(shown.subscriptions.some((s: any) => s.monthlyDKK === null && s.since === null)).toBe(true);
      expect(shown.monthlyTotalDKK).toBe(728.5);
      expect((await x.commands.subscriptionShow.run({ all: true }, ctx())).subscriptions.length).toBe(4);

      const list = await x.commands.invoiceList.run({}, ctx());
      expect(list.invoices.map((i: any) => i.id)).toEqual(INVOICES.map((i) => i.id));
      const one = await x.commands.invoiceShow.run({ id: list.invoices[1].id }, ctx());
      expect(one.due).toBeNull();
      expect(one.lines.length).toBe(3);

      const notices = await x.commands.noticeList.run({}, ctx());
      expect(notices.notices).toEqual(NOTICES.map((n) => ({ id: n.id, title: n.title, area: n.area, streets: n.streets, startsAt: n.startsAt, when: n.startsText })));
      const aarhus = await x.commands.noticeList.run({ area: "Aarhus C" }, ctx());
      expect(aarhus.notices.map((n: any) => n.id)).toEqual(NOTICES.filter((n) => n.area === "Aarhus C").map((n) => n.id));
      expect((await x.commands.noticeList.run({ area: "Skagen" }, ctx())).notices).toEqual([]);

      const before = site.notes().length;
      const added = await x.commands.noteAdd.run({ text: "Fra CLI" }, ctx());
      expect(added.note.text).toBe("Fra CLI");
      expect(site.notes().length).toBe(before + 1);
    });

    test("command flags are validated by their schemas", () => {
      expect(x.commands.invoiceShow.args.safeParse({}).success).toBe(false);
      expect(x.commands.noteAdd.args.safeParse({ text: "" }).success).toBe(false);
      expect(x.commands.noteAdd.args.safeParse({ text: "x".repeat(501) }).success).toBe(false);
      expect(x.commands.subscriptionShow.args.parse({})).toEqual({ all: false });
    });

    test("needs pick the next variable from the previous result", async () => {
      const call = makeCall(site.url, headers);
      const account = await call(x.ops.getAccount, auth === "login" ? { customerId: ids.customerId } : {});
      expect(x.ops.listSubscriptions.needs.accountId.pick(account)).toBe(ACCOUNT.id);
      expect(x.ops.listInvoices.needs.accountId.pick(account)).toBe(ACCOUNT.id);
      expect(x.ops.addNote.needs.accountId.pick(account)).toBe(ACCOUNT.id);
      const invoices = await call(x.ops.listInvoices, { accountId: ACCOUNT.id });
      expect(x.ops.getInvoice.needs.id.pick(invoices)).toBe(INVOICES[0]!.id);
    });

    test("Contracts break the way the e2e Fingerprints expect", async () => {
      const call = makeCall(site.url, headers);
      const issue = async (drift: Drift) => {
        site.setDrift(drift);
        try {
          await call(x.ops.listSubscriptions, { accountId: ACCOUNT.id });
          throw new Error("expected a parse failure");
        } catch (e: any) {
          const path = (i: any) => i.path.map((p: unknown) => (typeof p === "number" ? "[]" : p)).join(".").replaceAll(".[]", "[]");
          return e.issues?.map((i: any) => `${path(i)}:${i.code}`);
        } finally {
          site.setDrift(null);
        }
      };
      expect(new Set(await issue("rename-field"))).toEqual(new Set(["data.listSubscriptions[].status:invalid_type"]));
      expect(new Set(await issue("type-change"))).toEqual(new Set(["data.listSubscriptions[].price:invalid_type"]));
    });
  });
}

// ---- the expected code on the real Starter runtime ---------------------------

/** A temp CLI skill: the Starter runtime and tsconfig, plus the expected code for one auth mode. */
function scaffoldWithRuntime(auth: "login" | "none", origin: string) {
  const dir = mkdtempSync(join(tmpdir(), `fixture-runtime-${auth}-`));
  symlinkSync(join(PLUGIN_ROOT, "node_modules"), join(dir, "node_modules"));
  const src = join(dir, "src");
  cpSync(join(STARTER_CLI, "src", "runtime"), join(src, "runtime"), { recursive: true });
  cpSync(join(STARTER_CLI, "tsconfig.json"), join(dir, "tsconfig.json"));
  copyExpected(auth, src, TOKENS(auth, origin));
  return { dir, src };
}

describe("expected code type-checks against the Starter runtime", () => {
  for (const auth of ["none", "login"] as const) {
    test(`auth ${auth}`, async () => {
      const { dir } = scaffoldWithRuntime(auth, "http://127.0.0.1:4100");
      try {
        // Only the copied files: main.ts and registry.ts belong to other parts of the build.
        const tsconfig = JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8"));
        tsconfig.include = ["src/site.ts", "src/operations/*.ts", "src/commands/*.ts"];
        writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(tsconfig));
        const proc = Bun.spawn([join(PLUGIN_ROOT, "node_modules/.bin/tsc"), "-p", dir], { stdout: "pipe", stderr: "pipe" });
        const out = await new Response(proc.stdout).text();
        expect(out).toBe("");
        expect(await proc.exited).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  }
});

type Failure = Error & { kind: string; fingerprint?: string; diff?: { path: string; code: string; received?: string }[]; drifts?: { operation: string; fingerprint: string }[] };

describe.skipIf(!HAS_CHROME)("expected code on the Starter runtime against the fixture", () => {
  for (const auth of ["none", "login"] as const) {
    describe(`auth ${auth}`, () => {
      let site: FixtureSite;
      let dir: string;
      let rt: { Client: any; check: any; chromeLogin: any; DryRun: any };
      let x: Awaited<ReturnType<typeof importExpected>>;
      let env: Record<string, string>;
      const prefix = `shop:shop-${auth}:`;

      beforeAll(async () => {
        site = startFixtureSite({ auth });
        const scaffold = scaffoldWithRuntime(auth, site.url);
        dir = scaffold.dir;
        env = { SITE_CLI_TEST: "1", SITE_CLI_HOME: join(dir, "state"), SITE_CLI_CHROME: CHROME! };
        const r = (m: string) => import(join(scaffold.src, "runtime", `${m}.ts`));
        const [call, check, login, envelope] = await Promise.all([r("call"), r("check"), r("login"), r("envelope")]);
        rt = { Client: call.Client, check: check.check, chromeLogin: login.chromeLogin, DryRun: envelope.DryRun };
        x = await importExpected(scaffold.src);
      }, 60_000);
      afterAll(() => {
        site.stop();
        rmSync(dir, { recursive: true, force: true });
      });

      const client = (options: { confirm?: boolean } = {}) =>
        new rt.Client(
          x.site,
          {
            fetch: (u: string, i: RequestInit) => fetch(u, i),
            env,
            login: (headless: boolean) => rt.chromeLogin(x.site, { headless, env }),
            sleep: async () => {},
            retryDelays: [0],
            note: () => {},
          },
          options,
        );

      const run = async (command: any, args: object, options: { confirm?: boolean } = {}) => {
        const c = client(options);
        const session = await c.ensureSession();
        return command.run(command.args.parse(args), { call: c.call, session, note: () => {} });
      };

      const failure = async (p: Promise<unknown>): Promise<Failure> => {
        try {
          await p;
        } catch (e) {
          return e as Failure;
        }
        throw new Error("expected a failure");
      };

      const withDrift = <T,>(drift: Drift, body: () => Promise<T>) => whileDrifted(site, drift, body);

      /** No value from the site may appear in a failure. */
      const valueFree = (f: Failure) => {
        const text = JSON.stringify({ message: f.message, fingerprint: f.fingerprint, diff: f.diff, drifts: f.drifts });
        for (const v of [ACCOUNT.id, ACCOUNT.name, USER.customerId, USER.cpr, USER.email, INVOICES[0]!.id, "Bredbånd"]) expect(text).not.toContain(v);
      };

      test("the session comes from Chrome sign-in (login) or bootstrap (none), keeping only chain-root ids", async () => {
        const session = await client().ensureSession();
        if (auth === "login") {
          expect(Object.keys(session.headers).sort()).toEqual(["authorization", "cookie"]);
          expect(session.ids).toEqual({ customerId: USER.customerId });
          expect(site.requests().some((r) => r.host === new URL(site.loginUrl).host && r.path === "/login")).toBe(true);
        } else {
          expect(Object.keys(session.headers).sort()).toEqual(["cookie", "x-csrf-token"]);
          expect(session.ids).toEqual({});
        }
        const saved = readFileSync(join(env.SITE_CLI_HOME!, "session.json"), "utf8");
        for (const v of [USER.cpr, USER.email]) expect(saved).not.toContain(v);
      }, 60_000);

      test("Task commands read through the chain", async () => {
        const shown = await run(x.commands.subscriptionShow, {});
        expect(shown).toMatchObject({ customer: ACCOUNT.name, monthlyTotalDKK: 728.5 });
        expect((await run(x.commands.invoiceList, {})).invoices.length).toBe(INVOICES.length);
        expect((await run(x.commands.invoiceShow, { id: INVOICES[0]!.id })).lines.length).toBe(2);
      }, 60_000);

      test("a write without --confirm is a dry run; with --confirm it writes once", async () => {
        const before = site.notes().length;
        const dry = await failure(run(x.commands.noteAdd, { text: "Fra CLI" }));
        expect(dry).toBeInstanceOf(rt.DryRun);
        expect((dry as any).operation).toBe("addNote");
        expect((dry as any).variables).toEqual({ accountId: ACCOUNT.id, text: "Fra CLI" });
        expect(site.notes().length).toBe(before);
        expect((await run(x.commands.noteAdd, { text: "Fra CLI" }, { confirm: true })).note.text).toBe("Fra CLI");
        expect(site.notes().length).toBe(before + 1);
      }, 60_000);

      test("every Drift switch is classified as Drift with its Fingerprint, and outages as network", async () => {
        const f = (drift: Drift, command: any, args: object, options = {}) => withDrift(drift, () => failure(run(command, args, options)));
        const expectations: [Drift, any, object, string, object?][] = [
          ["rename-field", x.commands.subscriptionShow, {}, `${prefix}listSubscriptions:zod:data.listSubscriptions[].status:invalid_type`],
          ["type-change", x.commands.subscriptionShow, {}, `${prefix}listSubscriptions:zod:data.listSubscriptions[].price:invalid_type`],
          ["graphql-validation", x.commands.subscriptionShow, {}, `${prefix}listSubscriptions:graphql:Subscription.price:GRAPHQL_VALIDATION_FAILED`],
          ["remove-rest", x.commands.invoiceShow, { id: INVOICES[0]!.id }, `${prefix}GET /api/invoices/{id}:http::404`],
          // The first call with variables is rejected: getAccount (login) or listSubscriptions (none, getAccount takes none).
          ["input-rejected", x.commands.subscriptionShow, {}, `${prefix}${auth === "login" ? "getAccount" : "listSubscriptions"}:input-rejected::BAD_USER_INPUT`],
          // invoice show checks the id against the list first, so the list call is the one rejected.
          ["input-rejected", x.commands.invoiceShow, { id: INVOICES[0]!.id }, `${prefix}${auth === "login" ? "getAccount:input-rejected::BAD_USER_INPUT" : "GET /api/invoices:input-rejected::400"}`],
          ["write-shape", x.commands.noteAdd, { text: "x" }, `${prefix}addNote:graphql:Mutation.addNote(text):GRAPHQL_VALIDATION_FAILED`, { confirm: true }],
          ["auth", x.commands.subscriptionShow, {}, `${prefix}getAccount:auth::401`],
        ];
        for (const [drift, command, args, fingerprint, options] of expectations) {
          const e = await f(drift, command, args, options);
          expect({ drift, kind: e.kind, fingerprint: e.fingerprint }).toEqual({ drift, kind: "drift", fingerprint });
          valueFree(e);
        }
        const rename = await f("rename-field", x.commands.subscriptionShow, {});
        expect(rename.diff![0]).toMatchObject({ path: "data.listSubscriptions[].status", code: "invalid_type", received: "undefined" });
        const retype = await f("type-change", x.commands.subscriptionShow, {});
        expect(retype.diff!.map((d) => d.received)).toContain("string");
        for (const drift of ["server-error", "rate-limit"] as const) expect((await f(drift, x.commands.invoiceList, {})).kind).toBe("network");
        expect((await run(x.commands.subscriptionShow, {})).customer).toBe(ACCOUNT.name);
      }, 120_000);

      if (auth === "login") {
        test("a revoked bearer or an ended session is refreshed headless from the profile, and the command succeeds", async () => {
          site.revokeTokens();
          expect((await run(x.commands.subscriptionShow, {})).customer).toBe(ACCOUNT.name);
          site.revokeSessions();
          // The REST read is redirected to the login host first; GraphQL answers 401.
          const c = client();
          const session = await c.ensureSession();
          const out = await x.commands.invoiceShow.run({ id: INVOICES[0]!.id }, { call: c.call, session, note: () => {} });
          expect(out.id).toBe(INVOICES[0]!.id);
        }, 60_000);

        test("when sign-in cannot complete, the command fails with session", async () => {
          // A short wait for the (headless, under SITE_CLI_TEST) "headed" sign-in instead of 10 minutes.
          const impatient = { ...x.site, login: { ...x.site.login, timeoutMs: 2_000 } };
          const c = new rt.Client(impatient, {
            fetch: (u: string, i: RequestInit) => fetch(u, i),
            env,
            login: (headless: boolean) => rt.chromeLogin(impatient, { headless, env }),
            sleep: async () => {},
            retryDelays: [0],
            note: () => {},
          });
          site.revokeSessions();
          site.blockSignIn(true);
          try {
            const session = await c.ensureSession();
            const e = await failure(x.commands.subscriptionShow.run({ all: false }, { call: c.call, session, note: () => {} }));
            expect(e.kind).toBe("session");
          } finally {
            site.blockSignIn(false);
          }
          expect((await run(x.commands.subscriptionShow, {})).customer).toBe(ACCOUNT.name);
        }, 60_000);
      } else {
        test("a stale CSRF token is replaced by rerunning bootstrap", async () => {
          writeFileSync(
            join(env.SITE_CLI_HOME!, "session.json"),
            JSON.stringify({ headers: { cookie: "csrf_token=stale", "x-csrf-token": "stale" }, ids: {}, savedAt: new Date().toISOString() }),
          );
          expect((await run(x.commands.subscriptionShow, {})).customer).toBe(ACCOUNT.name);
          expect(readFileSync(join(env.SITE_CLI_HOME!, "session.json"), "utf8")).not.toContain("stale");
        }, 60_000);
      }

      test("check passes, and check --writes intercepts addNote without writing", async () => {
        const ops = Object.values(x.ops);
        const plain = await rt.check(client(), ops, {});
        expect(plain.operations.map((r: any) => `${r.operation}:${r.status}`).sort()).toEqual(
          [`${OPERATION_NAMES.getInvoice}:ok`, `${OPERATION_NAMES.listInvoices}:ok`, `${OPERATION_NAMES.listNotices}:ok`, "addNote:skipped", "getAccount:ok", "listSubscriptions:ok"].sort(),
        );
        const before = site.notes().length;
        const writes = await rt.check(client(), ops, { writes: true });
        expect(writes.operations.find((r: any) => r.operation === "addNote").status).toBe("ok");
        expect(site.notes().length).toBe(before);
      }, 60_000);

      test("check reports every drifted read, and --writes catches a changed write shape and a changed UI", async () => {
        const ops = Object.values(x.ops);
        const reads = await withDrift("rename-field", () => failure(rt.check(client(), ops, {})));
        expect(reads.kind).toBe("drift");
        expect(reads.drifts!.map((d) => d.fingerprint)).toEqual([`${prefix}listSubscriptions:zod:data.listSubscriptions[].status:invalid_type`]);
        // A new layout of a server-rendered page is Drift at the list, never an empty list (#102).
        const layout = await withDrift("html-layout", () => failure(rt.check(client(), ops, {})));
        expect(layout.drifts!.map((d) => d.fingerprint)).toEqual([`${prefix}GET /notices:html:notices:no_match`]);
        const before = site.notes().length;
        const shape = await withDrift("write-shape", () => failure(rt.check(client(), ops, { op: "addNote" })));
        expect(shape.drifts!.map((d) => d.fingerprint)).toEqual([`${prefix}addNote:request:text:invalid_type`]);
        // The form is gone for good: no need to wait check's 15 s for it (a page load keeps its time).
        const impatient = async (page: Page) => {
          page.setDefaultTimeout(1_500);
          page.setDefaultNavigationTimeout(15_000);
          await x.ops.addNote.trigger(page);
        };
        const uiOps = ops.map((op) => (op === x.ops.addNote ? { ...op, trigger: impatient } : op));
        const ui = await withDrift("ui-change", () => failure(rt.check(client(), uiOps, { op: "addNote" })));
        expect(ui.kind).toBe("drift");
        expect(ui.drifts!.map((d) => d.fingerprint)).toEqual([`${prefix}addNote:trigger:getByLabel('Ny note'):TimeoutError`]);
        expect(site.notes().length).toBe(before);
        valueFree(shape);
      }, 90_000);
    });
  }
});

// ---- the frontend in Chrome --------------------------------------------------

describe.skipIf(!HAS_CHROME)("frontend in headless Chrome", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: CHROME!, headless: true });
  }, 60_000);
  afterAll(() => browser?.close());

  type Mode = { auth: "login" | "none"; drift?: Drift };

  /** One test's own site, with `drift` switched on if given, stopped when the test is done. */
  const withSite = async ({ auth, drift }: Mode, body: (site: FixtureSite) => Promise<void>) => {
    const site = startFixtureSite({ auth });
    site.setDrift(drift ?? null);
    try {
      await body(site);
    } finally {
      site.stop();
    }
  };

  /** withSite, with the expected code for that site. */
  const withExpected = (mode: Mode, body: (site: FixtureSite, x: Awaited<ReturnType<typeof loadExpected>>) => Promise<void>) =>
    withSite(mode, async (site) => {
      const x = await loadExpected(mode.auth, site.url);
      try {
        await body(site, x);
      } finally {
        rmSync(x.dir, { recursive: true, force: true });
      }
    });

  test("the events page's script asks the search API with the key it builds, and lists the events (#103)", () =>
    withSite({ auth: "none" }, async (site) => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const [request] = await Promise.all([page.waitForRequest((r) => r.url().endsWith("/1/indexes/events/query")), page.goto(`${site.url}/events`)]);
        expect(request.headers()["x-search-key"]).toBe(SEARCH_KEY);
        await page.waitForFunction((n) => document.querySelectorAll("#events li").length === n, EVENTS.length, { timeout: 10_000 });
      } finally {
        await context.close();
      }
    }), 30_000);

  /** Adds a note in the page's form; the request that sent it. */
  const submitNote = async (page: Page, text: string) => {
    await page.getByLabel("Ny note").fill(text);
    const [request] = await Promise.all([
      page.waitForRequest((r) => r.url().endsWith("/graphql") && r.postDataJSON()?.operationName === "addNote"),
      page.getByRole("button", { name: "Tilføj note" }).click(),
    ]);
    return request;
  };

  const open = async (site: FixtureSite) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(site.auth === "login" ? `${site.loginUrl}/login?autologin=1` : `${site.url}/`);
    await page.waitForSelector("body[data-state=loaded]", { timeout: 10_000 });
    return { context, page };
  };

  for (const auth of ["none", "login"] as const) {
    test(`loads account data and adds a note through the mutation (auth ${auth})`, () =>
      withSite({ auth }, async (site) => {
        const { context, page } = await open(site);
        expect(page.url()).toBe(`${site.url}/`);
        expect(await page.textContent("#account-name")).toBe(ACCOUNT.name);
        expect(await page.locator("#subscriptions tr").count()).toBe(4);
        expect(await page.locator("#invoices li").count()).toBe(INVOICES.length);

        const ops = site.requests().filter((r) => r.operationName).map((r) => r.operationName);
        expect(ops).toEqual(["getAccount", "listSubscriptions"]);
        const paths = site.requests().map((r) => r.path).filter((p) => p !== "/favicon.ico");
        expect(paths).toContain("/api/invoices");
        expect(paths).toContain(`/api/invoices/${INVOICES[0]!.id}`);
        if (auth === "login") {
          expect(site.requests()[0]!.host).toBe(new URL(site.loginUrl).host);
          expect(paths.slice(0, 5)).toEqual(["/login", "/auth/callback", "/", "/oauth/token", "/api/session/post-login"]);
          expect(paths).toContain("/api/me");
        }

        const request = await submitNote(page, "Ring efter kl. 17");
        expect(request.postDataJSON().variables).toEqual({ accountId: ACCOUNT.id, text: "Ring efter kl. 17" });
        await page.waitForSelector("#notes li:has-text('Ring efter kl. 17')");
        expect(site.notes().at(-1)!.text).toBe("Ring efter kl. 17");
        await context.close();
      }), 30_000);

    if (auth === "login") {
      test("later page loads reuse the cached token; a revoked one is replaced by signing in again", () =>
        withSite({ auth }, async (site) => {
          const { context, page } = await open(site);
          const tokenRequests = () => site.requests().filter((r) => r.path === "/oauth/token" || r.path === "/api/session/post-login").length;
          expect(tokenRequests()).toBe(2);
          await page.reload();
          await page.waitForSelector("body[data-state=loaded]", { timeout: 10_000 });
          expect(tokenRequests()).toBe(2);
          site.revokeTokens();
          await page.reload();
          await page.waitForSelector("body[data-state=loaded]", { timeout: 10_000 });
          expect(tokenRequests()).toBe(4);
          // A new sign-in starts a new login session, so the cached token is not reused.
          await page.goto(`${site.loginUrl}/login?autologin=1`);
          await page.waitForSelector("body[data-state=loaded]", { timeout: 10_000 });
          expect(tokenRequests()).toBe(6);
          await context.close();
        }), 30_000);
    }

    test(`the expected addNote trigger reaches the write, which can be intercepted (auth ${auth})`, () =>
      withExpected({ auth }, async (site, x) => {
        // check --writes runs triggers with relative URLs resolved against the site origin.
        const context = await browser.newContext({ baseURL: site.url });
        const page = await context.newPage();
        if (auth === "login") await page.goto(`${site.loginUrl}/login?autologin=1`);
        const seen: unknown[] = [];
        await page.route("**/graphql", async (route) => {
          const body = route.request().postDataJSON();
          if (body?.operationName !== "addNote") return route.continue();
          seen.push(body);
          await route.abort();
        });
        const before = site.notes().length;
        await x.ops.addNote.trigger(page);
        for (const end = Date.now() + 10_000; seen.length === 0 && Date.now() < end; ) await Bun.sleep(50);
        expect(seen.length).toBe(1);
        expect(Object.keys((seen[0] as any).variables).sort()).toEqual(["accountId", "text"]);
        expect(() => x.ops.addNote.variables.parse((seen[0] as any).variables)).not.toThrow();
        expect(site.notes().length).toBe(before);
        await context.close();
      }), 30_000);
  }

  for (const [persisted, auth] of [["safelist", "none"], ["apq", "login"]] as const) {
    test(`opt-in --persisted ${persisted} --client-header: the frontend loads the account and adds a note by hash alone, with its client header (auth ${auth})`, async () => {
      const site = startFixtureSite({ auth, persisted, clientHeader: true });
      try {
        const sent: { operationName: string; body: any; client?: string }[] = [];
        const { context, page } = await (async () => {
          const context = await browser.newContext();
          const page = await context.newPage();
          page.on("request", (r) => {
            if (r.url().endsWith("/graphql")) sent.push({ operationName: r.postDataJSON().operationName, body: r.postDataJSON(), client: r.headers()["apollographql-client-name"] });
          });
          await page.goto(auth === "login" ? `${site.loginUrl}/login?autologin=1` : `${site.url}/`);
          await page.waitForSelector("body[data-state=loaded]", { timeout: 10_000 });
          return { context, page };
        })();
        expect(await page.locator("#subscriptions tr").count()).toBe(4);
        await submitNote(page, "Ring efter kl. 17");
        await page.waitForSelector("#notes li:has-text('Ring efter kl. 17')");
        expect(site.notes().at(-1)!.text).toBe("Ring efter kl. 17");
        const queries = frontendQueries(NOTE_FORM);
        expect(sent.map((s) => s.operationName)).toEqual(["getAccount", "listSubscriptions", "addNote"]);
        for (const { operationName, body, client } of sent) {
          expect(Object.keys(body).sort()).toEqual(["extensions", "operationName", "variables"]);
          expect(body.extensions).toEqual({ persistedQuery: { version: 1, sha256Hash: sha256(queries[operationName]!) } });
          expect(client).toBe(GRAPHQL_CLIENT["apollographql-client-name"]);
        }
        await context.close();
      } finally {
        site.stop();
      }
    }, 30_000);
  }

  test("opt-in --next: a place's page and a group's page fetch their data routes and list the events; a group link leads to its page", async () => {
    const site = startFixtureSite({ auth: "none", next: true });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const place = PLACES[0]!;
      const [placeData] = await Promise.all([page.waitForResponse((r) => r.url().includes("/_next/data/")), page.goto(`${site.url}/find/${place.slug}`)]);
      expect(new URL(placeData.url()).pathname).toBe(`/_next/data/${NEXT_BUILD_ID}/en-US/find/${place.slug}.json`);
      await page.waitForSelector("body[data-state=loaded]", { timeout: 10_000 });
      const near = GROUPS.filter((g) => g.place === place.slug);
      expect(await page.locator("#events li").count()).toBe(GROUP_EVENTS.filter((e) => near.some((g) => g.urlname === e.group)).length);
      const group = near[0]!;
      const [groupData] = await Promise.all([page.waitForResponse((r) => r.url().includes("/_next/data/")), page.getByRole("link", { name: group.name }).first().click()]);
      expect(new URL(groupData.url()).pathname).toBe(`/_next/data/${NEXT_BUILD_ID}/en-US/${group.urlname}/events.json`);
      expect(new URL(page.url()).pathname).toBe(`/${group.urlname}/events`);
      await page.waitForSelector("body[data-state=loaded]", { timeout: 10_000 });
      expect(await page.locator("#events li").count()).toBe(GROUP_EVENTS.filter((e) => e.group === group.urlname).length);
    } finally {
      await context.close();
      site.stop();
    }
  }, 30_000);

  test("write-shape: the frontend sends the note as `body`, which the Contract's variables reject", () =>
    withExpected({ auth: "none", drift: "write-shape" }, async (site, x) => {
      const { context, page } = await open(site);
      const request = await submitNote(page, "ny form");
      const variables = request.postDataJSON().variables;
      expect(Object.keys(variables).sort()).toEqual(["accountId", "body"]);
      const parsed = x.ops.addNote.variables.safeParse(variables);
      expect(parsed.success).toBe(false);
      expect(parsed.error!.issues.map((i: any) => `${i.path.join(".")}:${i.code}`)).toEqual(["text:invalid_type"]);
      await page.waitForSelector("#notes li:has-text('ny form')");
      await context.close();
    }), 30_000);

  test("ui-change: the old trigger no longer finds the note form", () =>
    withExpected({ auth: "none", drift: "ui-change" }, async (site, x) => {
      const context = await browser.newContext({ baseURL: site.url });
      context.setDefaultTimeout(1_500);
      context.setDefaultNavigationTimeout(10_000);
      const page = await context.newPage();
      const error = await x.ops.addNote.trigger(page).then(() => null, (e: Error) => e);
      expect(error?.name).toBe("TimeoutError");
      expect(await page.getByLabel("Skriv en besked").count()).toBe(1);
      await context.close();
    }), 30_000);

  test("the frontend shows an error instead of data when the site rejects it", () =>
    withSite({ auth: "none", drift: "server-error" }, async (site) => {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(`${site.url}/`);
      await page.waitForSelector("body[data-state=error]", { timeout: 10_000 });
      expect(await page.locator("#subscriptions tr").count()).toBe(0);
      await context.close();
    }), 30_000);
});

describe.skipIf(!HAS_CHROME)("opt-in --webmcp: the account page's tools through the Starter's WebMCP transport (#247)", () => {
  const home = mkdtempSync(join(tmpdir(), "fixture-webmcp-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const SUMMARIES = INVOICES.map(({ lines: _lines, ...summary }) => summary);

  for (const auth of ["none", "login"] as const) {
    test(`--webmcp (auth ${auth}): list_invoices and add_note run with the page's own session; webmcp-schema renames add_note's input`, async () => {
      const site = startFixtureSite({ auth, webmcp: true });
      // The transport needs only the origin and the session's cookies: login's shop_sid, from which the page gets its
      // bearer; none's page sets its own CSRF cookie.
      const s: Site = { plugin: "shop", skill: `shop-${auth}`, repo: "acme/shop-plugin", version: "0.1.0", generatedWith: "0.1.0", origin: site.url, auth: "none", needsChrome: true };
      const cookie = auth === "login" ? (await loginHeaders(site)).cookie : undefined;
      const tools = webmcpTransport(s, { env: { SITE_CLI_TEST: "1", SITE_CLI_HOME: join(home, auth), SITE_CLI_CHROME: CHROME! } });
      try {
        expect(await tools.find("/", "list_invoices", cookie)).toMatchObject({ kind: "tool", tool: { inputSchema: { properties: { limit: { type: "integer" } } }, annotations: { readOnly: true, consequential: false } } });
        const added = await tools.find("/", "add_note", cookie);
        expect(added).toMatchObject({ kind: "tool", tool: { inputSchema: { properties: { text: { type: "string" } }, required: ["text"] }, annotations: { readOnly: false, consequential: true } } });
        const schema = (added as { tool: { inputSchema: unknown } }).tool.inputSchema;

        expect(await tools.invoke("/", "list_invoices", {}, cookie)).toEqual({ kind: "done", output: { invoices: SUMMARIES, total: INVOICES.length } });
        expect(await tools.invoke("/", "list_invoices", { limit: 1 }, cookie)).toEqual({ kind: "done", output: { invoices: SUMMARIES.slice(0, 1), total: INVOICES.length } });
        const note = await tools.invoke("/", "add_note", { text: "Ring efter kl. 17" }, cookie);
        expect(note).toMatchObject({ kind: "done", output: { text: "Ring efter kl. 17" } });
        expect(Object.keys((note as { output: object }).output).sort()).toEqual(["createdAt", "id", "text"]);
        expect(site.notes().at(-1)!.text).toBe("Ring efter kl. 17");

        await whileDrifted(site, "webmcp-schema", async () => {
          await tools.close(); // a fresh tab, so the page registers its tools anew
          const now = await tools.find("/", "add_note", cookie);
          const live = (now as { tool: { inputSchema: unknown } }).tool.inputSchema;
          expect(schemaDiff(schema, live, "inputSchema").map((d) => `${d.path}:${d.code}`).sort()).toEqual([
            "inputSchema.properties.note:added",
            "inputSchema.properties.text:removed",
            "inputSchema.required:changed",
          ]);
          const count = site.notes().length;
          // Called with the old input, the tool throws and adds nothing.
          expect(await tools.invoke("/", "add_note", { text: "x" }, cookie)).toEqual({ kind: "error" });
          expect(site.notes().length).toBe(count);
        });
      } finally {
        await tools.close();
        site.stop();
      }
    }, 90_000);
  }
});
