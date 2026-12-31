// Fakes for driving the runtime without a site, Chrome or the user's home dir.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Client, type Deps } from "../src/runtime/call";
import { defineCommand } from "../src/runtime/command";
import { Failure } from "../src/runtime/envelope";
import type { McpServer } from "../src/runtime/mcp";
import { defineOperation } from "../src/runtime/operation";
import { defineSite, type SiteConfig } from "../src/runtime/site";
import type { App } from "../src/main";

export const ORIGIN = "https://shop.example.test";
export const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";

export function tempHome(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "site-cli-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function makeSite(overrides: Partial<SiteConfig> = {}) {
  return defineSite({
    plugin: "acme",
    skill: "shop",
    repo: "acme/acme-plugin",
    version: "1.2.3",
    generatedWith: "0.1.0",
    origin: ORIGIN,
    graphqlPath: "/graphql",
    auth: "none",
    needsChrome: false,
    ...overrides,
  });
}

export function loginSite(overrides: Partial<SiteConfig> = {}) {
  return makeSite({
    auth: "login",
    needsChrome: true,
    login: { startUrl: `${ORIGIN}/account`, hosts: ["login.example.test"], tokenRequest: "/graphql", postLogin: async () => ({ customerId: "C-1" }) },
    ...overrides,
  });
}

export type Recorded = { method: string; url: string; headers: Record<string, string>; body: any; credentials?: RequestCredentials };
type Handler = (req: Recorded) => Response | Promise<Response>;

/** A fake fetch that records every request and answers from `handler`. */
export function fakeFetch(handler: Handler) {
  const calls: Recorded[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const raw = typeof init?.body === "string" ? init.body : undefined;
    let body: any = raw;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {}
    const rec = { method: init?.method ?? "GET", url: String(input), headers, body, ...(init?.credentials ? { credentials: init.credentials } : {}) };
    calls.push(rec);
    return handler(rec);
  };
  return { fetch, calls };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", ...headers } });

/** The Failure `p` ends with; anything else it throws passes on, and no failure at all is an error. */
export async function failure(p: Promise<unknown>): Promise<Failure> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Failure) return e;
    throw e;
  }
  throw new Error("expected a Failure");
}

/** The error of an envelope run() printed. */
export const errorOf = (output: unknown) => (output as { error: Record<string, any> }).error;

/** A Deps with no Chrome: `login` answers from the queue (null = sign-in didn't complete). */
export function makeDeps(fetch: Deps["fetch"], home: string, logins: Array<Record<string, string> | null> = []) {
  const loginCalls: boolean[] = [];
  const notes: string[] = [];
  const deps: Deps = {
    fetch,
    env: { SITE_CLI_HOME: home },
    login: async (headless) => {
      loginCalls.push(headless);
      const headers = logins.length ? logins.shift()! : null;
      return headers ? { headers } : null;
    },
    sleep: async () => {},
    retryDelays: [0, 0],
    note: (m) => notes.push(m),
  };
  return { deps, loginCalls, notes };
}

export const client = (site: ReturnType<typeof makeSite>, deps: Deps, confirm = false) => new Client(site, deps, { confirm });

// ---- a small Contract set: getCustomer → listProducts (GraphQL), REST order read + write ----

export const getCustomer = defineOperation({
  name: "getCustomer",
  effect: "read",
  graphql: "query getCustomer($customerId: String!) { getCustomer(id: $customerId) { id name } }",
  variables: z.object({ customerId: z.string() }),
  response: z.object({ data: z.object({ getCustomer: z.object({ id: z.string(), name: z.string() }) }) }),
  needs: { customerId: { from: "session", key: "customerId" } },
});

export const listProducts = defineOperation({
  name: "listProducts",
  effect: "read",
  graphql: "query listProducts($customerId: ID!) { listProducts(customerId: $customerId) { id status } }",
  variables: z.object({ customerId: z.string() }),
  response: z.object({ data: z.object({ listProducts: z.array(z.object({ id: z.string(), status: z.string() })) }) }),
  needs: { customerId: { from: "getCustomer", pick: (r) => r.data.getCustomer.id } },
});

export const getOrder = defineOperation({
  name: "GET /api/orders/:orderId",
  effect: "read",
  rest: { method: "GET", path: "/api/orders/:orderId", query: (v) => ({ expand: v.expand ? "lines" : "none" }) },
  variables: z.object({ orderId: z.string(), expand: z.boolean().optional() }),
  response: z.object({ id: z.string(), total: z.number() }),
});

export const renameOrder = defineOperation({
  name: "PATCH /api/orders/:orderId",
  effect: "write",
  rest: { method: "PATCH", path: "/api/orders/:orderId", body: (v) => ({ name: v.name }) },
  variables: z.object({ orderId: z.string(), name: z.string().min(1) }),
  response: z.object({ ok: z.boolean() }),
});

export const productsShow = defineCommand({
  name: "products show",
  summary: "Products on the account",
  args: z.object({ all: z.boolean().default(false).describe("include inactive"), limit: z.number().int().optional() }),
  uses: [getCustomer, listProducts],
  run: async ({ all, limit }, ctx) => {
    const customerId = ctx.account ?? ctx.session.ids.customerId;
    const c = (await ctx.call(getCustomer, { customerId })).data.getCustomer;
    const products = (await ctx.call(listProducts, { customerId: c.id })).data.listProducts.filter((p) => all || p.status === "active");
    return { customer: c.name, products: products.slice(0, limit ?? products.length) };
  },
});

export const orderRename = defineCommand({
  name: "order rename",
  summary: "Rename an order",
  args: z.object({ orderId: z.string(), name: z.string() }),
  uses: [getOrder, renameOrder],
  run: async ({ orderId, name }, ctx) => {
    await ctx.call(getOrder, { orderId });
    return ctx.call(renameOrder, { orderId, name });
  },
});

export const crashCommand = defineCommand({
  name: "crash now",
  summary: "Throws a TypeError",
  args: z.object({}),
  uses: [],
  run: async () => {
    const x: any = undefined;
    return x.boom;
  },
});

// ---- what the output-schema tests run: one read, one write, and a command that only returns ----

export const getItem = defineOperation({
  name: "GET /api/items/:id",
  effect: "read",
  rest: { method: "GET", path: "/api/items/:id" },
  variables: z.object({ id: z.string() }),
  response: z.object({ id: z.string(), total: z.number().optional(), label: z.string().optional(), rows: z.array(z.object({ name: z.string().optional() })).optional() }),
});

export const renameItem = defineOperation({
  name: "PATCH /api/items/:id",
  effect: "write",
  rest: { method: "PATCH", path: "/api/items/:id", body: (v) => ({ name: v.name }) },
  variables: z.object({ id: z.string(), name: z.string() }),
  response: z.object({ ok: z.boolean() }),
});

export const quiet = (name: string, output: z.ZodType, result: () => unknown) => defineCommand({ name, summary: "x", args: z.object({}), uses: [], output, run: async () => result() as never });

export function makeApp(site: ReturnType<typeof makeSite>, deps: Deps, extra: Partial<App> = {}): App {
  return {
    site,
    operations: [listProducts, getCustomer, getOrder, renameOrder],
    commands: [productsShow, orderRename, crashCommand],
    deps,
    ...extra,
  };
}

/** The GraphQL + REST site the Contracts above describe. */
export function happySite(req: Recorded): Response {
  const url = new URL(req.url);
  if (url.pathname === "/graphql") {
    if (req.body.operationName === "getCustomer") return json({ data: { getCustomer: { id: req.body.variables.customerId, name: "Kim Secret" } } });
    if (req.body.operationName === "listProducts") return json({ data: { listProducts: [{ id: "P1", status: "active" }, { id: "P2", status: "ended" }] } });
  }
  if (url.pathname.startsWith("/api/orders/")) {
    if (req.method === "GET") return json({ id: url.pathname.split("/").pop(), total: 99 });
    if (req.method === "PATCH") return json({ ok: true });
  }
  return json({ message: "nope" }, 404);
}

// ---- the MCP server's JSON-RPC, over stdio and HTTP ----

let rpcId = 1;
/** One JSON-RPC message, with an id no other message of this run has. */
export const rpc = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: rpcId++, method, ...(params !== undefined && { params }) });

export async function listTools(server: McpServer): Promise<any[]> {
  const res: any = await server.handle(rpc("tools/list"));
  return res.result.tools;
}

export async function callTool(server: McpServer, name: string, args: Record<string, unknown> = {}) {
  const res: any = await server.handle(rpc("tools/call", { name, arguments: args }));
  return res.result;
}

/** The JSON a tool's result carries as text. */
export const textOf = (result: any) => JSON.parse(result.content[0].text);

// ---- remote mode (`mcp --http`): ports and the Server sign-in's building blocks ----

/** A port that was free a moment ago; another process can still take it before the caller listens. */
export function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

/**
 * Starts a server on a fresh freePort() and tries again (up to `attempts`) on a new port when the
 * start failed because the port was taken in the meantime: `start` must throw an error that names
 * it (the in-process server's "already in use", a spawned binary's stderr with EADDRINUSE).
 */
export async function withFreePort<T>(start: (port: number) => Promise<T>, attempts = 5): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await start(freePort());
    } catch (err) {
      if (n >= attempts || !/EADDRINUSE|address in use|already in use/i.test(String((err as Error)?.message ?? err))) throw err;
    }
  }
}

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function register(base: string, redirect = CLAUDE_CB) {
  return fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: "Claude", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
}

export function authorizePage(base: string, clientId: string, challenge: string, opts: { redirect?: string; resource?: string } = {}) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: opts.redirect ?? CLAUDE_CB,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    resource: opts.resource ?? `${base}/mcp`,
  });
  return fetch(`${base}/authorize?${q}`, { redirect: "manual" });
}

export function postLogin(base: string, requestId: string, password: string) {
  return fetch(`${base}/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ request: requestId, password }) });
}

export function token(base: string, body: Record<string, string>) {
  return fetch(`${base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
}

/** The sign-in form's request id, if the page has the form. */
export const requestIdOf = (html: string) => html.match(/name="request" value="([^"]+)"/)?.[1];

/** The code (and state) a finished sign-in sends the client back with. */
export function codeOf(html: string): { code: string; state: string | null } {
  const raw = html.match(/http-equiv="refresh" content="0;url=([^"]+)"/)?.[1];
  if (!raw) throw new Error(`no redirect in sign-in answer:\n${html}`);
  const url = new URL(raw.replaceAll("&amp;", "&"));
  const code = url.searchParams.get("code");
  if (!code) throw new Error("the sign-in redirect has no code");
  return { code, state: url.searchParams.get("state") };
}

/** The whole Server sign-in, as a client like claude.ai does it. */
export async function signInOwner(base: string, password: string, redirect = CLAUDE_CB) {
  const client = await (await register(base, redirect)).json();
  const { verifier, challenge } = pkce();
  const page = await (await authorizePage(base, client.client_id, challenge, { redirect })).text();
  const requestId = requestIdOf(page);
  if (!requestId) throw new Error(`no sign-in form:\n${page}`);
  const { code, state } = codeOf(await (await postLogin(base, requestId, password)).text());
  const res = await token(base, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: redirect, resource: `${base}/mcp` });
  if (res.status !== 200) throw new Error(`/token answered ${res.status}: ${await res.text()}`);
  return { client, tokens: await res.json(), state };
}

/** The request that sends one JSON-RPC call to /mcp (without a token when it is null). */
export const mcpRequest = (accessToken: string | null, method: string, params?: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: {
    ...(accessToken && { authorization: `Bearer ${accessToken}` }),
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...headers,
  },
  body: JSON.stringify(rpc(method, params)),
});

// ---- SITE_CLI_PROXY (#238): a forward proxy and a SOCKS5 server on 127.0.0.1, both wanting a sign-in ----

/** A server on 127.0.0.1 with a random port. */
async function listen(server: net.Server): Promise<{ port: number; close(): void }> {
  const sockets = new Set<net.Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => s.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => {
      server.close();
      for (const s of sockets) s.destroy();
    },
  };
}

/**
 * A forward proxy that answers every plain-http request itself, from `answer(url)`, and records each request's head
 * (`heads`); a CONNECT gets 200 and a tunnel that echoes what it is sent. It checks no sign-in: the test reads
 * Proxy-Authorization from `heads`.
 */
export async function testProxy(answer: (url: string) => { type: string; body: string }) {
  const heads: string[] = [];
  const server = net.createServer((c) => {
    let buf = Buffer.alloc(0);
    c.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (let end = buf.indexOf("\r\n\r\n"); end >= 0; end = buf.indexOf("\r\n\r\n")) {
        const head = buf.subarray(0, end).toString("latin1");
        buf = buf.subarray(end + 4);
        heads.push(head);
        const [method, url] = head.split(" ");
        if (method === "CONNECT") {
          c.removeAllListeners("data");
          c.write("HTTP/1.1 200 Connection established\r\n\r\n");
          if (buf.length) c.write(buf);
          c.on("data", (more: Buffer) => c.write(more));
          return;
        }
        const { type, body } = answer(url!);
        c.write(`HTTP/1.1 200 OK\r\ncontent-type: ${type}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      }
    });
  });
  return { heads, ...(await listen(server)) };
}

/** The user:password a head's Proxy-Authorization carries, decoded, or undefined. */
export function proxySignIn(head: string): string | undefined {
  const basic = /^proxy-authorization: basic (\S+)$/im.exec(head)?.[1];
  return basic === undefined ? undefined : Buffer.from(basic, "base64").toString();
}

/**
 * A SOCKS5 server that wants `user`/`password` (RFC 1929) and connects every CONNECT by host name, whatever the name,
 * to 127.0.0.1:`to`; `asked` records each `host:port` asked for, `signIns` each `user:password` offered.
 */
export async function testSocks(user: string, password: string, to: number) {
  const asked: string[] = [];
  const signIns: string[] = [];
  const server = net.createServer((c) => {
    let buf = Buffer.alloc(0);
    let step = 0;
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (step === 0 && buf.length >= 2 && buf.length >= 2 + buf[1]!) {
        const methods = buf.subarray(2, 2 + buf[1]!);
        buf = buf.subarray(2 + buf[1]!);
        if (!methods.includes(2)) return void c.end(Buffer.from([5, 0xff]));
        c.write(Buffer.from([5, 2]));
        step = 1;
      }
      if (step === 1 && buf.length >= 2 && buf.length >= 3 + buf[1]! && buf.length >= 3 + buf[1]! + buf[2 + buf[1]!]!) {
        const ul = buf[1]!;
        const pl = buf[2 + ul]!;
        const offered = `${buf.subarray(2, 2 + ul)}:${buf.subarray(3 + ul, 3 + ul + pl)}`;
        signIns.push(offered);
        buf = buf.subarray(3 + ul + pl);
        const good = offered === `${user}:${password}`;
        c.write(Buffer.from([1, good ? 0 : 1]));
        if (!good) return void c.end();
        step = 2;
      }
      if (step === 2 && buf.length >= 5 && buf[3] === 3 && buf.length >= 7 + buf[4]!) {
        const n = buf[4]!;
        asked.push(`${buf.subarray(5, 5 + n)}:${buf.readUInt16BE(5 + n)}`);
        const rest = buf.subarray(7 + n);
        step = 3;
        c.off("data", onData);
        c.pause();
        const up = net.connect(to, "127.0.0.1", () => {
          c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (rest.length) up.write(rest);
          c.pipe(up);
          up.pipe(c);
          c.resume();
        });
        up.on("error", () => c.destroy());
        c.on("close", () => up.destroy());
      }
    };
    c.on("data", onData);
  });
  return { asked, signIns, ...(await listen(server)) };
}
