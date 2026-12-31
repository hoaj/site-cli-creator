// transport "browser" (#93): Operations sent from a tab of real Chrome on the site, through main's run().
// Skipped where Google Chrome is not installed (or SITE_CLI_SKIP_BROWSER=1).
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { run, type App } from "../src/main";
import { findChrome } from "../src/runtime/chrome";
import { browserTransport, chromeRequests } from "../src/runtime/transport";
import { defineCommand } from "../src/runtime/command";
import { defineOperation } from "../src/runtime/operation";
import { saveSession, stateDir } from "../src/runtime/session";
import { webmcpTransport } from "../src/runtime/webmcp";
import { client, failure as failureOf, fakeFetch, loginSite, makeDeps, makeSite, tempHome } from "./helpers";

const skip = !findChrome().path || process.env.SITE_CLI_SKIP_BROWSER === "1";
const home = tempHome();
/** What the site received: method, path, and whether the page's own cookie and the bearer came along. */
const received: { method: string; path: string; jsCookie: boolean; bearer: string | null; body: string }[] = [];
const csrf = new Set<string>();
let issued = 0;
let counted = 0;

/** A one-page site of its own (its front page behaves differently from the shared server's). */
function miniSite(front: () => Response, api: (req: Request) => Response): ReturnType<typeof Bun.serve> {
  const s = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/" ? front() : api(req)) });
  minis.push(s);
  return s;
}
const minis: ReturnType<typeof Bun.serve>[] = [];
const cookieOf = (req: Request, name: string) => new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.get("cookie") ?? "")?.[1];

const loginHost = Bun.serve({ port: 0, fetch: () => new Response("<form>sign in</form>", { headers: { "content-type": "text/html" } }) });
const server = Bun.serve({
  port: 0,
  async fetch(req): Promise<Response> {
    const url = new URL(req.url);
    const jsCookie = /(?:^|;\s*)js_ok=1(?:;|$)/.test(req.headers.get("cookie") ?? "");
    received.push({ method: req.method, path: url.pathname, jsCookie, bearer: req.headers.get("authorization"), body: req.method === "GET" ? "" : await req.text() });
    // The page sets a cookie in JavaScript, as anti-bot scripts do; the API refuses requests without it.
    // Each load also issues a new CSRF cookie (Set-Cookie), which a bootstrap reads.
    if (url.pathname === "/") {
      const token = `t${++issued}`;
      csrf.add(token);
      return new Response(`<!doctype html><script>document.cookie = "js_ok=1; path=/";</script>`, { headers: { "content-type": "text/html", "set-cookie": `csrf=${token}; Path=/` } });
    }
    if (url.pathname === "/account") return Response.redirect(`${loginHost.url.origin}/login`, 302);
    // An ISO-8859-1 page whose only charset is in the page (#108): its bytes, not UTF-8 text.
    if (url.pathname === "/latin1") {
      const page = '<html><head><meta http-equiv="Content-Type" content="text/html;charset=iso-8859-1"/></head><body><ul><li>København</li><li>Århus</li></ul></body></html>';
      return new Response(Uint8Array.from([...page].map((c) => c.charCodeAt(0))), { headers: { "content-type": "text/html" } });
    }
    if (!jsCookie) return new Response("blocked", { status: 403 });
    if (url.pathname === "/api/csrf") {
      const cookie = /(?:^|;\s*)csrf=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
      return cookie && csrf.has(cookie) && req.headers.get("x-csrf-token") === cookie ? Response.json({ id: "c", total: 1 }) : new Response("csrf", { status: 403 });
    }
    if (url.pathname === "/api/form") return received.at(-1)!.body === "grant=x" ? Response.json({ ok: true }) : new Response("no body", { status: 400 });
    if (url.pathname === "/api/counter") return Response.json({ id: String(++counted), total: 0 }, { headers: { "cache-control": "max-age=300" } });
    if (url.pathname === "/api/old-orders/7") return Response.redirect(`${server.url.origin}/api/orders/7`, 302);
    if (url.pathname === "/api/orders/7" && req.method === "GET") return Response.json({ id: "7", total: 5 });
    if (url.pathname === "/api/orders/7" && req.method === "PATCH") return Response.json({ ok: true });
    if (url.pathname === "/api/me") return req.headers.get("authorization") === "Bearer tok-1" ? Response.json({ id: "u-1" }) : new Response("", { status: 401 });
    if (url.pathname === "/api/private") return Response.redirect(`${loginHost.url.origin}/login?next=private`, 302);
    return new Response("not found", { status: 404 });
  },
});

afterAll(() => {
  server.stop(true);
  loginHost.stop(true);
  for (const s of minis) s.stop(true);
  home.cleanup();
});

const getOrder = (path: string) =>
  defineOperation({
    name: `GET ${path}`,
    effect: "read",
    rest: { method: "GET", path },
    variables: z.object({}),
    response: z.object({ id: z.string(), total: z.number() }),
  });
const renameOrder = defineOperation({
  name: "PATCH /api/orders/7",
  effect: "write",
  rest: { method: "PATCH", path: "/api/orders/7", body: (v) => ({ name: v.name }) },
  variables: z.object({ name: z.string() }),
  response: z.object({ ok: z.boolean() }),
});
const getMe = defineOperation({ name: "GET /api/me", effect: "read", rest: { method: "GET", path: "/api/me" }, variables: z.object({}), response: z.object({ id: z.string() }) });
const getPrivate = defineOperation({ name: "GET /api/private", effect: "read", rest: { method: "GET", path: "/api/private" }, variables: z.object({}), response: z.object({ id: z.string() }) });

const getTowns = defineOperation({
  name: "GET /latin1",
  effect: "read",
  rest: { method: "GET", path: "/latin1" },
  html: { fields: { towns: { css: "li", all: true } } },
  variables: z.object({}),
  response: z.object({ towns: z.array(z.string()) }),
});

const show = (name: string, op: ReturnType<typeof getOrder>) =>
  defineCommand({ name, summary: name, args: z.object({}), uses: [op], run: async (_a, ctx) => ctx.call(op, {}) });
const ops = { current: getOrder("/api/orders/7"), old: getOrder("/api/old-orders/7"), csrf: getOrder("/api/csrf"), counter: getOrder("/api/counter"), sid: getOrder("/api/sid"), ok: getOrder("/api/ok") };
const commands = [
  show("order show", ops.current),
  show("old show", ops.old),
  show("csrf show", ops.csrf),
  show("sid show", ops.sid),
  show("ok show", ops.ok),
  defineCommand({ name: "counter twice", summary: "twice", args: z.object({}), uses: [ops.counter], run: async (_a, ctx) => [await ctx.call(ops.counter, {}), await ctx.call(ops.counter, {})] }),
  defineCommand({ name: "order rename", summary: "rename", args: z.object({ name: z.string() }), uses: [renameOrder], run: async ({ name }, ctx) => ctx.call(renameOrder, { name }) }),
  defineCommand({ name: "me show", summary: "me", args: z.object({}), uses: [getMe], run: async (_a, ctx) => ctx.call(getMe, {}) }),
  defineCommand({ name: "private show", summary: "private", args: z.object({}), uses: [getPrivate], run: async (_a, ctx) => ctx.call(getPrivate, {}) }),
  defineCommand({ name: "town list", summary: "towns", args: z.object({}), uses: [getTowns], run: async (_a, ctx) => ctx.call(getTowns, {}) }),
];

let n = 0;
function app(overrides: Parameters<typeof makeSite>[0]): App {
  const site = makeSite({ skill: `shop${++n}`, origin: server.url.origin, needsChrome: true, ...overrides });
  return {
    site,
    operations: [...Object.values(ops), renameOrder, getMe, getPrivate, getTowns],
    commands,
    deps: { env: { SITE_CLI_HOME: `${home.dir}/${site.skill}`, SITE_CLI_TEST: "1", SITE_CLI_NONINTERACTIVE: "1" }, retryDelays: [], note: () => {} },
  };
}

test("an answer's raw headers that Chrome reports before the request's first event still reach that request (#285)", async () => {
  // CDP promises no order between the ExtraInfo events and the others, so they are played here in the unlucky one.
  const on: Record<string, (event: object) => void> = {};
  const cdp = { on: (name: string, listener: (event: object) => void) => (on[name] = listener), send: async () => ({}) };
  const requests = await chromeRequests({ newCDPSession: async () => cdp } as never, {} as never);
  const own = requests.follow("#tag");
  on["Network.responseReceivedExtraInfo"]!({ requestId: "1", statusCode: 200, headers: { "set-cookie": "a=1\nb=2" } });
  on["Network.requestWillBeSent"]!({ requestId: "1", type: "Fetch", request: { urlFragment: "#tag" } });
  on["Network.responseReceived"]!({ requestId: "1", hasExtraInfo: true, response: { status: 200 } });
  expect(await own.headers(100)).toEqual([["set-cookie", "a=1"], ["set-cookie", "b=2"]]);
  own.end();
});

describe.skipIf(skip)("transport browser", () => {
  test("plain fetch lacks the cookie the page sets in JavaScript, so the site's 403 is Drift", async () => {
    const { output, code } = await run(["order", "show"], app({}));
    expect(code).toBe(3);
    expect((output as any).error.fingerprint).toContain(":auth:");
  });

  test("transport browser sends the Operation from a tab on the site: the page's own cookie goes along", async () => {
    received.length = 0;
    const { output, code } = await run(["order", "show"], app({ transport: "browser" }));
    expect({ output, code }).toEqual({ output: { id: "7", total: 5 }, code: 0 });
    expect(received.find((r) => r.path === "/api/orders/7")).toMatchObject({ method: "GET", jsCookie: true });
  }, 60_000);

  test("an ISO-8859-1 page read from the tab keeps æ, ø and å: its bytes are decoded by its charset (#108)", async () => {
    // The page's Response.text() is always UTF-8, so the tab hands over the bytes instead.
    for (const transport of [undefined, "browser"] as const) {
      const { output, code } = await run(["town", "list"], app(transport ? { transport } : {}));
      expect({ output, code, transport }).toEqual({ output: { towns: ["København", "Århus"] }, code: 0, transport });
    }
  }, 60_000);

  test("a same-origin redirect is followed, as with fetch", async () => {
    const { output, code } = await run(["old", "show"], app({ transport: "browser" }));
    expect({ output, code }).toEqual({ output: { id: "7", total: 5 }, code: 0 });
  }, 60_000);

  test("a write with --confirm is sent once, with its JSON body", async () => {
    received.length = 0;
    const { output, code } = await run(["order", "rename", "--name", "New", "--confirm"], app({ transport: "browser" }));
    expect({ output, code }).toEqual({ output: { ok: true }, code: 0 });
    const patches = received.filter((r) => r.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ jsCookie: true, body: JSON.stringify({ name: "New" }) });
  }, 60_000);

  test("auth login: the session's bearer goes along; a redirect to a login host is a sign-out, and the refresh gets the profile (exit 4, not Drift or a bug)", async () => {
    const a = app({
      auth: "login",
      transport: "browser",
      login: { startUrl: `${server.url.origin}/account`, hosts: [loginHost.url.host], tokenRequest: "/api/me" },
    });
    saveSession(stateDir(a.site, a.deps!.env!), { headers: { authorization: "Bearer tok-1" }, ids: {}, savedAt: new Date().toISOString() });
    received.length = 0;
    expect(await run(["me", "show"], a)).toEqual({ output: { id: "u-1" }, code: 0 });
    expect(received.find((r) => r.path === "/api/me")).toMatchObject({ bearer: "Bearer tok-1", jsCookie: true });
    const { output, code } = await run(["private", "show"], a);
    expect((output as any).error.kind).toBe("session");
    expect(code).toBe(4);
  }, 90_000);

  test("a bootstrap's ctx.fetch reads Set-Cookie, sends a form body and follows a redirect by default, as fetch does (review)", async () => {
    const a = app({
      transport: "browser",
      bootstrap: async (ctx) => {
        const front = await ctx.fetch(`${ctx.origin}/`);
        const token = front.headers.getSetCookie().map((c) => c.split(";")[0]!).find((c) => c.startsWith("csrf="))?.slice("csrf=".length);
        if (!token) throw new Error("the front page set no csrf cookie");
        const form = await ctx.fetch(`${ctx.origin}/api/form`, { method: "POST", body: new URLSearchParams({ grant: "x" }) });
        if (form.status !== 200) throw new Error(`the form post answered ${form.status}`);
        const moved = await ctx.fetch(`${ctx.origin}/api/old-orders/7`);
        if (moved.status !== 200) throw new Error(`the redirect was not followed: ${moved.status}`);
        return { headers: { cookie: `csrf=${token}`, "x-csrf-token": token } };
      },
    });
    expect(await run(["csrf", "show"], a)).toEqual({ output: { id: "c", total: 1 }, code: 0 });
    expect(await run(["csrf", "show"], a)).toEqual({ output: { id: "c", total: 1 }, code: 0 }); // from session.json, front page loaded again
  }, 90_000);

  test("the session's cookies win over what the jar or the front page holds, as with plain fetch (review)", async () => {
    const mini = miniSite(
      () => new Response("<!doctype html><title>front</title>", { headers: { "content-type": "text/html", "set-cookie": "sid=stale; Path=/; Max-Age=3600" } }),
      (req) => Response.json({ id: cookieOf(req, "sid") ?? "none", total: 0 }),
    );
    const a = app({ origin: mini.url.origin, auth: "login", transport: "browser", login: { startUrl: `${mini.url.origin}/`, hosts: [loginHost.url.host], tokenRequest: "/api/" } });
    const dir = stateDir(a.site, a.deps!.env!);
    saveSession(dir, { headers: { cookie: "sid=A" }, ids: {} });
    expect(await run(["sid", "show"], a)).toEqual({ output: { id: "A", total: 0 }, code: 0 });
    saveSession(dir, { headers: { cookie: "sid=B" }, ids: {} });
    expect(await run(["sid", "show"], a)).toEqual({ output: { id: "B", total: 0 }, code: 0 });
  }, 90_000);

  test("Chrome's HTTP cache never answers in the site's place (review)", async () => {
    const { output, code } = await run(["counter", "twice"], app({ transport: "browser" }));
    expect(code).toBe(0);
    const [first, second] = output as { id: string }[];
    expect(first!.id).not.toBe(second!.id);
  }, 60_000);

  test("a bootstrap reads its CSRF cookie with ctx.cookies() although the tab's own page load already took it (#95, cold read)", async () => {
    // Like many sites, the front page sets the cookie only when the browser lacks it.
    const tokens = new Set<string>();
    const mini = miniSite(
      () => new Response("<!doctype html><title>front</title>", { headers: { "content-type": "text/html" } }),
      (req) => {
        const path = new URL(req.url).pathname;
        if (path === "/start") {
          if (cookieOf(req, "csrf")) return new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
          const t = `t${tokens.size + 1}`;
          tokens.add(t);
          return new Response("<!doctype html>", { headers: { "content-type": "text/html", "set-cookie": `csrf=${t}; Path=/` } });
        }
        const c = cookieOf(req, "csrf");
        return c && tokens.has(c) && req.headers.get("x-csrf-token") === c ? Response.json({ id: "ok", total: 0 }) : new Response("csrf", { status: 403 });
      },
    );
    const a = app({
      origin: mini.url.origin,
      transport: "browser",
      bootstrap: async (ctx) => {
        await ctx.fetch(`${ctx.origin}/start`); // the tab may have loaded it already
        await ctx.fetch(`${ctx.origin}/start`); // now it surely has: no Set-Cookie this time
        const token = (await ctx.cookies()).csrf;
        if (!token) throw new Error("no csrf cookie");
        return { headers: { cookie: `csrf=${token}`, "x-csrf-token": token } };
      },
    });
    expect(await run(["ok", "show"], a)).toEqual({ output: { id: "ok", total: 0 }, code: 0 });
  }, 60_000);

  test("ctx.cookies() holds a cookie the page load set on a narrower Path, as an XSRF cookie on /api (review 3)", async () => {
    const mini = miniSite(
      () => new Response("<!doctype html><title>front</title>", { headers: { "content-type": "text/html", "set-cookie": "xsrf=x1; Path=/api" } }),
      (req) => (cookieOf(req, "xsrf") === "x1" && req.headers.get("x-xsrf") === "x1" ? Response.json({ id: "ok", total: 0 }) : new Response("xsrf", { status: 403 })),
    );
    const a = app({
      origin: mini.url.origin,
      transport: "browser",
      bootstrap: async (ctx) => {
        const token = (await ctx.cookies()).xsrf;
        if (!token) throw new Error("no xsrf cookie");
        return { headers: { "x-xsrf": token } };
      },
    });
    expect(await run(["ok", "show"], a)).toEqual({ output: { id: "ok", total: 0 }, code: 0 });
  }, 60_000);

  test("ctx.cookies() on a site Chrome cannot load is a network failure, not an empty jar the hook takes for a bug (#95, review)", async () => {
    // A listener that closes every connection as it opens: Chrome gets a real dropped connection, not a port its policy
    // refuses (port 9 is on Chrome's restricted list: net::ERR_UNSAFE_PORT before any TCP attempt). The port stays held
    // while the test runs, so a parallel file cannot take it the way it could a freed one.
    const dropper = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (s) => void s.end(), data() {} } });
    try {
      const a = app({
        origin: `http://127.0.0.1:${dropper.port}`,
        transport: "browser",
        bootstrap: async (ctx) => {
          const token = (await ctx.cookies()).csrf;
          if (!token) throw new Error("no csrf cookie");
          return { headers: { cookie: `csrf=${token}` } };
        },
      });
      const r = await run(["ok", "show"], a);
      expect(r.code).toBe(5);
      expect((r.output as { error: { kind: string } }).error.kind).toBe("network");
    } finally {
      dropper.stop(true);
    }
  }, 60_000);

  test("a front page whose load event never fires still gives a tab to send from (#230)", async () => {
    const stuck = Bun.serve({
      port: 0,
      idleTimeout: 0, // Bun would close the idle connection after 10 s, and `load` would fire
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/") return new Response(`<!doctype html><script>document.cookie = "ok=1; path=/";</script><link rel="stylesheet" href="/never-answers"><script></script>`, { headers: { "content-type": "text/html" } });
        if (pathname === "/never-answers") return new Promise<Response>(() => {});
        return cookieOf(req, "ok") === "1" ? Response.json({ id: "ok", total: 0 }) : new Response("blocked", { status: 403 });
      },
    });
    minis.push(stuck);
    expect(await run(["ok", "show"], app({ origin: stuck.url.origin, transport: "browser" }))).toEqual({ output: { id: "ok", total: 0 }, code: 0 });
  }, 60_000);

  test("a slow front page is waited for: nothing is sent before its load event has set the site's cookie (#232, review)", async () => {
    const slow = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch: async (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/") return new Response(`<!doctype html><img src="/slow"><script>onload = () => { document.cookie = "ok=1; path=/"; };</script>`, { headers: { "content-type": "text/html" } });
        if (pathname === "/slow") return Bun.sleep(17_000).then(() => new Response("", { status: 404 }));
        return cookieOf(req, "ok") === "1" ? Response.json({ id: "ok", total: 0 }) : new Response("blocked", { status: 403 });
      },
    });
    minis.push(slow);
    expect(await run(["ok", "show"], app({ origin: slow.url.origin, transport: "browser" }))).toEqual({ output: { id: "ok", total: 0 }, code: 0 });
  }, 60_000);

  /** A browser transport of its own on the shared server, with localhost as a site.redirectHosts host, and what it noted. */
  const sisterTransport = () => {
    const notes: string[] = [];
    const site = makeSite({ skill: `shop${++n}`, origin: server.url.origin, needsChrome: true, transport: "browser", redirectHosts: /localhost/ });
    return { notes, t: browserTransport(site, { env: { SITE_CLI_HOME: `${home.dir}/${site.skill}`, SITE_CLI_TEST: "1" }, note: (m) => notes.push(m) }) };
  };
  /** An https origin on localhost that nothing listens on. */
  const closedSister = () => {
    const s = Bun.serve({ port: 0, fetch: () => new Response("") });
    const { port } = s; // read before stop(), which sets it to 0
    s.stop(true);
    return `https://localhost:${port}`;
  };

  test("a request with credentials same-origin goes from the origin's tab without cookies, so an API host that allows any origin but no credentials answers it (#263, review)", async () => {
    const apiGot: (string | null)[] = [];
    // localhost on another port than the site's: the request crosses origins.
    const api = Bun.serve({ port: 0, fetch: (req) => (apiGot.push(req.headers.get("cookie")), Response.json({ id: "a", total: 1 }, { headers: { "access-control-allow-origin": "*" } })) });
    minis.push(api);
    const site = makeSite({ skill: `shop${++n}`, origin: server.url.origin, needsChrome: true, transport: "browser" });
    const t = browserTransport(site, { env: { SITE_CLI_HOME: `${home.dir}/${site.skill}`, SITE_CLI_TEST: "1" }, note: () => {} });
    try {
      expect((await t.fetch(`${api.url.origin}/api/items`, { headers: { cookie: "sid=1" }, credentials: "same-origin" })).status).toBe(200);
      expect(apiGot).toEqual([null]);
      expect((await t.cookies()).sid).toBe("1"); // the cookie header still seeded the origin's tab
      await expect(t.fetch(`${api.url.origin}/api/items`)).rejects.toMatchObject({ code: "browser-TypeError" });
    } finally {
      await t.close();
    }
  }, 60_000);

  test("the Session's cookies are set for another host of the site's domain only for a request with credentials include, never for one that leaves credentials unset, as a hook's ctx.fetch does (#263, review)", async () => {
    const apiGot: (string | null)[] = [];
    const api = Bun.serve({
      port: 0,
      fetch: (req) => (apiGot.push(req.headers.get("cookie")), Response.json({}, { headers: { "access-control-allow-origin": req.headers.get("origin") ?? "*", "access-control-allow-credentials": "true" } })),
    });
    minis.push(api);
    // Chrome resolves every *.localhost to this machine: a site on shop.localhost and a host of its domain, same-site.
    const origin = `http://shop.localhost:${server.port}`;
    const sister = `http://api.shop.localhost:${api.port}/api/items`;
    const site = makeSite({ skill: `shop${++n}`, origin, needsChrome: true, transport: "browser" });
    const t = browserTransport(site, { env: { SITE_CLI_HOME: `${home.dir}/${site.skill}`, SITE_CLI_TEST: "1" }, note: () => {} });
    try {
      expect((await t.fetch(sister, { headers: { cookie: "sid=1" } })).status).toBe(200);
      expect((await t.fetch(sister, { headers: { cookie: "sid=1" }, credentials: "include" })).status).toBe(200);
      expect(apiGot).toEqual([null, "sid=1"]);
    } finally {
      await t.close();
    }
  }, 60_000);

  test("a write to a site.redirectHosts host goes from the site's tab, as the site's pages send it: only a read gets that host's tab (review)", async () => {
    const { notes, t } = sisterTransport();
    const sister = closedSister();
    try {
      await expect(t.fetch(`${sister}/api/x`, { method: "POST", body: "a=1" })).rejects.toMatchObject({ code: "browser-TypeError" });
      expect(notes.filter((m) => m.startsWith(`opening ${sister}`))).toEqual([]);
    } finally {
      await t.close();
    }
  }, 60_000);

  test("a site.redirectHosts host whose front page does not load fails that request only: the site's tab stays open (review)", async () => {
    const { notes, t } = sisterTransport();
    try {
      expect((await t.fetch(`${server.url.origin}/api/orders/7`)).status).toBe(200);
      await expect(t.fetch(`${closedSister()}/api/x`)).rejects.toMatchObject({ code: "browser-page" });
      expect((await t.fetch(`${server.url.origin}/api/orders/7`)).status).toBe(200);
      expect(notes.filter((m) => m.startsWith(`opening ${server.url.origin} `))).toHaveLength(1);
    } finally {
      await t.close();
    }
  }, 60_000);

  // openssl and a #!/bin/sh wrapper: not on every machine a plugin's tests run on.
  test.skipIf(process.platform === "win32" || !Bun.which("openssl"))("a read the site redirects to a site.redirectHosts host is sent from a tab on that host, so it needs no CORS and passes its own wall (#246)", async () => {
    // site.redirectHosts is https only: two https servers with a certificate of the test's own, and a Chrome that takes it.
    const dir = join(home.dir, "tls");
    mkdirSync(dir, { recursive: true });
    const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost"]);
    expect(made.exitCode).toBe(0);
    const tls = { cert: readFileSync(join(dir, "cert.pem"), "utf8"), key: readFileSync(join(dir, "key.pem"), "utf8") };
    const chrome = join(dir, "chrome");
    writeFileSync(chrome, `#!/bin/sh\nexec "${findChrome().path}" --ignore-certificate-errors "$@"\n`);
    chmodSync(chrome, 0o755);
    // Each host's front page sets its own cookie in JavaScript, and its API refuses a request without it; the sister
    // host sends no CORS headers, as a site's country domain does not.
    const walled = (api: (req: Request, url: URL) => Response) => (req: Request) => {
      const url = new URL(req.url);
      if (url.pathname === "/") return new Response(`<!doctype html><script>document.cookie = "ok=1; path=/";</script>`, { headers: { "content-type": "text/html" } });
      return cookieOf(req, "ok") === "1" ? api(req, url) : new Response("blocked", { status: 403 });
    };
    const sisterGot: string[] = [];
    const sister = Bun.serve({ port: 0, tls, fetch: walled((req, url) => (sisterGot.push(`${req.method} ${url.pathname}`), Response.json({ id: "on-sister", total: 2 }))) });
    minis.push(sister);
    const site = Bun.serve({ port: 0, tls, fetch: walled((_req, url) => Response.redirect(`https://localhost:${sister.port}${url.pathname}`, 301)) });
    minis.push(site);
    const a = app({ origin: `https://127.0.0.1:${site.port}`, transport: "browser", redirectHosts: /localhost/ });
    a.deps = { ...a.deps, env: { ...a.deps!.env, SITE_CLI_CHROME: chrome } };
    expect(await run(["ok", "show"], a)).toEqual({ output: { id: "on-sister", total: 2 }, code: 0 });
    expect(sisterGot.filter((r) => r.includes("/api/"))).toEqual(["GET /api/ok"]); // once: no CORS failure, no retry
  }, 60_000);

  test("a front page that reloads itself once its script has run is waited for (review)", async () => {
    const mini = miniSite(
      () =>
        new Response(`<!doctype html><script>if (!document.cookie.includes("ok=1")) setTimeout(() => { document.cookie = "ok=1; path=/"; location.reload(); }, 300);</script>`, {
          headers: { "content-type": "text/html" },
        }),
      (req) => (cookieOf(req, "ok") === "1" ? Response.json({ id: "ok", total: 0 }) : new Response("<title>Just a moment...</title>", { status: 403, headers: { "content-type": "text/html" } })),
    );
    expect(await run(["ok", "show"], app({ origin: mini.url.origin, transport: "browser" }))).toEqual({ output: { id: "ok", total: 0 }, code: 0 });
  }, 60_000);

  test("two requests of one URL sent at once from a tab each get their own redirect and their own headers, with site.never or without (#285)", async () => {
    // The site holds the two requests of a path until both have come, so Chrome reports both answers together.
    const held = new Map<string, (() => void)[]>();
    const together = (path: string) =>
      new Promise<void>((resolve) => {
        const list = [...(held.get(path) ?? []), resolve];
        held.set(path, list);
        if (list.length === 2) {
          held.delete(path);
          for (const go of list) go();
        }
        setTimeout(resolve, 5_000); // a request that never gets its pair still answers
      });
    const pair = Bun.serve({
      port: 0,
      async fetch(req) {
        const { pathname } = new URL(req.url);
        if (pathname === "/") return new Response("<!doctype html><title>front</title>", { headers: { "content-type": "text/html" } });
        const who = req.headers.get("x-who") ?? "none";
        await together(pathname);
        if (pathname === "/hop") return new Response(null, { status: 302, headers: { location: `/to/${who}` } });
        return Response.json({ who }, { headers: { "set-cookie": `who=${who}; Path=/` } });
      },
    });
    minis.push(pair);
    // Three rounds each, in a tab without site.never and in one with it: until #285 the two read Chrome's network differently.
    const got: Record<string, unknown[]> = {};
    for (const [tab, never] of [["plain", []], ["guarded", [{ path: "/never-sent", why: "planted" }]]] as const) {
      const site = makeSite({ skill: `shop${++n}`, origin: pair.url.origin, needsChrome: true, transport: "browser", never: [...never] });
      const t = browserTransport(site, { env: { SITE_CLI_HOME: `${home.dir}/${site.skill}`, SITE_CLI_TEST: "1" }, note: () => {} });
      try {
        for (let round = 0; round < 3; round++) {
          const hops = await Promise.all(["A", "B"].map((who) => t.fetch(`${pair.url.origin}/hop`, { redirect: "manual", headers: { "x-who": who } })));
          (got[`${tab} redirects`] ??= []).push(hops.map((r) => `${r.status} ${r.headers.get("location")}`));
          const answers = await Promise.all(["A", "B"].map((who) => t.fetch(`${pair.url.origin}/who`, { headers: { "x-who": who } })));
          (got[`${tab} set-cookie`] ??= []).push(answers.map((r) => r.headers.getSetCookie().join()));
        }
      } finally {
        await t.close();
      }
    }
    const redirects = Array(3).fill(["302 /to/A", "302 /to/B"]);
    const cookies = Array(3).fill(["who=A; Path=/", "who=B; Path=/"]);
    expect(got).toEqual({ "plain redirects": redirects, "plain set-cookie": cookies, "guarded redirects": redirects, "guarded set-cookie": cookies });
  }, 90_000);

  test("the tab's own page sends nothing site.never forbids: its scripts' calls and their redirect hops are aborted and noted once, it opens no popup, and the Operation's redirect still comes through (#276)", async () => {
    const got: string[] = [];
    const mini = miniSite(
      () =>
        new Response(`<!doctype html><script>document.cookie = "ok=1; path=/"; fetch("/log", { method: "POST", body: "x" }); fetch("/log", { method: "POST", body: "y" }); fetch("/hop"); window.open("/pop");</script>`, {
          headers: { "content-type": "text/html" },
        }),
      (req) => {
        const { pathname } = new URL(req.url);
        got.push(`${req.method} ${pathname}`);
        if (pathname === "/hop") return Response.redirect(`${mini.url.origin}/track`, 302);
        if (pathname === "/pop") return new Response(`<!doctype html><script>fetch("/hop-pop");</script>`, { headers: { "content-type": "text/html" } });
        if (pathname === "/hop-pop") return Response.redirect(`${mini.url.origin}/track-pop`, 302);
        if (pathname === "/api/old-orders/7") return Response.redirect(`${mini.url.origin}/api/orders/7`, 302);
        if (pathname === "/api/orders/7") return Response.json({ id: "7", total: 5 });
        return new Response(null, { status: 204 });
      },
    );
    const notes: string[] = [];
    const a = app({ origin: mini.url.origin, transport: "browser", never: [{ method: "POST", path: "/log", why: "planted" }, { path: "/track*", why: "planted" }] });
    a.deps = { ...a.deps, note: (m) => notes.push(m) };
    expect(await run(["old", "show"], a)).toEqual({ output: { id: "7", total: 5 }, code: 0 });
    expect(got.filter((r) => r.startsWith("GET /api/"))).toEqual(["GET /api/old-orders/7", "GET /api/orders/7"]); // each once: Chrome followed no hop itself
    expect(got).toContain("GET /hop");
    expect(got.filter((r) => r.includes("pop"))).toEqual([]);
    expect(got.filter((r) => r === "POST /log" || r.startsWith("GET /track"))).toEqual([]);
    const refused = notes.filter((m) => m.includes("site.never"));
    expect(refused.filter((m) => m.includes(`POST ${mini.url.host}/log`))).toHaveLength(1);
    expect(refused.filter((m) => m.includes(`GET ${mini.url.host}/track`))).toHaveLength(1);
  }, 60_000);
});

describe.skipIf(skip)("WebMCP Operations (#247)", () => {
  /** What the tools' page sent the site: the notes the write tool added, and the cookie every API request carried. */
  const notes: string[] = [];
  const cookies: (string | undefined)[] = [];
  const TOOLS_PAGE = `<!doctype html><script>
// find_notes registers late, as a page whose tools come from a script that runs after load.
setTimeout(() => document.modelContext.registerTool({
  name: "find_notes", description: "Finds notes.",
  inputSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"] },
  async execute({ word }) { const r = await fetch("/api/notes?word=" + encodeURIComponent(word)); return r.json(); },
}), 300);
document.modelContext.registerTool({
  name: "add_note", description: "Adds a note.",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  annotations: { readOnlyHint: false },
  async execute({ text }) { const r = await fetch("/api/notes", { method: "POST", body: text }); return r.json(); },
});
</script>`;
  const site = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/notes") return new Response(TOOLS_PAGE, { headers: { "content-type": "text/html" } });
      cookies.push(cookieOf(req, "sid"));
      if (url.pathname === "/api/notes" && req.method === "POST") {
        notes.push(await req.text());
        return Response.json({ id: `n-${notes.length}` });
      }
      if (url.pathname === "/api/notes") return Response.json({ notes: [{ id: "n-0", word: url.searchParams.get("word") }] });
      return new Response("not found", { status: 404 });
    },
  });
  minis.push(site);

  const input = (name: string) => ({ type: "object", properties: { [name]: { type: "string" } }, required: [name] });
  const findNotes = defineOperation({
    name: "find_notes",
    effect: "read",
    webmcp: { page: "/notes", tool: "find_notes", inputSchema: input("word") },
    variables: z.object({ word: z.string().min(1) }),
    response: z.object({ notes: z.array(z.object({ id: z.string(), word: z.string() })) }),
    needs: { word: { value: "planted" } },
  });
  const addNote = defineOperation({
    name: "add_note",
    effect: "write",
    webmcp: { page: "/notes", tool: "add_note", inputSchema: input("text") },
    variables: z.object({ text: z.string().min(1) }),
    response: z.object({ id: z.string() }),
  });
  const toolApp = (operations = [findNotes, addNote]): App => {
    const s = makeSite({ skill: `tools${++n}`, origin: site.url.origin, needsChrome: true, bootstrap: async () => ({ headers: { cookie: "sid=s-1" } }) });
    return {
      site: s,
      operations,
      commands: [
        defineCommand({ name: "note find", summary: "find", args: z.object({ word: z.string() }), uses: [findNotes], run: async ({ word }, ctx) => ctx.call(findNotes, { word }) }),
        defineCommand({ name: "note add", summary: "add", args: z.object({ text: z.string() }), uses: [addNote], run: async ({ text }, ctx) => ctx.call(addNote, { text }) }),
      ],
      deps: { env: { SITE_CLI_HOME: `${home.dir}/${s.skill}`, SITE_CLI_TEST: "1", SITE_CLI_NONINTERACTIVE: "1" }, retryDelays: [], note: () => {} },
    };
  };

  test("a read calls the page's tool from headless Chrome, once the page has registered it, with the session's cookies; its result is parsed", async () => {
    cookies.length = 0;
    expect(await run(["note", "find", "--word", "planted"], toolApp())).toEqual({ output: { notes: [{ id: "n-0", word: "planted" }] }, code: 0 });
    expect(cookies).toEqual(["s-1"]);
  }, 60_000);

  test("a write is a dry run that opens nothing without --confirm; with it the tool runs once", async () => {
    notes.length = 0;
    const dry = await run(["note", "add", "--text", "planted"], toolApp());
    expect(dry).toEqual({ output: { dryRun: true, would: { operation: "add_note", variables: { text: "planted" } } }, code: 0 });
    expect(notes).toEqual([]);
    expect(await run(["note", "add", "--text", "planted", "--confirm"], toolApp())).toEqual({ output: { id: "n-1" }, code: 0 });
    expect(notes).toEqual(["planted"]);
  }, 60_000);

  test("check compares each tool with its Contract and calls only the read; a changed inputSchema is Drift by path (exit 3), and the write is never called", async () => {
    notes.length = 0;
    expect(await run(["check"], toolApp())).toEqual({
      output: { ok: true, operations: [{ operation: "find_notes", effect: "read", status: "ok" }, { operation: "add_note", effect: "write", status: "ok" }] },
      code: 0,
    });
    const stale = defineOperation({ ...addNote, webmcp: { ...addNote.webmcp!, inputSchema: input("body") } });
    const { output, code } = await run(["check"], toolApp([findNotes, stale]));
    expect(code).toBe(3);
    const drifts = (output as any).error.drifts as { fingerprint: string }[];
    expect(drifts).toHaveLength(1);
    expect(drifts[0]!.fingerprint).toEndWith(":add_note:webmcp:inputSchema.properties.body:removed");
    expect(notes).toEqual([]);
  }, 90_000);

  test("a user's write whose tool's inputSchema changed is the same Drift by path as check's (exit 3), and the tool is never called", async () => {
    notes.length = 0;
    const stale = defineOperation({ ...addNote, webmcp: { ...addNote.webmcp!, inputSchema: input("body") } });
    const app = toolApp([findNotes, stale]);
    app.commands = [defineCommand({ name: "note add", summary: "add", args: z.object({ text: z.string() }), uses: [stale], run: async ({ text }, ctx) => ctx.call(stale, { text }) })];
    const { output, code } = await run(["note", "add", "--text", "planted", "--confirm"], app);
    expect(code).toBe(3);
    const error = (output as any).error;
    expect(error.fingerprint).toEndWith(":add_note:webmcp:inputSchema.properties.body:removed");
    expect(error.writeNotResent).toBeUndefined();
    expect(notes).toEqual([]);
  }, 60_000);
});

describe.skipIf(skip)("WebMCP Operations: what the site says on the tool's page (#247 review)", () => {
  /** find_notes, registered by a page; its execute fetches `api` and throws on an error answer, as a page's own tool does. */
  const tool = (api: string) => `document.modelContext.registerTool({
  name: "find_notes", description: "Finds notes.",
  inputSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"] },
  async execute() { const r = await fetch("${api}"); if (!r.ok) throw new Error("failed"); return r.json(); },
});`;
  const html = (script: string, status = 200) => new Response(`<!doctype html><script>${script}</script>`, { status, headers: { "content-type": "text/html" } });
  const signedIn = (req: Request) => cookieOf(req, "sid") === "new";
  const challenge = (script: string, status: number) => {
    const res = html(script, status);
    res.headers.set("x-amzn-waf-action", "challenge");
    return res;
  };
  const site = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/down") return html("", 503);
      if (path === "/tool-down") return html(tool("/api/down"));
      if (path === "/api/down") return new Response("down", { status: 503 });
      if (path === "/login") return html("");
      // An SPA shell: signed out, its script sends the user to the sign-in page after load; signed in, it registers the tool.
      if (path === "/spa") return html(`setTimeout(() => { if (!document.cookie.includes("sid=new")) location.href = "/login"; else { ${tool("/api/notes")} } }, 200);`);
      // One whose API refuses an expired sign-in with 401, after which it registers nothing.
      if (path === "/spa-401") return html(`fetch("/api/me").then((r) => { if (r.ok) { ${tool("/api/notes")} } });`);
      if (path === "/api/me") return signedIn(req) ? Response.json({ id: "u-1" }) : new Response("", { status: 401 });
      if (path === "/api/notes") return Response.json({ notes: [] });
      // A bot protection's challenge in place of the page: its script fetches a token, sets it as a cookie and reloads.
      if (path === "/waf" || path === "/waf-403-gone") {
        if (cookieOf(req, "waf") === "solved") return html(path === "/waf" ? tool("/api/notes") : "");
        const solve = `setTimeout(() => fetch("/api/token", { method: "POST" }).then(() => { document.cookie = "waf=solved; path=/"; location.reload(); }), 200);`;
        return challenge(solve, path === "/waf" ? 202 : 403);
      }
      if (path === "/waf-stuck") return challenge("", 202);
      if (path === "/api/token") return Response.json({});
      return new Response("not found", { status: 404 });
    },
  });
  minis.push(site);

  const findOn = (page: string) =>
    defineOperation({
      name: "find_notes",
      effect: "read",
      webmcp: { page, tool: "find_notes", inputSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"] } },
      variables: z.object({ word: z.string().min(1) }),
      response: z.object({ notes: z.array(z.unknown()) }),
    });
  /** A Client whose tools run in real Chrome; its plain fetch is never used, and its sign-in answers with `logins`. */
  const toolClient = (s: ReturnType<typeof makeSite>, logins: Array<Record<string, string> | null> = []) => {
    const dir = `${home.dir}/review${++n}`;
    const d = makeDeps(fakeFetch(() => new Response("unexpected", { status: 500 })).fetch, dir, logins);
    const tools = webmcpTransport(s, { env: { SITE_CLI_HOME: dir, SITE_CLI_TEST: "1" } });
    return { c: client(s, { ...d.deps, webmcp: tools }), tools, loginCalls: d.loginCalls, dir };
  };

  test("a tool's page the site answers with 503 is network after the retries, not webmcp Drift; so is a tool whose own request got 503", async () => {
    for (const page of ["/down", "/tool-down"]) {
      const { c, tools } = toolClient(makeSite({ origin: site.url.origin, needsChrome: true }));
      try {
        const e = await failureOf(c.call(findOn(page), { word: "planted" }));
        expect([page, e.kind, e.fingerprint]).toEqual([page, "network", undefined]);
        expect(e.message).toContain("503");
      } finally {
        await tools.close();
      }
    }
  }, 120_000);

  test("a challenge the tool's page solves and reloads past is no block: the tool is called; one it stays on is blocked aws-waf", async () => {
    const solved = toolClient(makeSite({ origin: site.url.origin, needsChrome: true }));
    try {
      expect(await solved.c.call(findOn("/waf"), { word: "planted" })).toEqual({ notes: [] });
    } finally {
      await solved.tools.close();
    }
    const stuck = toolClient(makeSite({ origin: site.url.origin, needsChrome: true }));
    try {
      const e = await failureOf(stuck.c.call(findOn("/waf-stuck"), { word: "planted" }));
      expect([e.kind, e.details.blocked]).toEqual(["network", "aws-waf"]);
    } finally {
      await stuck.tools.close();
    }
  }, 120_000);

  test("a solved challenge's 403 is not held against the page it reloaded to: a tool that page lacks is webmcp Drift (missing), not blocked", async () => {
    const { c, tools } = toolClient(makeSite({ origin: site.url.origin, needsChrome: true }));
    try {
      const e = await failureOf(c.call(findOn("/waf-403-gone"), { word: "planted" }));
      expect([e.kind, e.details.blocked]).toEqual(["drift", undefined]);
    } finally {
      await tools.close();
    }
  }, 120_000);

  for (const page of ["/spa", "/spa-401"]) {
    test(`a page that signs the user out after load (${page}): signed out, so the sign-in is renewed and the tool called again`, async () => {
      const s = loginSite({ origin: site.url.origin });
      s.login = { ...s.login!, startUrl: `${site.url.origin}/login`, hosts: [], paths: ["/login"] };
      const { c, tools, loginCalls, dir } = toolClient(s, [{ cookie: "sid=new" }]);
      saveSession(dir, { headers: { cookie: "sid=old" }, ids: { customerId: "C-1" } });
      try {
        expect(await c.call(findOn(page), { word: "planted" })).toEqual({ notes: [] });
        expect(loginCalls).toEqual([true]);
      } finally {
        await tools.close();
      }
    }, 120_000);
  }
});

describe.skipIf(skip)("WebMCP Operations: a tab used again, and a sign-in wall (#247 review)", () => {
  const html = (body: string) => new Response(`<!doctype html>${body}`, { headers: { "content-type": "text/html" } });
  /** A tool whose execute fetches `api` (and returns all the same, whatever it got), or fetches nothing. */
  const register = (name: string, api?: string) => `document.modelContext.registerTool({
  name: "${name}", description: "Planted.", inputSchema: { type: "object", properties: {} },
  async execute() { ${api ? `await fetch("${api}").catch(() => {});` : ""} return { ok: true }; },
});`;
  const site = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/tools") return html(`<script>${register("forbidden", "/api/forbidden")}${register("plain")}${register("down", "/api/down")}</script>`);
      if (path === "/api/forbidden") return Response.json({});
      if (path === "/api/down") return new Response("down", { status: 503 });
      // A signed-out visitor's sign-in wall: sent there by a script after load, or shown in place of the page.
      if (path === "/walled") return html(`<script>setTimeout(() => (location.href = "/wall"), 200);</script>`);
      if (path === "/wall") return html(`<form id="wall_form">sign in</form>`);
      if (path === "/wall-shown") return html(`<form id="wall_form">sign in</form>`);
      return new Response("not found", { status: 404 });
    },
  });
  minis.push(site);
  const env = () => ({ SITE_CLI_HOME: `${home.dir}/reuse${++n}`, SITE_CLI_TEST: "1" });

  test("a call on the same page after one that met a site.never request, or a 5xx, reports only its own: another tool is called, a missing one is missing", async () => {
    const s = makeSite({ origin: site.url.origin, needsChrome: true, never: [{ path: "/api/forbidden*", why: "planted" }] });
    const tools = webmcpTransport(s, { env: env() });
    try {
      expect(await tools.invoke("/tools", "forbidden", {})).toMatchObject({ kind: "never", called: true });
      expect((await tools.invoke("/tools", "plain", {})).kind).toBe("done");
      expect((await tools.invoke("/tools", "down", {})).kind).toBe("done");
      expect(await tools.find("/tools", "gone")).toEqual({ kind: "missing" });
      // A request site.never forbids during the call at hand is still reported.
      expect(await tools.invoke("/tools", "forbidden", {})).toMatchObject({ kind: "never", called: true });
    } finally {
      await tools.close();
    }
  }, 90_000);

  for (const page of ["/walled", "/wall-shown"]) {
    test(`an auth "none" tool page that ends on site.signInWall (${page}) is network with blocked sign-in-wall, not webmcp Drift`, async () => {
      const s = makeSite({ origin: site.url.origin, needsChrome: true, signInWall: { paths: ["/wall"], selector: "form#wall_form" } });
      const tools = webmcpTransport(s, { env: env() });
      const d = makeDeps(fakeFetch(() => new Response("unexpected", { status: 500 })).fetch, `${home.dir}/wall${++n}`);
      const op = defineOperation({
        name: "find_notes",
        effect: "read",
        webmcp: { page, tool: "find_notes", inputSchema: { type: "object", properties: {} } },
        variables: z.object({}),
        response: z.object({}),
      });
      try {
        const e = await failureOf(client(s, { ...d.deps, webmcp: tools }).call(op, {}));
        expect([e.kind, e.details.blocked, e.fingerprint]).toEqual(["network", "sign-in-wall", undefined]);
      } finally {
        await tools.close();
      }
    }, 60_000);
  }
});
