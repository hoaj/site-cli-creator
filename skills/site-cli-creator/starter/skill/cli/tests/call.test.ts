// The classification table (SPEC §10), row by row, against a fake fetch.
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { once } from "node:events";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { RATE_LIMIT, retryAfterMs } from "../src/runtime/bot-wall";
import { blockSignal, buildRequest, Client, type Deps } from "../src/runtime/call";
import { mcpServer, run } from "../src/main";
import { defineCommand } from "../src/runtime/command";
import { ContractError, DryRun, errorEnvelope, Failure, WRITE_NOT_RESENT } from "../src/runtime/envelope";
import { NeverSent } from "../src/runtime/never";
import { defineOperation } from "../src/runtime/operation";
import { bootstrapStamp, loadSession, saveSession } from "../src/runtime/session";
import { SIGN_IN_WALL } from "../src/runtime/site";
import { defaultDeps } from "../src/runtime/task";
import { callTool, client, errorOf, failure, fakeFetch, getCustomer, getOrder, html, json, listProducts, loginSite, makeApp, makeDeps, makeSite, ORIGIN, renameOrder, tempHome, textOf, type Recorded } from "./helpers";

let home: ReturnType<typeof tempHome>;
beforeEach(() => (home = tempHome()));
afterEach(() => home.cleanup());

/** The `next` the envelope of this Failure prints on the CLI. */
const envNext = (f: Failure) => errorEnvelope(f, loginSite()).error.next;

const saved = (headers: Record<string, string> = { authorization: "Bearer old" }) =>
  saveSession(home.dir, { headers, ids: { customerId: "C-1" } });

const byCategory = defineOperation({ name: "GET /:category+/items", effect: "read", rest: { method: "GET", path: "/:category+/items" }, variables: z.object({ category: z.string() }), response: z.unknown() });

describe("request building", () => {
  test("GraphQL posts operationName, query and variables to origin + graphqlPath", () => {
    const r = buildRequest(getCustomer, { customerId: "C-1" }, { origin: "https://x.test", graphqlPath: "/gql", headers: { Authorization: "Bearer t" } });
    expect(r.method).toBe("POST");
    expect(r.url).toBe("https://x.test/gql");
    expect(r.headers.authorization).toBe("Bearer t");
    expect(r.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(r.body!)).toEqual({ operationName: "getCustomer", query: getCustomer.graphql, variables: { customerId: "C-1" } });
  });

  test("a persisted GraphQL Operation (#250) posts its hash in extensions and no query text, as the frontend does", () => {
    const hash = "a".repeat(64);
    const persisted = defineOperation({ ...getCustomer, persistedQuery: { sha256Hash: hash } });
    const r = buildRequest(persisted, { customerId: "C-1" }, { origin: "https://x.test", graphqlPath: "/gql", headers: {} });
    expect(r.url).toBe("https://x.test/gql");
    expect(JSON.parse(r.body!)).toEqual({ operationName: "getCustomer", variables: { customerId: "C-1" }, extensions: { persistedQuery: { version: 1, sha256Hash: hash } } });
  });

  test("a persisted hash in upper case, as the shape file may hold it, is sent as it is (#250)", () => {
    const hash = "AB".repeat(32);
    const persisted = defineOperation({ ...getCustomer, persistedQuery: { sha256Hash: hash } });
    const r = buildRequest(persisted, { customerId: "C-1" }, { origin: "https://x.test", graphqlPath: "/gql", headers: {} });
    expect(JSON.parse(r.body!).extensions).toEqual({ persistedQuery: { version: 1, sha256Hash: hash } });
  });

  test("a persistedQuery without graphql, or whose hash is no SHA-256 hex, is a ContractError (#250)", () => {
    const base = { origin: "https://x.test", graphqlPath: "/gql", headers: {} };
    const { graphql: _, ...noText } = getCustomer;
    expect(() => buildRequest(defineOperation({ ...noText, persistedQuery: { sha256Hash: "a".repeat(64) } }), { customerId: "C-1" }, base)).toThrow(ContractError);
    expect(() => buildRequest(defineOperation({ ...getCustomer, persistedQuery: { sha256Hash: "not-a-hash" } }), { customerId: "C-1" }, base)).toThrow(ContractError);
  });

  test("REST fills :params (encoded), adds query and JSON body", () => {
    const get = buildRequest(getOrder, { orderId: "a/b c", expand: true }, { origin: "https://x.test", headers: {} });
    expect(get.method).toBe("GET");
    expect(get.url).toBe("https://x.test/api/orders/a%2Fb%20c?expand=lines");
    expect(get.body).toBeUndefined();
    const patch = buildRequest(renameOrder, { orderId: "7", name: "New" }, { origin: "https://x.test", headers: {} });
    expect(patch.method).toBe("PATCH");
    expect(patch.url).toBe("https://x.test/api/orders/7");
    expect(JSON.parse(patch.body!)).toEqual({ name: "New" });
  });

  test("a :name+ variable fills one or more segments, each encoded; a plain :name still encodes its / (#265)", () => {
    const base = { origin: "https://x.test", headers: {} };
    expect(buildRequest(byCategory, { category: "a" }, base).url).toBe("https://x.test/a/items");
    expect(buildRequest(byCategory, { category: "a/b c/d?e" }, base).url).toBe("https://x.test/a/b%20c/d%3Fe/items");
    expect(buildRequest(getOrder, { orderId: "a/b" }, base).url).toBe("https://x.test/api/orders/a%2Fb?expand=none");
  });

  test("REST bodyType form: the body is form-urlencoded, not JSON", () => {
    const formRename = defineOperation({
      ...renameOrder,
      rest: { method: "PATCH", path: "/api/orders/:orderId", bodyType: "form", body: (v) => ({ name: v.name, tags: ["a", "b&c"], none: undefined }) },
    });
    const r = buildRequest(formRename, { orderId: "7", name: "New Name" }, { origin: "https://x.test", headers: {} });
    expect(r.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(r.body).toBe("name=New+Name&tags=a&tags=b%26c");
    expect(new URLSearchParams(r.body).get("name")).toBe("New Name");
    // JSON stays the default.
    expect(buildRequest(renameOrder, { orderId: "7", name: "N" }, { origin: "https://x.test", headers: {} }).headers["content-type"]).toBe("application/json");
    // A form body must be flat: a nested object has no form encoding.
    const nested = defineOperation({ ...formRename, rest: { ...formRename.rest!, body: () => ({ a: { b: 1 } }) } });
    expect(() => buildRequest(nested, { orderId: "7", name: "N" }, { origin: "https://x.test", headers: {} })).toThrow(/form/);
  });

  test("a form write is sent form-encoded with --confirm", async () => {
    const formRename = defineOperation({ ...renameOrder, rest: { ...renameOrder.rest!, bodyType: "form" } });
    const { fetch, calls } = fakeFetch(() => json({ ok: true }));
    await client(makeSite(), makeDeps(fetch, home.dir).deps, true).call(formRename, { orderId: "7", name: "N" });
    expect(calls[0].headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(calls[0].body).toBe("name=N");
  });

  test("session headers are sent with every call", async () => {
    saved({ authorization: "Bearer cached", cookie: "sid=1" });
    const { fetch, calls } = fakeFetch(() => json({ data: { getCustomer: { id: "C-1", name: "n" } } }));
    await client(loginSite(), makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" });
    expect(calls[0].headers.authorization).toBe("Bearer cached");
    expect(calls[0].headers.cookie).toBe("sid=1");
  });
});

describe("site.headers (#111)", () => {
  const ok = () => json({ data: { getCustomer: { id: "C-1", name: "n" } } });
  const headers = { "x-requested-with": "XMLHttpRequest", "sec-fetch-site": "same-origin", referer: `${ORIGIN}/`, accept: "never-wins" };

  test("a site's own headers go with every call to its origin; the session's and the call's own win", async () => {
    saved({ authorization: "Bearer cached", "x-requested-with": "session" });
    const { fetch, calls } = fakeFetch(ok);
    await client(loginSite({ headers }), makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" });
    expect(calls[0].headers["sec-fetch-site"]).toBe("same-origin");
    expect(calls[0].headers.referer).toBe(`${ORIGIN}/`);
    expect(calls[0].headers["x-requested-with"]).toBe("session");
    expect(calls[0].headers.accept).toBe("application/json");
    expect(calls[0].headers.authorization).toBe("Bearer cached");
  });

  test("never to another host: a hook's request there carries none of them", async () => {
    const { fetch, calls } = fakeFetch(() => json({}));
    const site = makeSite({
      headers,
      bootstrap: async (ctx) => {
        await ctx.fetch("https://other.example.test/x");
        await ctx.fetch(`${ORIGIN}/csrf`);
        return { headers: {} };
      },
    });
    await client(site, makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" }).catch(() => {});
    expect(calls[0].url).toBe("https://other.example.test/x");
    expect(calls[0].headers["x-requested-with"]).toBeUndefined();
    expect(calls[1].headers["x-requested-with"]).toBe("XMLHttpRequest");
  });
});

describe("input", () => {
  test("variables failing Zod → input, nothing sent", async () => {
    const { fetch, calls } = fakeFetch(() => json({}));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: 42 } as any));
    expect(f.kind).toBe("input");
    expect(f.message).toContain("getCustomer");
    expect(calls).toHaveLength(0);
  });

  test("a path variable that is empty, . or .., or a :name+ value with such a segment, is input before anything is sent, a write's dry run included (#265)", async () => {
    const { fetch, calls } = fakeFetch(() => json({ ok: true }));
    const c = client(makeSite(), makeDeps(fetch, home.dir).deps, true);
    for (const orderId of ["..", ".", ""]) {
      const f = await failure(c.call(renameOrder, { orderId, name: "N" }));
      expect(f.kind).toBe("input");
      expect(f.message).toContain("PATCH /api/orders/:orderId");
    }
    for (const category of ["..", "a/../b", "a/./b", "a//b", "/a", "a/"]) {
      expect((await failure(c.call(byCategory, { category }))).kind).toBe("input");
    }
    expect((await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(renameOrder, { orderId: "..", name: "N" }))).kind).toBe("input");
    expect(calls).toHaveLength(0);
  });
});

describe("network", () => {
  test("transport error is retried, then network", async () => {
    const { fetch, calls } = fakeFetch(() => {
      throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.1 secret"), { code: "ConnectionRefused" });
    });
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" }));
    expect(f.kind).toBe("network");
    expect(calls).toHaveLength(3);
    expect(f.message).toContain("ConnectionRefused");
    expect(f.message).not.toContain("secret");
  });

  test("5xx is retried and recovers", async () => {
    let n = 0;
    const { fetch, calls } = fakeFetch(() => (n++ === 0 ? json({}, 503) : json({ data: { getCustomer: { id: "C-1", name: "n" } } })));
    await client(makeSite(), makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" });
    expect(calls).toHaveLength(2);
  });

  test("429 → network after retries", async () => {
    const { fetch, calls } = fakeFetch(() => json({}, 429));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" }));
    expect(f.kind).toBe("network");
    expect(calls).toHaveLength(3);
  });

  test("GraphQL 200 with data null and a server-side error code → network after retries, not Drift", async () => {
    for (const code of ["INTERNAL_SERVER_ERROR", "SERVICE_UNAVAILABLE", "INTERNAL"]) {
      const { fetch, calls } = fakeFetch(() => json({ data: null, errors: [{ message: "db down for Kim Secret", extensions: { code } }] }));
      const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" }));
      expect(f.kind).toBe("network");
      expect(f.fingerprint).toBeUndefined();
      expect(calls).toHaveLength(3);
      expect(f.message).toContain(`GraphQL ${code}`);
      expect(f.message).not.toContain("Kim");
    }
    // It is retried and recovers.
    let n = 0;
    const flaky = fakeFetch(() =>
      n++ === 0 ? json({ errors: [{ message: "x", extensions: { code: "INTERNAL_SERVER_ERROR" } }] }) : json({ data: { getCustomer: { id: "C-1", name: "n" } } }),
    );
    await client(makeSite(), makeDeps(flaky.fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" });
    expect(flaky.calls).toHaveLength(2);
    // A write is not resent.
    const gqlWrite = { ...getCustomer, name: "saveCustomer", effect: "write" as const };
    const w = fakeFetch(() => json({ data: null, errors: [{ extensions: { code: "INTERNAL_SERVER_ERROR" } }] }));
    expect((await failure(client(makeSite(), makeDeps(w.fetch, home.dir).deps, true).call(gqlWrite, { customerId: "C-1" }))).kind).toBe("network");
    expect(w.calls).toHaveLength(1);
  });

  test("GraphQL errors that are not server-side, or that come with data, stay with the classification table", async () => {
    const other = fakeFetch(() => json({ data: null, errors: [{ message: "nope", extensions: { code: "FORBIDDEN_THING" } }] }));
    const f = await failure(client(makeSite(), makeDeps(other.fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" }));
    expect(f.kind).toBe("drift");
    expect(f.fingerprint).toStartWith("acme:shop:getCustomer:zod:");
    expect(other.calls).toHaveLength(1);
    const partial = fakeFetch(() => json({ data: { getCustomer: { id: "C-1", name: "n" } }, errors: [{ extensions: { code: "INTERNAL_SERVER_ERROR" } }] }));
    await client(makeSite(), makeDeps(partial.fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" });
    expect(partial.calls).toHaveLength(1);
  });

  test("a write is not resent after a 5xx, but is after a 429", async () => {
    const five = fakeFetch(() => json({}, 502));
    const f = await failure(client(makeSite(), makeDeps(five.fetch, home.dir).deps, true).call(renameOrder, { orderId: "1", name: "x" }));
    expect(f.kind).toBe("network");
    expect(five.calls).toHaveLength(1);
    const tooMany = fakeFetch(() => json({}, 429));
    await failure(client(makeSite(), makeDeps(tooMany.fetch, home.dir).deps, true).call(renameOrder, { orderId: "1", name: "x" }));
    expect(tooMany.calls).toHaveLength(3);
  });

  test("a 429 with a Retry-After of 60 s or less waits that long once, then sends again (#294)", async () => {
    let n = 0;
    const { fetch, calls } = fakeFetch(() => (n++ === 0 ? json({}, 429, { "retry-after": "2" }) : json({ data: { getCustomer: { id: "C-1", name: "n" } } })));
    const { deps, notes } = makeDeps(fetch, home.dir);
    const slept: number[] = [];
    deps.sleep = async (ms) => void slept.push(ms);
    await client(makeSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([2000]);
    expect(notes.some((m) => m.includes("asked to wait 2 s"))).toBe(true);
  });

  test("a 429 that outlasts the wait or the retries is network with blocked rate-limit; next says to try again later, with no report (#294)", async () => {
    const run429 = async (answer: () => Response, call: (c: ReturnType<typeof client>) => Promise<unknown> = (c) => c.call(getCustomer, { customerId: "C-1" }), confirm = false) => {
      const { fetch, calls } = fakeFetch(answer);
      const { deps } = makeDeps(fetch, home.dir);
      const slept: number[] = [];
      deps.sleep = async (ms) => void slept.push(ms);
      const e = await failure(call(client(makeSite(), deps, confirm)));
      return { e, calls, slept };
    };

    const short = await run429(() => json({ message: "slow down Kim Secret" }, 429, { "retry-after": "2" }));
    expect([short.e.kind, short.e.details.blocked, short.e.fingerprint]).toEqual(["network", RATE_LIMIT, undefined]);
    expect(short.e.message).toContain("is limiting requests (HTTP 429); it asked to wait 2 s");
    expect(short.e.message).not.toContain("Kim");
    expect(short.calls).toHaveLength(2);
    expect(short.slept).toEqual([2000]);

    const long = await run429(() => json({}, 429, { "retry-after": "120" }));
    expect(long.calls).toHaveLength(1);
    expect(long.slept).toEqual([]);
    expect(long.e.details.blocked).toBe(RATE_LIMIT);
    expect(long.e.message).toContain("it asked to wait 120 s");

    const bare = await run429(() => json({}, 429));
    expect(bare.calls).toHaveLength(3);
    expect(bare.e.details.blocked).toBe(RATE_LIMIT);
    expect(bare.e.message).not.toContain("asked");

    const write = await run429(() => json({}, 429), (c) => c.call(renameOrder, { orderId: "1", name: "x" }), true);
    expect([write.e.details.blocked, write.e.details.writeNotResent]).toEqual([RATE_LIMIT, undefined]);

    const wall = await run429(() => html('<div class="g-recaptcha"></div>', 429));
    expect(wall.e.details.blocked).toBe("captcha");
    expect(wall.calls).toHaveLength(1);

    for (const next of [envNext(short.e), errorEnvelope(short.e, loginSite(), "mcp").error.next]) {
      expect(next).toContain("limiting");
      expect(next).toContain("try again later");
      for (const word of ["feedback", "isn't responding", "automated traffic", "issues/new"]) expect(next).not.toContain(word);
    }
  });

  test("retryAfterMs: delta-seconds or an HTTP date, else undefined (#294)", () => {
    expect(retryAfterMs("120", 0)).toBe(120_000);
    expect(retryAfterMs(" 0 ", 0)).toBe(0);
    const date = "Wed, 30 Dec 2026 12:00:30 GMT";
    const now = Date.parse("2026-12-30T12:00:00Z");
    expect(retryAfterMs(date, now)).toBe(30_000);
    expect(retryAfterMs(date, now + 60_000)).toBe(0);
    for (const v of [undefined, null, "", "soon", "1.5", "-3"]) expect(retryAfterMs(v, 0)).toBeUndefined();
  });

  test("a site that accepts the connection and never answers: plain fetch gives up on each attempt, then network (#242)", async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => void sockets.add(socket)).listen(0, "127.0.0.1");
    await once(server, "listening");
    // Attempts are counted where they are sent: under load a 200 ms attempt may time out before it even connects (#275).
    const sent = spyOn(globalThis, "fetch");
    try {
      const site = makeSite({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
      // No fake fetch: defaultDeps' own plain fetch, its timeout cut to 200 ms.
      const own: Partial<Deps> = { env: { SITE_CLI_HOME: home.dir }, sleep: async () => {}, retryDelays: [0, 0], note: () => {} };
      const f = await failure(new Client(site, defaultDeps({ site, operations: [getCustomer], commands: [], deps: own }, 200)).call(getCustomer, { customerId: "C-1" }));
      expect(f.kind).toBe("network");
      expect(f.fingerprint).toBeUndefined();
      expect(f.message).toContain("connection failed: TimeoutError");
      expect(sent.mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input).startsWith(site.origin))).toHaveLength(3); // each read attempt timed out
      expect(sockets.size).toBeLessThanOrEqual(3);
    } finally {
      sent.mockRestore();
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  }, 30_000);

  test("a hook's request that timed out is network, never a bug Fingerprint (#242)", async () => {
    const thrown = [
      [new DOMException("The operation timed out.", "TimeoutError"), "TimeoutError"], // what Bun's fetch throws when its signal times out
      [Object.assign(new TypeError("The socket connection was closed unexpectedly"), { code: "ECONNRESET" }), "ECONNRESET"],
    ] as const;
    for (const [error, name] of thrown) {
      const { fetch } = fakeFetch(() => {
        throw error;
      });
      const site = makeSite({ bootstrap: async (ctx) => (await ctx.fetch(`${ctx.origin}/`), { headers: {} }) });
      const f = await failure(client(site, makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" }));
      expect(f.kind).toBe("network");
      expect(f.fingerprint).toBeUndefined();
      expect(f.message).toContain(`connection failed: ${name}`);
    }
    // A hook's own programming error stays the bug it is, even with a code.
    const { fetch } = fakeFetch(() => json({}));
    const broken = makeSite({ bootstrap: async () => (new URL("::not a url"), { headers: {} }) });
    const bug = await client(broken, makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" }).catch((e) => e);
    expect(bug).toBeInstanceOf(TypeError);
    // So does a file the hook cannot read: an E-code, but the system's (it names its syscall), not the request's.
    const reads = makeSite({ bootstrap: async () => (readFileSync(join(home.dir, "missing.json")), { headers: {} }) });
    const fsBug = await client(reads, makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C-1" }).catch((e) => e);
    expect(fsBug).not.toBeInstanceOf(Failure);
    expect(fsBug.code).toBe("ENOENT");
  });
});

describe("a write that may have reached the site and got no answer (#242)", () => {
  const put = defineCommand({ name: "order put", summary: "x", args: z.object({ name: z.string() }), uses: [renameOrder], run: async ({ name }, { call }) => call(renameOrder, { orderId: "7", name }) });
  const gqlWrite = { ...getCustomer, name: "saveCustomer", effect: "write" as const };
  const gqlPut = defineCommand({ name: "customer save", summary: "x", args: z.object({}), uses: [gqlWrite], run: async (_a, { call }) => call(gqlWrite, { customerId: "C-1" }) });
  /** The error envelope of the CLI run and of the MCP tool call, each on a fresh app. */
  const envelopes = async (command: ReturnType<typeof defineCommand>, deps: () => Deps, site = makeSite()) => {
    const app = () => makeApp(site, deps(), { commands: [command], operations: [...command.uses] });
    const words = command.name.split(" ");
    const flags = command === put ? ["--name", "N"] : [];
    const cli = errorOf((await run(["--confirm", ...words, ...flags], app())).output);
    const mcp = textOf(await callTool(mcpServer(app()), words.join("_"), { ...(command === put && { name: "N" }), confirm: true })).error;
    return [cli, mcp];
  };
  const expectMayHaveRun = (e: Record<string, any>) => {
    expect(e.kind).toBe("network");
    expect(e.writeNotResent).toBe(true);
    expect(e.message).toContain("may have taken effect");
    expect(e.message).toContain("not sent again");
    expect(e.next).toStartWith(WRITE_NOT_RESENT);
    expect(e.next).toContain("isn't responding");
  };

  test("a write the site takes and answers only after the request timed out: one request, network with writeNotResent, on the CLI and MCP", async () => {
    let received = 0;
    // The site takes the write and answers only once the client has given up, however slowly the machine runs (#275).
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async () => (received++, await released, json({ ok: true })) });
    // Requests are counted where they are sent: under load a 200 ms attempt may time out before it reaches the server.
    const sent = spyOn(globalThis, "fetch");
    try {
      const site = makeSite({ origin: `http://127.0.0.1:${server.port}` });
      // No fake fetch: defaultDeps' own plain fetch, its timeout cut to 200 ms.
      const own: Partial<Deps> = { env: { SITE_CLI_HOME: home.dir }, sleep: async () => {}, retryDelays: [0, 0], note: () => {} };
      const bounded = () => defaultDeps({ site, operations: [], commands: [], deps: own }, 200);
      const [cli, mcp] = await envelopes(put, bounded, site);
      for (const e of [cli, mcp]) {
        expectMayHaveRun(e);
        expect(e.message).toContain("connection failed: TimeoutError");
      }
      expect(sent.mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input).startsWith(site.origin))).toHaveLength(2); // one request a run, never sent again
      expect(received).toBeLessThanOrEqual(2);
    } finally {
      sent.mockRestore();
      release();
      server.stop(true);
    }
  }, 30_000);

  test("a write answered 5xx or with a GraphQL server error: network with writeNotResent, on the CLI and MCP", async () => {
    const five = fakeFetch(() => json({}, 503));
    for (const e of await envelopes(put, () => makeDeps(five.fetch, home.dir).deps)) expectMayHaveRun(e);
    expect(five.calls).toHaveLength(2);
    const gql = fakeFetch(() => json({ data: null, errors: [{ extensions: { code: "INTERNAL_SERVER_ERROR" } }] }));
    for (const e of await envelopes(gqlPut, () => makeDeps(gql.fetch, home.dir).deps)) expectMayHaveRun(e);
    expect(gql.calls).toHaveLength(2);
  });

  test("after a write that ran, it is another write's warning, after WRITE_RAN, on the CLI and MCP", async () => {
    const ran = json({ data: { getCustomer: { id: "C-1", name: "n" } }, errors: [{ message: "x", path: ["getCustomer", "name"], extensions: { code: "UNAUTHENTICATED" } }] });
    const both = defineCommand({ name: "both writes", summary: "x", args: z.object({}), uses: [gqlWrite, renameOrder], run: async (_a, { call }) => {
      await call(gqlWrite, { customerId: "C-1" }).catch(() => undefined);
      return call(renameOrder, { orderId: "7", name: "N" });
    } });
    const f = fakeFetch((r) => (r.method === "POST" ? ran.clone() : json({}, 503)));
    for (const e of await envelopes(both, () => makeDeps(f.fetch, home.dir).deps)) {
      expect(e.kind).toBe("network");
      expect(e.writeRan).toBe(true);
      expect(e.otherWriteNotResent).toBe(true);
      expect(e.next).toStartWith("Tell the user the write ran on the site");
      expect(e.next).toContain(`For another write of the same run: ${WRITE_NOT_RESENT}`);
    }
  });

  test("a write that never left (connection refused, DNS) or was refused with 429 is not marked", async () => {
    const thrown = (code: string) => fakeFetch(() => {
      throw Object.assign(new Error("connect failed"), { code });
    });
    for (const f of [thrown("ConnectionRefused"), thrown("ENOTFOUND"), fakeFetch(() => json({}, 429))]) {
      for (const e of await envelopes(put, () => makeDeps(f.fetch, home.dir).deps)) {
        expect(e.kind).toBe("network");
        expect(e.writeNotResent).toBeUndefined();
        expect(e.message).not.toContain("may have taken effect");
        expect(e.next).not.toContain(WRITE_NOT_RESENT);
      }
    }
  });
});

describe("auth login", () => {
  test("401 → headless refresh → retry succeeds", async () => {
    saved();
    const { fetch, calls } = fakeFetch((r) => (r.headers.authorization === "Bearer new" ? json({ data: { getCustomer: { id: "C-1", name: "n" } } }) : json({}, 401)));
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new", cookie: "sid=2" }]);
    const out: any = await client(loginSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(out.data.getCustomer.id).toBe("C-1");
    expect(loginCalls).toEqual([true]);
    expect(calls).toHaveLength(2);
    const s = loadSession(home.dir)!;
    expect(s.headers).toEqual({ authorization: "Bearer new", cookie: "sid=2" });
    expect(s.ids).toEqual({ customerId: "C-1" });
  });

  test("a sign-in releases the Chrome that transport browser sends from before it starts and after postLogin, so the next request opens one with the new session (#93, review)", async () => {
    saved();
    const order: string[] = [];
    const { fetch } = fakeFetch((r) => (r.headers.authorization === "Bearer new" ? json({ data: { getCustomer: { id: "C-1", name: "n" } } }) : json({}, 401)));
    const { deps } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
    const login = deps.login;
    deps.login = (headless, options) => (order.push("login"), login(headless, options));
    deps.release = async () => void order.push("release");
    await client(loginSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(order).toEqual(["release", "login", "release"]);
  });

  test("headless refresh fails → headed login → retry", async () => {
    saved();
    const { fetch } = fakeFetch((r) => (r.headers.authorization === "Bearer new" ? json({ data: { getCustomer: { id: "C-1", name: "n" } } }) : json({}, 403)));
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [null, { authorization: "Bearer new" }]);
    await client(loginSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(loginCalls).toEqual([true, false]);
  });

  test("SITE_CLI_NONINTERACTIVE=1: a failed silent refresh is session at once, no headed Chrome", async () => {
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const { fetch } = fakeFetch(() => json({}, 401));
    const d = makeDeps(fetch, home.dir, [null, { authorization: "Bearer new" }]);
    d.deps.env = { ...d.deps.env, SITE_CLI_NONINTERACTIVE: "1" };
    const e = await failure(client(loginSite(), d.deps).call(getCustomer, { customerId: "C-1" }));
    expect(e.kind).toBe("session");
    expect(e.message).toContain("SITE_CLI_NONINTERACTIVE=1");
    expect(d.loginCalls).toEqual([true]); // headless only
  });

  describe("sessionProbe: a site that serves an expired session as anonymous (404, never 401)", () => {
    const probeSite = () => loginSite({ login: { ...loginSite().login!, sessionProbe: "/api/me" } });
    // Signed in only with "Bearer new"; anonymous gets 401 from /api/me and 404 from everything else.
    const anonymousSite = () =>
      fakeFetch((r) => {
        const signedIn = r.headers.authorization === "Bearer new";
        if (r.url.endsWith("/api/me")) return signedIn ? json({ ok: true }) : json({}, 401);
        return signedIn ? json({ id: "1", total: 5 }) : json({}, 404);
      });

    test("probe says signed out → signs in again before the call, no Drift", async () => {
      saved();
      const { fetch, calls } = anonymousSite();
      const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
      const out: any = await client(probeSite(), deps).call(getOrder, { orderId: "1" });
      expect(out.total).toBe(5);
      expect(loginCalls).toEqual([true]);
      expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/me", "/api/orders/1"]);
      expect(calls[0].method).toBe("GET");
      expect(calls[0].headers.authorization).toBe("Bearer old"); // the probe carries the saved session
    });

    test("a probe redirected to a login host also counts as signed out", async () => {
      saved();
      const { fetch } = fakeFetch((r) => {
        if (r.headers.authorization === "Bearer new") return json({ id: "1", total: 5 });
        return r.url.endsWith("/api/me") ? new Response(null, { status: 302, headers: { location: "https://login.example.test/authorize" } }) : json({}, 404);
      });
      const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
      await client(probeSite(), deps).call(getOrder, { orderId: "1" });
      expect(loginCalls).toEqual([true]);
    });

    test("SITE_CLI_NONINTERACTIVE=1, or an MCP tool call: signed out is kind session (exit 4), not Drift", async () => {
      saved();
      const { fetch, calls } = anonymousSite();
      const d = makeDeps(fetch, home.dir, [null]);
      d.deps.env = { ...d.deps.env, SITE_CLI_NONINTERACTIVE: "1" };
      const e = await failure(client(probeSite(), d.deps).call(getOrder, { orderId: "1" }));
      expect(e.kind).toBe("session");
      expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/me"]);
      const m = makeDeps(anonymousSite().fetch, home.dir, [null]);
      const viaMcp = await failure(new Client(probeSite(), m.deps, { surface: "mcp" }).call(getOrder, { orderId: "1" }));
      expect(viaMcp.kind).toBe("session");
      expect(m.loginCalls).toEqual([true]); // headless only
    });

    test("probe says signed in → no sign-in, and it is asked once per run", async () => {
      saveSession(home.dir, { headers: { authorization: "Bearer new" }, ids: { customerId: "C-1" } });
      const { fetch, calls } = anonymousSite();
      const { deps, loginCalls } = makeDeps(fetch, home.dir);
      const c = client(probeSite(), deps);
      await c.call(getOrder, { orderId: "1" });
      await c.call(getOrder, { orderId: "2" });
      expect(loginCalls).toEqual([]);
      expect(calls.map((r) => new URL(r.url).pathname)).toEqual(["/api/me", "/api/orders/1", "/api/orders/2"]);
    });

    test("no saved session: the sign-in is fresh, so the probe is not asked", async () => {
      const { fetch, calls } = anonymousSite();
      const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
      await client(probeSite(), deps).call(getOrder, { orderId: "1" });
      expect(loginCalls).toEqual([true]);
      expect(calls.map((r) => new URL(r.url).pathname)).toEqual(["/api/orders/1"]);
    });

    test("probe answers 5xx or 429, or the connection fails → no sign-in; the call goes ahead", async () => {
      for (const answer of [() => json({}, 503), () => json({}, 429), () => Promise.reject(Object.assign(new Error("x"), { code: "ECONNRESET" }))]) {
        saveSession(home.dir, { headers: { authorization: "Bearer new" }, ids: {} });
        const { fetch, calls } = fakeFetch((r) => (r.url.endsWith("/api/me") ? answer() : json({ id: "1", total: 5 })));
        const { deps, loginCalls } = makeDeps(fetch, home.dir);
        await client(probeSite(), deps).call(getOrder, { orderId: "1" });
        expect(loginCalls).toEqual([]);
        expect(calls).toHaveLength(2);
      }
    });
  });

  test("login that doesn't complete → session", async () => {
    saved();
    const { fetch } = fakeFetch(() => json({}, 401));
    const { deps } = makeDeps(fetch, home.dir, [null, null]);
    const f = await failure(client(loginSite(), deps).call(getCustomer, { customerId: "C-1" }));
    expect(f.kind).toBe("session");
  });

  test("still 401/403 after a fresh login → drift auth", async () => {
    saved();
    const { fetch, calls } = fakeFetch(() => json({}, 401));
    const { deps } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
    const f = await failure(client(loginSite(), deps).call(getCustomer, { customerId: "C-1" }));
    expect(f.kind).toBe("drift");
    expect(f.fingerprint).toBe("acme:shop:getCustomer:auth::401");
    expect(calls).toHaveLength(2);
  });

  test("no saved session: signs in first; a 401 right after is drift", async () => {
    const { fetch } = fakeFetch(() => json({}, 401));
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer fresh" }]);
    const f = await failure(client(loginSite(), deps).call(getCustomer, { customerId: "C-1" }));
    expect(loginCalls).toEqual([true]);
    expect(f.fingerprint).toBe("acme:shop:getCustomer:auth::401");
  });

  test("a redirect to a login host counts as logged out", async () => {
    saved();
    const { fetch } = fakeFetch((r) =>
      r.headers.authorization === "Bearer new"
        ? json({ data: { getCustomer: { id: "C-1", name: "n" } } })
        : new Response(null, { status: 302, headers: { location: "https://login.example.test/authorize?x=1" } }),
    );
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
    await client(loginSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(loginCalls).toEqual([true]);
  });

  describe("a write redirected to a login host is never sent again (#123)", () => {
    const toLoginHost = (status: number) => new Response(null, { status, headers: { location: "https://login.example.test/authorize?x=1" } });
    for (const status of [302, 303, 307]) {
      test(`a PATCH answered ${status} to a login host: one request, kind session, no headed sign-in`, async () => {
        saved();
        const { fetch, calls } = fakeFetch((r) => (r.headers.authorization === "Bearer new" ? json({ ok: true }) : toLoginHost(status)));
        const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
        const f = await failure(client(loginSite(), deps, true).call(renameOrder, { orderId: "7", name: "N" }));
        expect(f.kind).toBe("session");
        expect(f.message).toContain("not sent again");
        expect(f.details.writeNotResent).toBe(true);
        expect(envNext(f)).toContain("check on the site");
        expect(envNext(f)).toContain("Do not run it again until they confirm");
        expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
        expect(loginCalls).toEqual([true]); // the headless sign-in only (#150)
      });
    }

    test("a PATCH whose 303 leads on the origin, then to a login host, is not sent again either", async () => {
      saved();
      const { fetch, calls } = fakeFetch((r) => (r.method === "PATCH" ? new Response(null, { status: 303, headers: { location: "/done" } }) : toLoginHost(302)));
      const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
      const f = await failure(client(loginSite(), deps, true).call(renameOrder, { orderId: "7", name: "N" }));
      expect(f.kind).toBe("session");
      expect(calls.map((c) => c.method)).toEqual(["PATCH", "GET"]);
      expect(loginCalls).toEqual([true]);
    });

    test("a PATCH answered 401, signed in again and resent, then redirected to a login host: two requests, no further sign-in", async () => {
      saved();
      const { fetch, calls } = fakeFetch((r) => (r.headers.authorization === "Bearer new" ? toLoginHost(303) : json({}, 401)));
      const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }, { authorization: "Bearer newer" }]);
      const f = await failure(client(loginSite(), deps, true).call(renameOrder, { orderId: "7", name: "N" }));
      expect(f.kind).toBe("session");
      expect(f.message).toContain("may have taken effect");
      expect(calls.map((c) => c.method)).toEqual(["PATCH", "PATCH"]);
      expect(loginCalls).toEqual([true]);
    });

    const withRefresh = (renew: (ctx: any) => Promise<unknown>) => loginSite({ login: { ...loginSite().login!, refresh: { renew: renew as never } } });

    test("with login.refresh the session is still renewed (the write is not resent), so the next run is signed in", async () => {
      saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
      const { fetch, calls } = fakeFetch(() => toLoginHost(302));
      const { deps, loginCalls } = makeDeps(fetch, home.dir);
      const s = withRefresh(async (ctx) => (ctx.refresh.token === "r1" ? { headers: { ...ctx.headers, authorization: "Bearer new" }, refresh: { token: "r2" } } : null));
      const f = await failure(client(s, deps, true).call(renameOrder, { orderId: "7", name: "N" }));
      expect(f.kind).toBe("session");
      expect(envNext(f)).toContain("check on the site");
      expect(f.details.next).toContain("the sign-in has been renewed");
      expect(f.details.next).toContain("If it ends this way again, run `shop login` before running it again.");
      expect(f.details.signInRenewed).toBe(true);
      expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
      expect(loginCalls).toEqual([]);
      expect(loadSession(home.dir)!.headers.authorization).toBe("Bearer new");
      expect(loadSession(home.dir)!.refresh).toEqual({ token: "r2" });
    });

    describe("without login.refresh, or when renewing fails, a headless sign-in follows, never headed Chrome (#150)", () => {
      for (const surface of ["cli", "mcp"] as const) {
        test(`${surface}: the headless sign-in from the profile signs the next run in, and the write is not resent`, async () => {
          saved();
          const { fetch, calls } = fakeFetch(() => toLoginHost(303));
          const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
          const f = await failure(new Client(loginSite(), deps, { confirm: true, surface }).call(renameOrder, { orderId: "7", name: "N" }));
          expect(f.kind).toBe("session");
          expect(f.message).toContain("not sent again");
          expect(f.details.writeNotResent).toBe(true);
          expect(f.details.signInRenewed).toBe(true);
          expect(f.details.next).toContain("the sign-in has been renewed");
          expect(envNext(f)).toContain("check on the site");
          expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
          expect(loginCalls).toEqual([true]);
          expect(loadSession(home.dir)!.headers.authorization).toBe("Bearer new");
        });
      }

      test("a headless sign-in that does not complete opens no headed Chrome and keeps login in next", async () => {
        saved();
        const { fetch, calls } = fakeFetch(() => toLoginHost(303));
        const { deps, loginCalls } = makeDeps(fetch, home.dir, [null, { authorization: "Bearer headed" }]);
        const f = await failure(client(loginSite(), deps, true).call(renameOrder, { orderId: "7", name: "N" }));
        expect(f.kind).toBe("session");
        expect(f.details.signInRenewed).toBeUndefined();
        expect(f.details.next).toContain("`shop login`");
        expect(calls.map((c) => c.method)).toEqual(["PATCH"]);
        expect(loginCalls).toEqual([true]);
        expect(loadSession(home.dir)!.headers.authorization).toBe("Bearer old");
      });

      test("a renew that answers null is followed by the headless sign-in", async () => {
        saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
        const { fetch, calls } = fakeFetch(() => toLoginHost(303));
        const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
        const f = await failure(client(withRefresh(async () => null), deps, true).call(renameOrder, { orderId: "7", name: "N" }));
        expect(f.details.signInRenewed).toBe(true);
        expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
        expect(loginCalls).toEqual([true]);
      });

      test("a Chrome that cannot start for the headless sign-in keeps the write's own failure: not found, or a launch that throws (#150 review)", async () => {
        // A plain Error: launchPersistentContext on a profile another Chrome holds (a headed login, a parallel run).
        for (const thrown of [new Failure("session", "Chrome was not found"), new Error("profile in use")]) {
          saved();
          const { fetch } = fakeFetch(() => toLoginHost(303));
          const { deps } = makeDeps(fetch, home.dir);
          deps.login = async () => {
            throw thrown;
          };
          const f = await failure(client(loginSite(), deps, true).call(renameOrder, { orderId: "7", name: "N" }));
          expect(f.kind).toBe("session");
          expect(f.message).toContain("not sent again");
          expect(f.details.writeNotResent).toBe(true);
          expect(f.details.next).toContain("`shop login`");
        }
      });

      test("a headless sign-in that fails with another kind than session (a postLogin Drift) passes it on: it is not hidden behind the write's session failure (#150 review)", async () => {
        saved();
        const { fetch, calls } = fakeFetch(() => toLoginHost(303));
        const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
        const s = loginSite({ login: { ...loginSite().login!, postLogin: async () => { throw new Failure("drift", "postLogin: the site changed", { fingerprint: "acme:shop:getMe:zod:id:invalid_type" }); } } });
        const c = client(s, deps, true);
        const f = await failure(c.call(renameOrder, { orderId: "7", name: "N" }));
        expect(f.kind).toBe("drift");
        expect(f.fingerprint).toBe("acme:shop:getMe:zod:id:invalid_type");
        expect(c.writeNotResent).toBe(true);
        expect(calls.map((r) => r.method)).toEqual(["PATCH"]);
        expect(loginCalls).toEqual([true]);
      });

      test("a Client that may only renew (the Setup page's check) never opens Chrome", async () => {
        saved();
        const { fetch } = fakeFetch(() => toLoginHost(303));
        const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
        const f = await failure(new Client(loginSite(), deps, { confirm: true, reauth: "renew" }).call(renameOrder, { orderId: "7", name: "N" }));
        expect(f.details.signInRenewed).toBeUndefined();
        expect(loginCalls).toEqual([]);
      });
    });

    test("a renew hook that answers null or throws there keeps the write's own failure, with login in next when the headless sign-in fails too", async () => {
      for (const renew of [async () => null, async () => Promise.reject(new Error("boom"))]) {
        home.cleanup();
        home = tempHome();
        saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
        const { fetch, calls } = fakeFetch(() => toLoginHost(303));
        const { deps, loginCalls } = makeDeps(fetch, home.dir);
        const f = await failure(client(withRefresh(renew), deps, true).call(renameOrder, { orderId: "7", name: "N" }));
        expect(f.kind).toBe("session");
        expect(f.message).toContain("not sent again");
        expect(f.details.next).toContain("`shop login`");
        expect(f.details.signInRenewed).toBeUndefined();
        expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
        expect(loginCalls).toEqual([true]);
      }
    });
  });

  describe("a GraphQL write whose root field answered is not sent again on UNAUTHENTICATED below it (#123, reviews 2 and 3)", () => {
    const renameCustomer = defineOperation({
      name: "renameCustomer",
      effect: "write",
      graphql: "mutation renameCustomer($id: String!) { renameCustomer(id: $id) { id owner { email } } }",
      variables: z.object({ id: z.string() }),
      response: z.any(),
    });
    const unauthenticated = { message: "not signed in", path: ["renameCustomer", "owner"], extensions: { code: "UNAUTHENTICATED" } };

    const ranButUnauthenticated = () => json({ data: { renameCustomer: { id: "C-1", owner: null } }, errors: [unauthenticated] });

    // An earlier Operation of the run answered with this Session: it is current, so the field's refusal is no lost sign-in.
    const readFirst = (r: { body: any }) => (r.body?.operationName === "getCustomer" ? json({ data: { getCustomer: { id: "C-1", name: "n" } } }) : ranButUnauthenticated());
    const readThenWrite = async (c: Client) => {
      await c.call(getCustomer, { customerId: "C-1" });
      return failure(c.call(renameCustomer, { id: "C-1" }));
    };

    test("root data plus an UNAUTHENTICATED field error, the Session proven by an earlier answer of the run: one request, no sign-in, drift auth saying the write ran, on every run (#154)", async () => {
      // The site took the sign-in for the write itself: a field-level refusal is no lost sign-in, so no run asks for login.
      for (let runs = 0; runs < 2; runs++) {
        saved();
        const { fetch, calls } = fakeFetch(readFirst);
        const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
        const c = client(loginSite(), deps, true);
        const f = await readThenWrite(c);
        expect(f.kind).toBe("drift");
        expect(f.fingerprint).toBe("acme:shop:renameCustomer:auth::UNAUTHENTICATED");
        expect(f.message).toContain("not sent again");
        expect(f.details.writeRan).toBe(true);
        expect(f.details.next).toBeUndefined();
        for (const surface of ["cli", "mcp"] as const) {
          const e = errorEnvelope(f, loginSite(), surface).error;
          // The root field proves it ran: no hedge, and nothing that invites running it again (#156).
          expect(e.next).toStartWith("Tell the user the write ran on the site and was not sent again. Do not run it again");
          expect(`${e.message} ${e.next}`).not.toMatch(/login|sign in again/);
          for (const text of [e.message, e.next]) {
            expect(text).not.toContain("may");
            expect(text).not.toContain("run it again.");
            expect(text).not.toContain("then run it again");
          }
        }
        expect(calls.filter((r) => r.body?.operationName === "renameCustomer")).toHaveLength(1);
        expect(loginCalls).toEqual([]);
        // A 2xx with a non-null root field is a write answered with success (#155).
        expect(c.writeSent).toBe(true);
        expect(c.writeNotResent).toBe(true);
        expect(loadSession(home.dir)!.headers.authorization).toBe("Bearer old");
      }
    });

    test("a Session login.sessionProbe answered 2xx in this run is proven too: drift auth, nothing renewed, no sign-in (#154 review)", async () => {
      saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
      const { fetch, calls } = fakeFetch((r) => (r.url.endsWith("/api/me") ? json({ ok: true }) : ranButUnauthenticated()));
      const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
      let renews = 0;
      const s = loginSite({ login: { ...loginSite().login!, sessionProbe: "/api/me", refresh: { renew: async (ctx: any) => (renews++, { headers: { ...ctx.headers, authorization: "Bearer new" }, refresh: { token: "r2" } }) } } });
      const f = await failure(client(s, deps, true).call(renameCustomer, { id: "C-1" }));
      expect(f.kind).toBe("drift");
      expect(f.fingerprint).toBe("acme:shop:renameCustomer:auth::UNAUTHENTICATED");
      expect(f.details.signInRenewed).toBeUndefined();
      expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/me", "/graphql"]);
      expect(renews).toBe(0);
      expect(loginCalls).toEqual([]);
      expect(loadSession(home.dir)!.refresh).toEqual({ token: "r1" });
    });

    test("a Session this run signed in with is proven too: drift auth, no further sign-in (#154)", async () => {
      const { fetch, calls } = fakeFetch(ranButUnauthenticated);
      const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }, { authorization: "Bearer newer" }]);
      const f = await failure(client(loginSite(), deps, true).call(renameCustomer, { id: "C-1" }));
      expect(f.kind).toBe("drift");
      expect(calls).toHaveLength(1);
      expect(loginCalls).toHaveLength(1);
    });

    describe("a saved Session nothing in the run has proven yet may have expired: a server that runs a guest-capable mutation anonymously answers so too (#154, review)", () => {
      const RAN = "Tell the user the write ran on the site and was not sent again. Do not run it again";
      const noRerun = (f: Failure) => {
        for (const surface of ["cli", "mcp"] as const) {
          const e = errorEnvelope(f, loginSite(), surface).error;
          expect(e.next).toStartWith(RAN);
          for (const text of [e.message, e.next]) {
            expect(text).not.toContain("may");
            expect(text).not.toContain("run it again.");
            expect(text).not.toContain("then run it again");
          }
        }
      };

      test("with login.refresh: renewed there, not sent again, session saying the write ran", async () => {
        saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
        const { fetch, calls } = fakeFetch(ranButUnauthenticated);
        const { deps, loginCalls } = makeDeps(fetch, home.dir);
        const s = loginSite({ login: { ...loginSite().login!, refresh: { renew: async (ctx: any) => ({ headers: { ...ctx.headers, authorization: "Bearer new" }, refresh: { token: "r2" } }) } } });
        const f = await failure(client(s, deps, true).call(renameCustomer, { id: "C-1" }));
        expect(f.kind).toBe("session");
        expect(f.message).toContain("not sent again");
        expect(f.details.writeRan).toBe(true);
        expect(f.details.writeNotResent).toBe(true);
        expect(f.details.signInRenewed).toBe(true);
        noRerun(f);
        expect(envNext(f)).toContain("The sign-in has been renewed.");
        expect(calls).toHaveLength(1);
        expect(loginCalls).toEqual([]);
        expect(loadSession(home.dir)!.headers.authorization).toBe("Bearer new");
      });

      test("without login.refresh: the headless sign-in, never headed Chrome; when it does not complete, next names login", async () => {
        for (const logins of [[{ authorization: "Bearer new" }], [null, { authorization: "Bearer headed" }]]) {
          const completes = logins[0] !== null;
          saved();
          const { fetch, calls } = fakeFetch(ranButUnauthenticated);
          const { deps, loginCalls } = makeDeps(fetch, home.dir, logins);
          const f = await failure(client(loginSite(), deps, true).call(renameCustomer, { id: "C-1" }));
          expect(f.kind).toBe("session");
          expect(f.details.writeRan).toBe(true);
          noRerun(f);
          expect(calls).toHaveLength(1);
          expect(loginCalls).toEqual([true]);
          if (completes) {
            expect(f.details.signInRenewed).toBe(true);
            expect(loadSession(home.dir)!.headers.authorization).toBe("Bearer new");
          } else {
            expect(f.details.signInRenewed).toBeUndefined();
            expect(envNext(f)).toContain("Run `shop login` before the next step.");
            expect(loadSession(home.dir)!.headers.authorization).toBe("Bearer old");
          }
        }
      });
    });

    test("its answer is dropped, and the message says so: no value of it reaches the envelope (#157)", async () => {
      saved();
      const { fetch } = fakeFetch(() => json({ data: { renameCustomer: { id: "planted-new-id", owner: null } }, errors: [unauthenticated] }));
      const { deps } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
      const f = await failure(client(loginSite(), deps, true).call(renameCustomer, { id: "C-1" }));
      expect(f.message).toContain("Its answer (such as the id of what it created) is not passed on: find it on the site.");
      expect(JSON.stringify(errorEnvelope(f, loginSite()))).not.toContain("planted-new-id");
    });

    test("the same answered with a non-2xx status is not sent again either, but not marked writeSent (#155)", async () => {
      saved();
      const { fetch, calls } = fakeFetch(() => json({ data: { renameCustomer: { id: "C-1", owner: null } }, errors: [unauthenticated] }, 401));
      const { deps } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
      const c = client(loginSite(), deps, true);
      const f = await failure(c.call(renameCustomer, { id: "C-1" }));
      expect(f.details.writeNotResent).toBe(true);
      expect(calls).toHaveLength(1);
      expect(c.writeSent).toBe(false);
    });

    test("with login.refresh and a proven Session it is left alone: nothing is renewed, so the refresh token is not rotated (#154)", async () => {
      saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
      const { fetch } = fakeFetch(readFirst);
      const { deps, loginCalls } = makeDeps(fetch, home.dir);
      let renews = 0;
      const s = loginSite({ login: { ...loginSite().login!, refresh: { renew: async (ctx: any) => (renews++, { headers: { ...ctx.headers, authorization: "Bearer new" }, refresh: { token: "r2" } }) } } });
      const f = await readThenWrite(client(s, deps, true));
      expect(f.kind).toBe("drift");
      expect(f.details.signInRenewed).toBeUndefined();
      expect(envNext(f)).not.toContain("run it again.");
      expect(renews).toBe(0);
      expect(loginCalls).toEqual([]);
      expect(loadSession(home.dir)!.headers.authorization).toBe("Bearer old");
      expect(loadSession(home.dir)!.refresh).toEqual({ token: "r1" });
    });

    test("on auth none it is drift auth, never session, and names no login, with or without bootstrap (#153)", async () => {
      let boots = 0;
      for (const site of [makeSite({ bootstrap: async () => ({ headers: { "x-csrf": `t${++boots}` } }) }), makeSite()]) {
        const { fetch, calls } = fakeFetch(ranButUnauthenticated);
        const { deps, loginCalls } = makeDeps(fetch, home.dir);
        const c = client(site, deps, true);
        const f = await failure(c.call(renameCustomer, { id: "C-1" }));
        expect(f.kind).toBe("drift");
        expect(f.fingerprint).toBe("acme:shop:renameCustomer:auth::UNAUTHENTICATED");
        expect(f.details.writeRan).toBe(true);
        expect(f.details.writeNotResent).toBe(true);
        expect(f.message).toContain("not sent again");
        for (const surface of ["cli", "mcp"] as const) {
          const e = errorEnvelope(f, site, surface).error;
          expect(e.next).toStartWith("Tell the user the write ran on the site and was not sent again. Do not run it again");
          expect(`${e.message} ${e.next}`).not.toMatch(/login|sign in again/);
        }
        expect(calls).toHaveLength(1);
        expect(loginCalls).toEqual([]);
        expect(c.writeSent).toBe(true);
      }
      // The write ran with the bootstrap's headers of this run: it is not rerun for a write that is not sent again.
      expect(boots).toBe(1);
    });

    test("on auth none with a bootstrap from an earlier run, nothing proves it current: bootstrap is rerun, the write not sent again, and no Drift: what bootstrap fetched likely expired (#153, #154 review, review)", async () => {
      let boots = 0;
      const site = makeSite({ bootstrap: async () => ({ headers: { "x-csrf": `t${++boots}` } }) });
      saveSession(home.dir, { headers: { "x-csrf": "stale" }, ids: {}, bootstrapStamp: bootstrapStamp(site) });
      const { fetch, calls } = fakeFetch(ranButUnauthenticated);
      const { deps } = makeDeps(fetch, home.dir);
      const c = client(site, deps, true);
      const f = await failure(c.call(renameCustomer, { id: "C-1" }));
      expect(f.kind).toBe("network");
      expect(f.fingerprint).toBeUndefined();
      expect(f.details.writeRan).toBe(true);
      expect(f.details.writeNotResent).toBe(true);
      expect(f.message).toContain("bootstrap has been rerun");
      expect(c.writeSent).toBe(true);
      for (const surface of ["cli", "mcp"] as const) {
        const e = errorEnvelope(f, site, surface).error;
        expect(e.next).toStartWith("Tell the user the write ran on the site and was not sent again. Do not run it again");
        expect(e.next).not.toContain("isn't responding");
        expect(`${e.message} ${e.next}`).not.toMatch(/login|sign in again|feedback|has changed/);
      }
      expect(calls).toHaveLength(1);
      expect(boots).toBe(1);
      expect(loadSession(home.dir)!.headers["x-csrf"]).toBe("t1");
    });

    test("UNAUTHENTICATED with a null root (the mutation did not run) still signs in and sends it again", async () => {
      saved();
      const { fetch, calls } = fakeFetch((r) => (r.headers.authorization === "Bearer new" ? json({ data: { renameCustomer: { id: "C-1", owner: null } } }) : json({ data: { renameCustomer: null }, errors: [unauthenticated] })));
      const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
      await client(loginSite(), deps, true).call(renameCustomer, { id: "C-1" });
      expect(calls).toHaveLength(2);
      expect(loginCalls).toEqual([true]);
    });
  });

  test("GraphQL UNAUTHENTICATED counts as logged out", async () => {
    saved();
    const { fetch } = fakeFetch((r) =>
      r.headers.authorization === "Bearer new"
        ? json({ data: { getCustomer: { id: "C-1", name: "n" } } })
        : json({ errors: [{ message: "not signed in", extensions: { code: "UNAUTHENTICATED" } }], data: null }),
    );
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
    await client(loginSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(loginCalls).toEqual([true]);
  });

  test("postLogin gets the captured headers and its ids are saved; values are strings", async () => {
    let seen: Record<string, string> = {};
    const site = loginSite({
      login: {
        startUrl: "https://shop.example.test/",
        hosts: [],
        tokenRequest: "/graphql",
        postLogin: async (ctx) => {
          seen = ctx.headers;
          return { customerId: ctx.decodeJwt(ctx.headers.authorization).sub as string, n: 7 as unknown as string };
        },
      },
    });
    const token = `Bearer x.${Buffer.from(JSON.stringify({ sub: "C-9" })).toString("base64url")}.y`;
    const { fetch } = fakeFetch(() => json({}));
    const { deps } = makeDeps(fetch, home.dir, [{ authorization: token }]);
    await client(site, deps).signIn(false);
    expect(seen.authorization).toBe(token);
    expect(loadSession(home.dir)!.ids).toEqual({ customerId: "C-9", n: "7" });
  });
});

describe("auth none", () => {
  test("401 → bootstrap reruns once → retry succeeds", async () => {
    let boots = 0;
    const site = makeSite({ bootstrap: async () => ({ headers: { "x-csrf": `t${++boots}` } }) });
    saveSession(home.dir, { headers: { "x-csrf": "stale" }, ids: {}, bootstrapStamp: bootstrapStamp(site) });
    const { fetch } = fakeFetch((r) => (r.headers["x-csrf"] === "t1" ? json({ data: { getCustomer: { id: "C", name: "n" } } }) : json({}, 401)));
    const { deps, loginCalls } = makeDeps(fetch, home.dir);
    await client(site, deps).call(getCustomer, { customerId: "C" });
    expect(boots).toBe(1);
    expect(loginCalls).toEqual([]);
    expect(loadSession(home.dir)!.headers).toEqual({ "x-csrf": "t1" });
  });

  test("ctx.cookies() in a hook: the cookies ctx.fetch's answers set, so a bootstrap needs no Set-Cookie parsing (#95, cold read)", async () => {
    let seen: Record<string, string> = {};
    const site = makeSite({
      bootstrap: async (ctx) => {
        await ctx.fetch(`${ctx.origin}/`);
        seen = await ctx.cookies();
        return { headers: { "x-csrf": seen.csrf ?? "" } };
      },
    });
    const { fetch } = fakeFetch((r) =>
      new URL(r.url).pathname === "/"
        ? new Response("<html></html>", { headers: [["content-type", "text/html"], ["set-cookie", "csrf=t1; Path=/"], ["set-cookie", "other=x; Path=/; HttpOnly"]] })
        : json({ data: { getCustomer: { id: "C", name: "n" } } }),
    );
    await client(site, makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C" });
    expect(seen).toEqual({ csrf: "t1", other: "x" });
  });

  test("ctx.cookies() asks transport browser's Chrome with the session's cookie, and passes on a Failure (no Chrome) (review)", async () => {
    // accounts runs with the saved session (bootstrap, by design, with an empty one).
    saveSession(home.dir, { headers: { cookie: "sid=s1" }, ids: {} });
    const asked: (string | undefined)[] = [];
    const reads = loginSite({ accounts: async (ctx) => [(await ctx.cookies()).k ?? "none"] });
    const { fetch } = fakeFetch(() => json({}));
    const { deps } = makeDeps(fetch, home.dir);
    deps.cookies = async (cookie) => (asked.push(cookie), { k: "v" });
    expect(await client(reads, deps).listAccounts(true)).toEqual([{ id: "v" }]);
    expect(asked).toEqual(["sid=s1"]);
    deps.cookies = async () => {
      throw new Failure("input", "Google Chrome was not found");
    };
    const e = await failure(client(reads, deps).listAccounts(true));
    expect([e.kind, e.message]).toEqual(["input", "Google Chrome was not found"]);
  });

  test("a bootstrap rerun releases transport browser's Chrome first, so its ctx.cookies() is not the stale jar (review)", async () => {
    let boots = 0;
    const order: string[] = [];
    const site = makeSite({ bootstrap: async () => (order.push("bootstrap"), { headers: { "x-csrf": `t${++boots}` } }) });
    saveSession(home.dir, { headers: { "x-csrf": "stale" }, ids: {}, bootstrapStamp: bootstrapStamp(site) });
    const { fetch } = fakeFetch((r) => (r.headers["x-csrf"] === "t1" ? json({ data: { getCustomer: { id: "C", name: "n" } } }) : json({}, 401)));
    const { deps } = makeDeps(fetch, home.dir);
    deps.release = async () => void order.push("release");
    await client(site, deps).call(getCustomer, { customerId: "C" });
    expect(order).toEqual(["release", "bootstrap"]);
  });

  test("bootstrap runs before the first call and is cached", async () => {
    let boots = 0;
    const site = makeSite({ bootstrap: async () => ({ headers: { cookie: `c${++boots}` } }) });
    const { fetch, calls } = fakeFetch(() => json({ data: { getCustomer: { id: "C", name: "n" } } }));
    const { deps } = makeDeps(fetch, home.dir);
    await client(site, deps).call(getCustomer, { customerId: "C" });
    await client(site, deps).call(getCustomer, { customerId: "C" });
    expect(boots).toBe(1);
    expect(calls.map((c) => c.headers.cookie)).toEqual(["c1", "c1"]);
  });

  test("a session.json another bootstrap or plugin version saved is not reused: bootstrap reruns first, so a fix to it needs no deleted session.json (cold read)", async () => {
    // The fix: a bot wall that lets through only a request with the cookie the page's script sets.
    const walled = (r: { headers: Record<string, string> }) => (r.headers.cookie === "shop_bw=1" ? json({ data: { getCustomer: { id: "C", name: "n" } } }) : html("<!doctype html><title>Just a moment...</title><div id=cf-chl-widget>Checking your browser</div>", 403));
    const before = makeSite({ bootstrap: async () => ({ headers: {} }) });
    const after = makeSite({ bootstrap: async () => ({ headers: { cookie: "shop_bw=1" } }) });
    expect(bootstrapStamp(after)).not.toBe(bootstrapStamp(before));
    expect(bootstrapStamp({ ...before, version: "9.9.9" })).not.toBe(bootstrapStamp(before));
    for (const saved of [bootstrapStamp(before), undefined]) {
      saveSession(home.dir, { headers: {}, ids: {}, ...(saved && { bootstrapStamp: saved }) });
      const { fetch, calls } = fakeFetch(walled);
      const { deps, notes } = makeDeps(fetch, home.dir);
      const out: any = await client(after, deps).call(getCustomer, { customerId: "C" });
      expect(out.data.getCustomer.id).toBe("C");
      expect(calls).toHaveLength(1);
      expect(notes.join("\n")).toContain("rerunning bootstrap");
      expect(loadSession(home.dir)!).toMatchObject({ headers: { cookie: "shop_bw=1" }, bootstrapStamp: bootstrapStamp(after) });
    }
    // The same bootstrap's session is reused, so a block it meets is reported without another bootstrap.
    let boots = 0;
    const same = makeSite({ bootstrap: async () => (boots++, { headers: {} }) });
    saveSession(home.dir, { headers: {}, ids: {}, bootstrapStamp: bootstrapStamp(same) });
    const e = await failure(client(same, makeDeps(fakeFetch(walled).fetch, home.dir).deps).call(getCustomer, { customerId: "C" }));
    expect([e.kind, e.details.blocked, boots]).toEqual(["network", "cloudflare", 0]);
  });

  describe("bootstrap's ctx.pageRequest (#103)", () => {
    const API = "https://search.example.test";
    const PAGE = "https://www.site.example.test/events";
    const fromPage = (overrides: Parameters<typeof makeSite>[0] = {}) =>
      makeSite({
        origin: API,
        bootstrap: async (ctx) => {
          const r = await ctx.pageRequest(PAGE, "/1/indexes/");
          return { headers: { "x-key": new URL(r.url).searchParams.get("key") ?? r.headers["x-key"] ?? "" } };
        },
        ...overrides,
      });
    const seenBy = (answers: Array<Awaited<ReturnType<NonNullable<Deps["pageRequest"]>>>>) => {
      const asked: [string, string | RegExp][] = [];
      const pageRequest: Deps["pageRequest"] = async (url, match) => (asked.push([url, match]), answers.shift()!);
      return { asked, pageRequest };
    };

    test("without bootstrapNeedsChrome it is a bug naming the field, and opens no Chrome", async () => {
      const spy = seenBy([{ request: { url: `${API}/1/indexes/events/query`, headers: { "x-key": "k1" } } }]);
      const { fetch, calls } = fakeFetch(() => json({}));
      const { deps } = makeDeps(fetch, home.dir);
      deps.pageRequest = spy.pageRequest;
      const e = await client(fromPage(), deps).call(getCustomer, { customerId: "C" }).catch((x) => x);
      expect(e).toBeInstanceOf(ContractError);
      expect(e.message).toContain("bootstrapNeedsChrome: true");
      expect(spy.asked).toEqual([]);
      expect(calls).toEqual([]);
    });

    test("with bootstrapNeedsChrome, the page's matching request feeds bootstrap's headers, and a 401 reruns it", async () => {
      const spy = seenBy([
        { request: { url: `${API}/1/indexes/events/query?key=k1`, headers: {} } },
        { request: { url: `${API}/1/indexes/events/query`, headers: { "x-key": "k2" }, body: "{}" } },
      ]);
      const site = fromPage({ bootstrapNeedsChrome: true });
      const { fetch, calls } = fakeFetch((r) => (r.headers["x-key"] === "k1" ? json({}, 401) : json({ data: { getCustomer: { id: "C", name: "n" } } })));
      const { deps } = makeDeps(fetch, home.dir);
      deps.pageRequest = spy.pageRequest;
      // The first run's bootstrap reads the key from the request's query string.
      await client(site, deps).call(getCustomer, { customerId: "C" }).catch(() => {});
      expect(loadSession(home.dir)!.headers).toEqual({ "x-key": "k1" });
      // The next run's 401 reruns it: this time the key is a header of the request.
      const out: any = await client(site, deps).call(getCustomer, { customerId: "C" });
      expect(out.data.getCustomer.id).toBe("C");
      expect(calls.map((c) => c.headers["x-key"])).toEqual(["k1", "k1", "k2"]);
      expect(spy.asked).toEqual([[PAGE, "/1/indexes/"], [PAGE, "/1/indexes/"]]);
      expect(loadSession(home.dir)!.headers).toEqual({ "x-key": "k2" });
    });

    test("a page a bot wall answered is a block, even from Chrome; a page with no matching request is a bug naming the match", async () => {
      const site = fromPage({ bootstrapNeedsChrome: true });
      const { deps } = makeDeps(fakeFetch(() => json({})).fetch, home.dir);
      deps.pageRequest = seenBy([{ blocked: "cloudflare" }]).pageRequest;
      const blocked = await failure(client(site, deps).call(getCustomer, { customerId: "C" }));
      expect([blocked.kind, blocked.details.blocked]).toEqual(["network", "cloudflare"]);
      expect(blocked.message).toContain("even from Chrome");
      deps.pageRequest = seenBy([{ none: true }]).pageRequest;
      const none = await client(site, deps).call(getCustomer, { customerId: "C" }).catch((x) => x);
      expect(none).toBeInstanceOf(ContractError);
      expect(none.message).toBe(`ctx.pageRequest: ${PAGE} sent no request matching /1/indexes/ within 30 s`);
    });

    test("a page that ended on site.signInWall is the sign-in wall, even from Chrome: try again in a few hours (#213)", async () => {
      const site = fromPage({ bootstrapNeedsChrome: true, signInWall: { paths: ["/login"] } });
      const { deps } = makeDeps(fakeFetch(() => json({})).fetch, home.dir);
      deps.pageRequest = seenBy([{ blocked: SIGN_IN_WALL }]).pageRequest;
      const e = await failure(client(site, deps).call(getCustomer, { customerId: "C" }));
      expect([e.kind, e.details.blocked]).toEqual(["network", SIGN_IN_WALL]);
      expect(e.message).toBe("site.ts: the site showed its sign-in page instead, even from Chrome, as it does to a signed-out visitor whose address has asked much lately (signInWall).");
      expect(errorEnvelope(e, site).error.next).toMatch(/in a few hours/);
    });
  });

  test("still 403 after bootstrap → drift auth, never session", async () => {
    const site = makeSite({ bootstrap: async () => ({ headers: {} }) });
    saveSession(home.dir, { headers: {}, ids: {}, bootstrapStamp: bootstrapStamp(site) });
    const { fetch } = fakeFetch(() => json({}, 403));
    const f = await failure(client(site, makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C" }));
    expect(f.kind).toBe("drift");
    expect(f.fingerprint).toBe("acme:shop:getCustomer:auth::403");
  });

  test("no bootstrap: 401 is drift at once", async () => {
    const { fetch, calls } = fakeFetch(() => json({}, 401));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C" }));
    expect(f.kind).toBe("drift");
    expect(calls).toHaveLength(1);
  });
});

describe("drift", () => {
  test("404 and 405 on a REST path → drift http", async () => {
    for (const status of [404, 405]) {
      const { fetch } = fakeFetch(() => json({}, status));
      const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(getOrder, { orderId: "1" }));
      expect(f.kind).toBe("drift");
      expect(f.fingerprint).toBe(`acme:shop:GET /api/orders/{orderId}:http::${status}`);
    }
  });

  test("GraphQL 'Cannot query field' → drift graphql with schema coordinates", async () => {
    const { fetch } = fakeFetch(() =>
      json({ errors: [{ message: 'Cannot query field "status" on type "Product".', extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] }, 400),
    );
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(listProducts, { customerId: "C" }));
    expect(f.kind).toBe("drift");
    expect(f.fingerprint).toBe("acme:shop:listProducts:graphql:Product.status:GRAPHQL_VALIDATION_FAILED");
  });

  test("GraphQL validation code without a known message → drift graphql", async () => {
    const { fetch } = fakeFetch(() => json({ errors: [{ message: "whatever", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] }));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(listProducts, { customerId: "C" }));
    expect(f.fingerprint).toBe("acme:shop:listProducts:graphql::GRAPHQL_VALIDATION_FAILED");
    expect(f.message).not.toContain("whatever");
  });

  test("a persisted query's hash the site no longer knows (#250) → drift graphql PERSISTED_QUERY_NOT_FOUND, by code or by Apollo's message", async () => {
    const persisted = defineOperation({ ...listProducts, persistedQuery: { sha256Hash: "b".repeat(64) } });
    for (const error of [{ message: "PersistedQueryNotFound", extensions: { code: "PERSISTED_QUERY_NOT_FOUND" } }, { message: "PersistedQueryNotFound" }]) {
      const { fetch } = fakeFetch(() => json({ errors: [error] }));
      const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(persisted, { customerId: "C" }));
      expect(f.kind).toBe("drift");
      expect(f.fingerprint).toBe("acme:shop:listProducts:graphql::PERSISTED_QUERY_NOT_FOUND");
      expect(f.message).toContain("hash");
    }
  });

  test("a persisted query's hash missing from the server's list (#250) → the same drift, by Apollo Router's and GraphQL Yoga's PERSISTED_QUERY_NOT_IN_LIST", async () => {
    const persisted = defineOperation({ ...listProducts, persistedQuery: { sha256Hash: "b".repeat(64) } });
    for (const error of [{ message: "Persisted query 'Q-PLANTED-1' not found in the persisted query list", extensions: { code: "PERSISTED_QUERY_NOT_IN_LIST" } }, { message: "PersistedQueryNotFound", extensions: { code: "PERSISTED_QUERY_NOT_IN_LIST" } }]) {
      const { fetch } = fakeFetch(() => json({ errors: [error] }, 400));
      const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(persisted, { customerId: "C" }));
      expect(f.fingerprint).toBe("acme:shop:listProducts:graphql::PERSISTED_QUERY_NOT_FOUND");
      expect(f.message).not.toContain("Q-PLANTED-1");
    }
  });

  test("a server that runs only persisted queries refuses the query text (#250) → drift graphql PERSISTED_QUERY_REQUIRED, at any status, no server text kept", async () => {
    const refusals = [
      { message: "This server runs only the operations on its safelist (S-PLANTED-1)", extensions: { code: "PERSISTED_QUERY_ID_REQUIRED" } }, // Apollo Router require_id, GraphQL Yoga
      { message: "S-PLANTED-1", extensions: { code: "QUERY_NOT_IN_SAFELIST" } }, // Apollo Router safelist
      { message: "PersistedQueryOnly", extensions: { code: "CANNOT_SEND_PQ_ID_AND_BODY" } }, // GraphQL Yoga, Hive Gateway
      { message: "query is not allowed", extensions: { path: "$", code: "validation-failed" } }, // Hasura allowlist
      { message: "query is not in any of the allowlists", extensions: { code: "validation-failed" } }, // Hasura allowlist, per role
      { message: "Must provide operation id" }, // Envelop onlyPersisted
      { message: "S-PLANTED-1: only persisted queries are accepted here" },
      { message: "Send a trusted document (S-PLANTED-1)", extensions: { code: "S_PLANTED_CODE" } },
    ];
    for (const status of [200, 400, 401, 403]) {
      for (const error of refusals) {
        const { fetch } = fakeFetch(() => json({ errors: [error] }, status));
        const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(listProducts, { customerId: "C" }));
        expect(f.kind).toBe("drift");
        expect(f.fingerprint).toBe("acme:shop:listProducts:graphql::PERSISTED_QUERY_REQUIRED");
        expect(f.diff).toEqual([]);
        expect(f.message).toContain("persisted quer");
        expect(f.message).toContain("hash");
        expect(JSON.stringify({ m: f.message, d: f.details, fp: f.fingerprint })).not.toContain("PLANTED");
      }
    }
  });

  test("a persisted-query refusal answered 401 or 403 (#250) is that Drift, not auth: nothing renewed, no sign-in, no bootstrap rerun, sent once", async () => {
    const persisted = defineOperation({ ...listProducts, persistedQuery: { sha256Hash: "b".repeat(64) } });
    const cases: [typeof listProducts, unknown, string][] = [
      [listProducts, { message: "Only persisted queries are allowed" }, "PERSISTED_QUERY_REQUIRED"],
      [listProducts, { message: "S-PLANTED-1", extensions: { code: "PERSISTED_QUERY_ID_REQUIRED" } }, "PERSISTED_QUERY_REQUIRED"],
      [persisted, { message: "PersistedQueryNotFound", extensions: { code: "PERSISTED_QUERY_NOT_FOUND" } }, "PERSISTED_QUERY_NOT_FOUND"],
    ];
    for (const status of [401, 403]) {
      for (const [op, error, code] of cases) {
        saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
        let renews = 0;
        const login = loginSite({ login: { ...loginSite().login!, refresh: { renew: async (ctx: any) => (renews++, { headers: { ...ctx.headers, authorization: "Bearer new" }, refresh: { token: "r2" } }) } } });
        const signedIn = fakeFetch(() => json({ errors: [error] }, status));
        const { deps, loginCalls } = makeDeps(signedIn.fetch, home.dir, [{ authorization: "Bearer chrome" }]);
        const f = await failure(client(login, deps).call(op, { customerId: "C" }));
        expect(f.fingerprint).toBe(`acme:shop:listProducts:graphql::${code}`);
        expect({ renews, loginCalls, sent: signedIn.calls.length }).toEqual({ renews: 0, loginCalls: [], sent: 1 });
        expect(loadSession(home.dir)!.refresh).toEqual({ token: "r1" });

        let boots = 0;
        const none = makeSite({ bootstrap: async () => (boots++, { headers: {} }) });
        const anonymous = fakeFetch(() => json({ errors: [error] }, status));
        const g = await failure(client(none, makeDeps(anonymous.fetch, home.dir).deps).call(op, { customerId: "C" }));
        expect(g.fingerprint).toBe(`acme:shop:listProducts:graphql::${code}`);
        expect({ boots, sent: anonymous.calls.length }).toEqual({ boots: 1, sent: 1 });
      }
    }
  });

  test("a 401 or 403 whose errors are no persisted-query refusal still goes the auth way (#250)", async () => {
    const persisted = defineOperation({ ...listProducts, persistedQuery: { sha256Hash: "b".repeat(64) } });
    const cases: [typeof listProducts, unknown][] = [
      [listProducts, { errors: [{ message: "Forbidden", extensions: { code: "FORBIDDEN" } }] }],
      [listProducts, {}],
      [persisted, { errors: [{ message: "Only persisted queries are allowed" }] }], // a hash sent: no refusal of text
    ];
    for (const status of [401, 403]) {
      for (const [op, body] of cases) {
        saved();
        const { fetch, calls } = fakeFetch((r) => (r.headers.authorization === "Bearer new" ? json({ data: { listProducts: [{ id: "P1", status: "active" }] } }) : json(body, status)));
        const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
        expect(await client(loginSite(), deps).call(op, { customerId: "C" })).toMatchObject({ data: { listProducts: [{ id: "P1" }] } });
        expect(loginCalls).toEqual([true]);
        expect(calls).toHaveLength(2);
      }
    }
  });

  test("a validation or input error naming an allowlist stays what it is, not PERSISTED_QUERY_REQUIRED (#250)", async () => {
    const answers: [unknown, string][] = [
      [{ message: 'Cannot query field "allowlist" on type "Product".', extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }, "graphql:Product.allowlist:GRAPHQL_VALIDATION_FAILED"],
      [{ message: "The address is not on the allowlist", extensions: { code: "BAD_USER_INPUT" } }, "input-rejected::BAD_USER_INPUT"],
    ];
    for (const [error, rest] of answers) {
      const { fetch } = fakeFetch(() => json({ errors: [error] }, 400));
      const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(listProducts, { customerId: "C" }));
      expect(f.fingerprint).toBe(`acme:shop:listProducts:${rest}`);
    }
  });

  test("a field's error naming an allowlist beside data that answers, or an allowlist of no query, is no PERSISTED_QUERY_REQUIRED (#250)", async () => {
    const products = { listProducts: [{ id: "P1", status: "active" }] };
    const field = fakeFetch(() => json({ data: products, errors: [{ message: "This query field is not on your plan's allowlist", path: ["listProducts", 0, "price"], extensions: { code: "FORBIDDEN" } }] }));
    expect(await client(makeSite(), makeDeps(field.fetch, home.dir).deps).call(listProducts, { customerId: "C" })).toMatchObject({ data: products });
    const origin = fakeFetch(() => json({ errors: [{ message: "This origin is not on the allowlist", extensions: { code: "FORBIDDEN" } }] }));
    const f = await failure(client(makeSite(), makeDeps(origin.fetch, home.dir).deps).call(listProducts, { customerId: "C" }));
    expect(f.fingerprint).not.toContain("PERSISTED_QUERY_REQUIRED");
  });

  test("GraphQL BAD_USER_INPUT → drift input-rejected, message keeps no server text", async () => {
    const { fetch } = fakeFetch(() => json({ errors: [{ message: 'Variable "$customerId" got invalid value "C-777"', extensions: { code: "BAD_USER_INPUT" } }] }));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(listProducts, { customerId: "C" }));
    expect(f.fingerprint).toBe("acme:shop:listProducts:input-rejected::BAD_USER_INPUT");
    expect(JSON.stringify({ m: f.message, d: f.details })).not.toContain("C-777");
  });

  test("REST 400/422 → drift input-rejected", async () => {
    for (const status of [400, 422]) {
      const { fetch } = fakeFetch(() => json({ error: "bad" }, status));
      const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps, true).call(renameOrder, { orderId: "1", name: "x" }));
      expect(f.fingerprint).toBe(`acme:shop:PATCH /api/orders/{orderId}:input-rejected::${status}`);
    }
  });

  describe("REST 400/422 that names the rejected fields", () => {
    const reject = async (body: unknown, status = 400) => {
      const { fetch } = fakeFetch(() => json(body, status));
      return failure(client(makeSite(), makeDeps(fetch, home.dir).deps, true).call(renameOrder, { orderId: "1", name: "x" }));
    };
    const op = "acme:shop:PATCH /api/orders/{orderId}:input-rejected";

    test("errors object: declared fields are named, other keys are {}, messages never leak", async () => {
      const f = await reject({ errorMessages: [], errors: { name: 'Value "Kim Secret" is invalid', "kim@example.test": "x" } });
      expect(f.fingerprint).toBe(`${op}:name:400`);
      expect(f.diff).toEqual([
        { path: "name", code: "rejected" },
        { path: "{}", code: "rejected" },
      ]);
      expect(f.message).toContain("at name, {}");
      const all = JSON.stringify({ m: f.message, d: f.details, diff: f.diff, fp: f.fingerprint });
      expect(all).not.toContain("Kim Secret");
      expect(all).not.toContain("kim@example.test");
    });

    test("a wrapped fieldErrors names the field; envelope keys, numbers and a route add nothing; no text leaks", async () => {
      const f = await reject({ errors: { formErrors: ["Kim Secret"], fieldErrors: { name: ["Kim Secret is too short"] }, message: "Kim Secret", code: 7 } });
      expect(f.fingerprint).toBe(`${op}:name:400`);
      expect(f.diff).toEqual([{ path: "name", code: "rejected" }]);
      expect(JSON.stringify({ m: f.message, d: f.details, diff: f.diff, fp: f.fingerprint })).not.toContain("Kim Secret");
      for (const body of [{ errors: { message: "Kim Secret", code: "E1", status: 400 } }, { errors: { name: 5 } }, { errors: [{ path: "/api/orders/123" }] }]) {
        const g = await reject(body);
        expect(g.fingerprint).toBe(`${op}::400`);
        expect(g.diff).toEqual([]);
      }
    });

    test("a 422 works the same", async () => {
      expect((await reject({ errors: { orderId: "no" } }, 422)).fingerprint).toBe(`${op}:orderId:422`);
    });

    test("errors array with field, path (string and array) and JSON:API pointer", async () => {
      expect((await reject({ errors: [{ field: "name", message: "Kim Secret" }] })).fingerprint).toBe(`${op}:name:400`);
      expect((await reject({ errors: [{ path: "name" }] })).fingerprint).toBe(`${op}:name:400`);
      expect((await reject({ errors: [{ path: ["orderId", 0] }] })).fingerprint).toBe(`${op}:{}:400`);
      expect((await reject({ errors: [{ source: { pointer: "/data/attributes/name" } }] })).fingerprint).toBe(`${op}:name:400`);
      const mixed = await reject({ errors: [{ field: "name" }, { field: "name" }, { field: "nobody@example.test" }, { path: "name.first" }, 7, null] });
      expect(mixed.diff).toEqual([
        { path: "name", code: "rejected" },
        { path: "{}", code: "rejected" },
      ]);
    });

    test("fieldErrors object", async () => {
      const f = await reject({ fieldErrors: { name: ["too short"], other: ["x"] } });
      expect(f.fingerprint).toBe(`${op}:name:400`);
    });

    test("a nested path needs every segment declared; indices are []", async () => {
      const nested = defineOperation({ ...renameOrder, variables: z.object({ orderId: z.string(), lines: z.array(z.object({ sku: z.string() })).optional() }) });
      const { fetch } = fakeFetch(() => json({ errors: [{ path: ["lines", 3, "sku"] }, { field: "lines[2].sku" }, { field: "lines.nope" }] }, 400));
      const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps, true).call(nested, { orderId: "1" }));
      expect(f.diff).toEqual([
        { path: "lines[].sku", code: "rejected" },
        { path: "{}", code: "rejected" },
      ]);
    });

    test("at most 20 fields are reported", async () => {
      const many = defineOperation({ ...renameOrder, rest: { method: "PATCH", path: "/api/x" }, variables: z.object(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${String(i).padStart(2, "0")}`, z.string()]))) });
      const { fetch } = fakeFetch(() => json({ errors: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${String(i).padStart(2, "0")}`, "x"])) }, 400));
      const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps, true).call(many, Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${String(i).padStart(2, "0")}`, "v"]))));
      expect(f.diff).toHaveLength(20);
      expect(f.message).toContain(" and 10 more");
    });

    test("a body with no recognizable fields stays generic", async () => {
      for (const body of [{ error: "bad" }, { errors: [] }, { errors: "bad" }, { errors: {} }, "nope", null]) {
        const f = await reject(body);
        expect(f.fingerprint).toBe(`${op}::400`);
        expect(f.diff).toEqual([]);
        expect(f.message).not.toContain(" at ");
      }
    });

    test("a GraphQL 400 is unchanged, even with an errors object", async () => {
      const { fetch } = fakeFetch(() => json({ errors: { customerId: "no" } }, 400));
      const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(listProducts, { customerId: "C" }));
      expect(f.fingerprint).toBe("acme:shop:listProducts:input-rejected::400");
      expect(f.diff).toEqual([]);
    });
  });

  test("response failing Zod → drift zod, [] indices, type names only", async () => {
    const { fetch } = fakeFetch(() => json({ data: { listProducts: [{ id: "P1", status: "active" }, { id: "P2", status: { code: "SECRET-VALUE" } }] } }));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(listProducts, { customerId: "C" }));
    expect(f.kind).toBe("drift");
    expect(f.fingerprint).toBe("acme:shop:listProducts:zod:data.listProducts[].status:invalid_type");
    expect(f.diff).toEqual([{ path: "data.listProducts[].status", code: "invalid_type", expected: "string", received: "object" }]);
    expect(JSON.stringify({ m: f.message, d: f.details })).not.toContain("SECRET");
  });

  test("a non-JSON 200 fails the Contract at the root", async () => {
    const { fetch } = fakeFetch(() => new Response("<html>hello Kim</html>", { status: 200 }));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(getOrder, { orderId: "1" }));
    expect(f.fingerprint).toBe("acme:shop:GET /api/orders/{orderId}:zod::invalid_type");
    expect(f.diff![0].received).toBe("string");
  });

  test("other 4xx → drift http with the status", async () => {
    const { fetch } = fakeFetch(() => json({}, 410));
    const f = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(getOrder, { orderId: "1" }));
    expect(f.fingerprint).toBe("acme:shop:GET /api/orders/{orderId}:http::410");
  });

  test("same-origin redirects are followed; off-site ones are drift", async () => {
    const follow = fakeFetch((r) =>
      new URL(r.url).pathname === "/api/orders/1" ? new Response(null, { status: 301, headers: { location: "/api/orders/v2/1" } }) : json({ id: "1", total: 1 }),
    );
    const out: any = await client(makeSite(), makeDeps(follow.fetch, home.dir).deps).call(getOrder, { orderId: "1" });
    expect(out.total).toBe(1);
    expect(follow.calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/orders/1", "/api/orders/v2/1"]);

    const away = fakeFetch(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/x" } }));
    const f = await failure(client(makeSite(), makeDeps(away.fetch, home.dir).deps).call(getOrder, { orderId: "1" }));
    expect(f.fingerprint).toBe("acme:shop:GET /api/orders/{orderId}:http::302");
  });

  /** A fetch that redirects every request off `location`'s host there, and answers an order on it. */
  const redirectTo = (location: string) =>
    fakeFetch((r) => (new URL(r.url).hostname === new URL(location).hostname ? json({ id: "1", total: 2 }) : new Response(null, { status: 301, headers: { location } })));

  test("site.redirectHosts: a read follows a redirect to a listed https host; other hosts, http and writes stay off-site (#238)", async () => {
    const sisters = makeSite({ redirectHosts: /shop\.example\.(dk|se)/ });
    const dk = redirectTo("https://shop.example.dk/api/orders/1");
    const out: any = await client(sisters, makeDeps(dk.fetch, home.dir).deps).call(getOrder, { orderId: "1" });
    expect(out.total).toBe(2);
    expect(dk.calls.map((c) => new URL(c.url).hostname)).toEqual([new URL(ORIGIN).hostname, "shop.example.dk"]);

    // The pattern matches the whole host name, anchored or not: no prefix, suffix or label around it.
    for (const location of [
      "https://shop.example.de/api/orders/1",
      "http://shop.example.dk/api/orders/1",
      "https://shop.example.dk.elsewhere.test/api/orders/1",
      "https://evilshop.example.dk/api/orders/1",
    ]) {
      const f = await failure(client(sisters, makeDeps(redirectTo(location).fetch, home.dir).deps).call(getOrder, { orderId: "1" }));
      expect(f.fingerprint).toBe("acme:shop:GET /api/orders/{orderId}:http::301");
    }
    const write = redirectTo("https://shop.example.dk/api/orders/1");
    const w = await failure(client(sisters, makeDeps(write.fetch, home.dir).deps, true).call(renameOrder, { orderId: "1", name: "New" }));
    expect(w.fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:http::301");
    expect(write.calls).toHaveLength(1);
  });

  test("site.redirectHosts: the hop drops the session's authorization, and its cookie off the site's domain, as guardFetch's (#238)", async () => {
    saved({ authorization: "Bearer cached", cookie: "sid=1" });
    const site = loginSite({ redirectHosts: /shop\.example\.dk|api\.shop\.example\.test/ });
    const away = redirectTo("https://shop.example.dk/api/orders/1");
    await client(site, makeDeps(away.fetch, home.dir).deps).call(getOrder, { orderId: "1" });
    expect(away.calls[0].headers.authorization).toBe("Bearer cached");
    expect(away.calls[1].headers.authorization).toBeUndefined();
    expect(away.calls[1].headers.cookie).toBeUndefined();

    const sub = redirectTo("https://api.shop.example.test/api/orders/1");
    await client(site, makeDeps(sub.fetch, home.dir).deps).call(getOrder, { orderId: "1" });
    expect(sub.calls[1].headers.authorization).toBeUndefined();
    expect(sub.calls[1].headers.cookie).toBe("sid=1");
  });

  test("site.redirectHosts: site.never applies on a listed host as on the origin (#238)", async () => {
    const site = makeSite({ redirectHosts: /shop\.example\.dk/, never: [{ path: "/account/delete", why: "deletes the account" }] });
    const away = redirectTo("https://shop.example.dk/account/delete");
    const e = await client(site, makeDeps(away.fetch, home.dir).deps).call(getOrder, { orderId: "1" }).catch((x) => x);
    expect(e.name).toBe("NeverSent");
    expect(away.calls).toHaveLength(1);
  });
});

describe("writes", () => {
  test("without --confirm a write throws DryRun after validating, and sends nothing", async () => {
    const { fetch, calls } = fakeFetch(() => json({ ok: true }));
    const c = client(makeSite(), makeDeps(fetch, home.dir).deps);
    await expect(c.call(renameOrder, { orderId: "1", name: "" })).rejects.toBeInstanceOf(Failure);
    const e = await c.call(renameOrder, { orderId: "1", name: "New" }).catch((x) => x);
    expect(e).toBeInstanceOf(DryRun);
    expect(e).toEqual(new DryRun("PATCH /api/orders/:orderId", { orderId: "1", name: "New" }));
    expect(calls).toHaveLength(0);
  });

  test("with --confirm the write is sent", async () => {
    const { fetch, calls } = fakeFetch(() => json({ ok: true }));
    expect(await client(makeSite(), makeDeps(fetch, home.dir).deps, true).call(renameOrder, { orderId: "1", name: "New" })).toEqual({ ok: true });
    expect(calls[0].method).toBe("PATCH");
  });
});

test("an Operation with neither graphql nor rest is a ContractError (bug)", async () => {
  const broken = defineOperation({ name: "broken", effect: "read", variables: z.object({}), response: z.any() });
  const { fetch } = fakeFetch(() => json({}));
  const e = await client(makeSite(), makeDeps(fetch, home.dir).deps).call(broken, {}).catch((x) => x);
  expect(e.name).toBe("ContractError");
});

describe("login.refresh: renew the session with plain fetch before Chrome (#94)", () => {
  type Renew = NonNullable<NonNullable<ReturnType<typeof loginSite>["login"]>["refresh"]>["renew"];
  /** renew turns refresh token r1 into "Bearer new" and rotates it to r2. */
  const refreshSite = (renew?: Renew) =>
    loginSite({
      login: {
        ...loginSite().login!,
        refresh: {
          renew: renew ?? (async (ctx) => (ctx.refresh.token === "r1" ? { headers: { ...ctx.headers, authorization: "Bearer new" }, refresh: { token: "r2" } } : null)),
        },
      },
    });
  /** The site accepts only `accepted`. */
  const site = (accepted = "Bearer new") =>
    fakeFetch((r) => (r.headers.authorization === accepted ? json({ data: { getCustomer: { id: "C-1", name: "n" } } }) : json({}, 401)));
  const savedWithRefresh = () => saveSession(home.dir, { headers: { authorization: "Bearer old", cookie: "sid=1" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });

  test("a 401 renews with the kept refresh token: no Chrome, the new headers and the rotated token are saved, ids kept", async () => {
    savedWithRefresh();
    const { fetch, calls } = site();
    const { deps, loginCalls } = makeDeps(fetch, home.dir);
    const out: any = await client(refreshSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(out.data.getCustomer.id).toBe("C-1");
    expect(loginCalls).toEqual([]);
    expect(calls.map((c) => c.headers.authorization)).toEqual(["Bearer old", "Bearer new"]);
    const s = loadSession(home.dir)!;
    expect(s.headers).toEqual({ authorization: "Bearer new", cookie: "sid=1" });
    expect(s.refresh).toEqual({ token: "r2" });
    expect(s.ids).toEqual({ customerId: "C-1" });
  });

  test("renew answers null (the refresh token no longer works): Chrome signs in as before", async () => {
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "expired" } });
    const { fetch } = site("Bearer chrome");
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    await client(refreshSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(loginCalls).toEqual([true]);
  });

  test("renew works but the site still refuses the new token: Chrome signs in before anything counts as Drift", async () => {
    savedWithRefresh();
    const { fetch } = site("Bearer chrome");
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    const out: any = await client(refreshSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(out.data.getCustomer.id).toBe("C-1");
    expect(loginCalls).toEqual([true]);
  });

  test("renew throws: noted, and Chrome signs in", async () => {
    savedWithRefresh();
    const { fetch } = site("Bearer chrome");
    const { deps, loginCalls, notes } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    const failing = refreshSite(async () => {
      throw new Error("token endpoint answered 500");
    });
    await client(failing, deps).call(getCustomer, { customerId: "C-1" });
    expect(loginCalls).toEqual([true]);
    expect(notes.join("\n")).toContain("renewing the sign-in failed");
  });

  test("renew's own ctx.call rate limited: a rate limit when Chrome cannot sign in either, never bot protection (#294)", async () => {
    savedWithRefresh();
    const { fetch } = fakeFetch((r) => (r.url.includes("/api/") ? json({}, 429) : json({}, 401)));
    const { deps, notes } = makeDeps(fetch, home.dir);
    const limited = refreshSite(async (ctx) => {
      await ctx.call(getOrder, { orderId: "1" });
      return null;
    });
    const e = await failure(client(limited, deps).call(getCustomer, { customerId: "C-1" }));
    expect([e.kind, e.details.blocked]).toEqual(["network", RATE_LIMIT]);
    expect(e.message).toContain("is limiting requests (HTTP 429)");
    expect([e.message, ...notes].join("\n")).not.toContain("automated traffic");
  });

  test("a 429 with a Retry-After to renew's ctx.call ends at once: the wait never outlasts the renew's 30 s, so the refresh token is kept (#294)", async () => {
    savedWithRefresh();
    const { fetch, calls } = fakeFetch((r) => (r.url.includes("/api/") ? json({}, 429, { "retry-after": "45" }) : json({}, 401)));
    const { deps } = makeDeps(fetch, home.dir);
    const limited = refreshSite(async (ctx) => {
      await ctx.call(getOrder, { orderId: "1" });
      return null;
    });
    // A fake clock: the renew's time limit and the wait run on it, with no real waiting.
    jest.useFakeTimers();
    try {
      deps.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      let settled = false;
      const run = failure(client(limited, deps).call(getCustomer, { customerId: "C-1" })).finally(() => (settled = true));
      for (let i = 0; i < 200 && !settled; i++) {
        for (let tick = 0; tick < 50; tick++) await Promise.resolve();
        jest.advanceTimersByTime(1_000);
      }
      const e = await run;
      expect([e.kind, e.details.blocked]).toEqual(["network", RATE_LIMIT]);
      expect(loadSession(home.dir)!.refresh).toEqual({ token: "r1" });
      expect(calls.filter((c) => c.url.includes("/api/"))).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("an MCP tool call renews too, where it would never open Chrome", async () => {
    savedWithRefresh();
    const { fetch } = site();
    const { deps, loginCalls } = makeDeps(fetch, home.dir);
    const out: any = await new Client(refreshSite(), deps, { surface: "mcp" }).call(getCustomer, { customerId: "C-1" });
    expect(out.data.getCustomer.id).toBe("C-1");
    expect(loginCalls).toEqual([]);
  });

  test("a sessionProbe that says signed out renews first", async () => {
    savedWithRefresh();
    const { fetch, calls } = fakeFetch((r) => {
      const signedIn = r.headers.authorization === "Bearer new";
      if (r.url.endsWith("/api/me")) return signedIn ? json({ ok: true }) : json({}, 401);
      return signedIn ? json({ id: "1", total: 5 }) : json({}, 404);
    });
    const { deps, loginCalls } = makeDeps(fetch, home.dir);
    const s = refreshSite();
    const probed = { ...s, login: { ...s.login!, sessionProbe: "/api/me" } };
    expect(await client(probed, deps).call(getOrder, { orderId: "1" })).toEqual({ id: "1", total: 5 });
    expect(loginCalls).toEqual([]);
    expect(calls.at(-1)!.headers.authorization).toBe("Bearer new");
  });

  test("a sign-in as someone else (other ids) that captured no record drops the old one: never another login's refresh token (review)", async () => {
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r-of-C-1" } });
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    deps.login = async () => ({ headers: { authorization: "Bearer other" } });
    const s = refreshSite();
    const other = { ...s, login: { ...s.login!, postLogin: async () => ({ customerId: "C-2" }) } };
    await client(other, deps).signIn(true);
    expect(loadSession(home.dir)).toMatchObject({ ids: { customerId: "C-2" } });
    expect(loadSession(home.dir)!.refresh).toBeUndefined();
  });

  test("after a renew the sessionProbe is asked again; still anonymous means Chrome (review)", async () => {
    savedWithRefresh();
    const { fetch } = fakeFetch((r) => {
      const signedIn = r.headers.authorization === "Bearer chrome";
      if (r.url.endsWith("/api/me")) return signedIn ? json({ ok: true }) : json({}, 401);
      return signedIn ? json({ id: "1", total: 5 }) : json({}, 404);
    });
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    const s = refreshSite(); // renews to "Bearer new", which this site serves as anonymous
    const probed = { ...s, login: { ...s.login!, sessionProbe: "/api/me" } };
    expect(await client(probed, deps).call(getOrder, { orderId: "1" })).toEqual({ id: "1", total: 5 });
    expect(loginCalls).toEqual([true]);
  });

  test("a renew that throws is tried again (a token endpoint that blinked), before Chrome (review)", async () => {
    savedWithRefresh();
    const { fetch } = site();
    const { deps, loginCalls } = makeDeps(fetch, home.dir);
    let attempts = 0;
    const flaky = refreshSite(async (ctx) => {
      // The connection was refused: the request never left, so sending the token again is safe.
      if (++attempts === 1) throw Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED" });
      return { headers: { ...ctx.headers, authorization: "Bearer new" }, refresh: { token: "r2" } };
    });
    await client(flaky, deps).call(getCustomer, { customerId: "C-1" });
    expect(attempts).toBe(2);
    expect(loginCalls).toEqual([]);
  });

  test("a renew that failed after its request may have left (a reset connection) is not sent again in this run (review 3)", async () => {
    savedWithRefresh();
    const { fetch } = site("Bearer chrome");
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    let attempts = 0;
    const reset = refreshSite(async () => {
      attempts++;
      throw Object.assign(new TypeError("The socket connection was closed unexpectedly"), { code: "ECONNRESET" });
    });
    await client(reset, deps).call(getCustomer, { customerId: "C-1" });
    expect(attempts).toBe(1);
    expect(loginCalls).toEqual([true]);
    expect(loadSession(home.dir)!.refresh).toBeUndefined(); // may be spent: never sent again (review 5)
  });

  test("two runs at once: one renews under renew.lock, the other waits and takes its session over; the token is sent once (review 3)", async () => {
    savedWithRefresh();
    const { fetch } = site();
    let sent = 0;
    const slow = refreshSite(async (ctx) => {
      sent++;
      await Bun.sleep(80);
      return { headers: { ...ctx.headers, authorization: "Bearer new" }, refresh: { token: "r2" } };
    });
    const run = () => {
      const { deps, loginCalls } = makeDeps(fetch, home.dir);
      deps.sleep = (ms) => Bun.sleep(ms);
      return { c: client(slow, deps), loginCalls };
    };
    const a = run();
    const b = run();
    const [x, y] = await Promise.all([a.c.call(getCustomer, { customerId: "C-1" }), b.c.call(getCustomer, { customerId: "C-1" })]);
    expect([x, y].map((r: any) => r.data.getCustomer.id)).toEqual(["C-1", "C-1"]);
    expect(sent).toBe(1);
    expect([...a.loginCalls, ...b.loginCalls]).toEqual([]);
    expect(existsSync(join(home.dir, "renew.lock"))).toBe(false);
  });

  test("a silent re-sign-in reads the record after postLogin: another run's rotation during it is kept, not overwritten (review 4)", async () => {
    savedWithRefresh();
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    deps.login = async () => ({ headers: { authorization: "Bearer chrome" } });
    const s = refreshSite();
    const slow = {
      ...s,
      login: {
        ...s.login!,
        postLogin: async () => {
          // Another run renews (r1 → r2) while this sign-in's postLogin is in flight.
          saveSession(home.dir, { headers: { authorization: "Bearer new", cookie: "sid=1" }, ids: { customerId: "C-1" }, refresh: { token: "r2" } });
          return { customerId: "C-1" };
        },
      },
    };
    await client(slow, deps).signIn(true, { keepRefresh: true });
    expect(loadSession(home.dir)!.refresh).toEqual({ token: "r2" });
  });

  test("a sign-in that saw a token exchange keep could not read keeps no old record: that exchange may have rotated it (review 4)", async () => {
    savedWithRefresh();
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    deps.login = async () => ({ headers: { authorization: "Bearer chrome" }, exchanged: true });
    await client(refreshSite(), deps).signIn(true, { keepRefresh: true });
    expect(loadSession(home.dir)!.refresh).toBeUndefined();
  });

  test("a sign-in from another profile than the saved one keeps no old record, even with equal (empty) ids (review 4)", async () => {
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: {}, fromProfile: "/profiles/a", refresh: { token: "r-of-a" } });
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    deps.login = async () => ({ headers: { authorization: "Bearer b" } });
    const s = refreshSite();
    await client({ ...s, login: { ...s.login!, postLogin: async () => ({}) } }, deps).signIn(true, { keepRefresh: true });
    expect(loadSession(home.dir)!.refresh).toBeUndefined();
  });

  test("another run that dropped the record (same headers) is noticed: the dropped token is not sent (review 4)", async () => {
    savedWithRefresh();
    const { fetch, calls } = site("Bearer chrome");
    const { deps, loginCalls, notes } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    let renewed = 0;
    const c = client(refreshSite(async () => (renewed++, null)), deps);
    c.peek();
    saveSession(home.dir, { headers: { authorization: "Bearer old", cookie: "sid=1" }, ids: { customerId: "C-1" } }); // dropped by another run
    await c.call(getCustomer, { customerId: "C-1" });
    expect(renewed).toBe(0);
    expect(loginCalls).toEqual([true]);
    // Same expired headers: not sent again as if renewed (review 5).
    expect(calls.filter((r) => r.headers.authorization === "Bearer old")).toHaveLength(1);
    expect(notes.join("\n")).not.toContain("another run renewed");
  });

  test("any renew failure whose request may have reached the site drops the record: a $ZodError, a timeout, a 5xx thrown (review 5)", async () => {
    for (const thrown of [Object.assign(new Error("shape"), { name: "$ZodError" }), Object.assign(new Error("slow"), { name: "TimeoutError" }), new Error("token endpoint answered HTTP 502")]) {
      savedWithRefresh();
      const { fetch } = site("Bearer chrome");
      const { deps } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
      await client(refreshSite(async () => { throw thrown; }), deps).call(getCustomer, { customerId: "C-1" });
      expect(loadSession(home.dir)!.refresh).toBeUndefined();
    }
  });

  test("renew's fetch carries an AbortSignal, so a renew that runs out of time is cancelled, not left open (review 5)", async () => {
    savedWithRefresh();
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    const signals: unknown[] = [];
    deps.plainFetch = async (_input, init) => (signals.push(init?.signal), json({}));
    const s = refreshSite(async (ctx) => {
      await ctx.fetch("https://auth.example.test/token", { method: "POST" });
      return { headers: { ...ctx.headers, authorization: "Bearer new" } };
    });
    await client(s, deps).call(getCustomer, { customerId: "C-1" });
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  test("renew's ctx.fetch is plain fetch, also with transport browser: renewing needs no Chrome (review 4)", async () => {
    savedWithRefresh();
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    const used: string[] = [];
    deps.plainFetch = async () => (used.push("plain"), json({}));
    const s = refreshSite(async (ctx) => {
      await ctx.fetch("https://auth.example.test/token");
      return { headers: { ...ctx.headers, authorization: "Bearer new" } };
    });
    await client(s, deps).call(getCustomer, { customerId: "C-1" });
    expect(used).toEqual(["plain"]);
  });

  test("a renew.lock another run holds is waited for by attempts, not wall time, then given up on (review 4)", async () => {
    savedWithRefresh();
    writeFileSync(join(home.dir, "renew.lock"), "other-run");
    const { fetch } = site("Bearer chrome");
    const { deps, loginCalls, notes } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    // Counted in the run's own sleeps, not by a clock: a loaded machine takes longer for the same polls (#275).
    const slept: number[] = [];
    await client(refreshSite(), { ...deps, sleep: async (ms) => void slept.push(ms) }).call(getCustomer, { customerId: "C-1" });
    expect(slept.filter((ms) => ms === 100)).toHaveLength(150); // 150 polls of 100 ms, then given up on
    expect(loginCalls).toEqual([true]);
    expect(notes.join("\n")).toContain("still renewing");
    expect(readFileSync(join(home.dir, "renew.lock"), "utf8")).toBe("other-run"); // never removed another run's lock
  });

  test("a renew.lock left by a run that died is taken over (review 3)", async () => {
    savedWithRefresh();
    writeFileSync(join(home.dir, "renew.lock"), "");
    const old = new Date(Date.now() - 120_000);
    utimesSync(join(home.dir, "renew.lock"), old, old);
    const { fetch } = site();
    const { deps, loginCalls } = makeDeps(fetch, home.dir);
    await client(refreshSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(loginCalls).toEqual([]);
    expect(loadSession(home.dir)!.refresh).toEqual({ token: "r2" });
  });

  test("another run renewed first (session.json moved on): its session is used, the spent token is not sent (review)", async () => {
    savedWithRefresh();
    const { fetch } = site();
    const { deps, loginCalls } = makeDeps(fetch, home.dir);
    let renewed = 0;
    const c = client(refreshSite(async () => (renewed++, null)), deps);
    c.peek(); // this run read the old session
    saveSession(home.dir, { headers: { authorization: "Bearer new", cookie: "sid=1" }, ids: { customerId: "C-1" }, refresh: { token: "r2" } });
    await c.call(getCustomer, { customerId: "C-1" });
    expect(renewed).toBe(0);
    expect(loginCalls).toEqual([]);
    expect(loadSession(home.dir)!.refresh).toEqual({ token: "r2" });
  });

  test("with `from` set and no record kept, renew is not tried (review)", async () => {
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const { fetch } = site("Bearer chrome");
    const { deps, loginCalls, notes } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    let renewed = 0;
    const s = loginSite({ login: { ...loginSite().login!, refresh: { from: "/oauth/token", keep: () => ({}), renew: async () => (renewed++, null) } } });
    await client(s, deps).call(getCustomer, { customerId: "C-1" });
    expect(renewed).toBe(0);
    expect(loginCalls).toEqual([true]);
    expect(notes.join("\n")).not.toContain("renewing the sign-in");
  });

  test("a refused refresh token is dropped from session.json, so it is never sent again (review)", async () => {
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "dead" } });
    const { fetch } = site("Bearer chrome");
    const { deps } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    await client(refreshSite(), deps).call(getCustomer, { customerId: "C-1" });
    expect(loadSession(home.dir)!.refresh).toBeUndefined();
  });

  test("a renew closes transport browser's Chrome, so the retry carries the renewed cookies (review)", async () => {
    savedWithRefresh();
    const order: string[] = [];
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    deps.release = async () => void order.push("release");
    await client(refreshSite(async (ctx) => (order.push("renew"), { headers: { ...ctx.headers, authorization: "Bearer new" } })), deps).call(getCustomer, { customerId: "C-1" });
    expect(order).toEqual(["renew", "release"]);
  });

  test("a sign-in saves the refresh record login captured; a silent re-sign-in that captured none keeps the old one, an explicit login does not", async () => {
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    deps.login = async () => ({ headers: { authorization: "Bearer new" }, refresh: { token: "r0" } });
    await client(refreshSite(), deps).signIn(false);
    expect(loadSession(home.dir)!.refresh).toEqual({ token: "r0" });
    deps.login = async () => ({ headers: { authorization: "Bearer newer" } });
    await client(refreshSite(), deps).signIn(true, { keepRefresh: true });
    expect(loadSession(home.dir)).toMatchObject({ headers: { authorization: "Bearer newer" }, refresh: { token: "r0" } });
    // `login` (no keepRefresh): the computer must not keep a token it may share with a server (review 2).
    await client(refreshSite(), deps).signIn(false);
    expect(loadSession(home.dir)!.refresh).toBeUndefined();
  });

  test("a silent re-sign-in keeps the record also when postLogin returns no ids, as long as they match (review 2)", async () => {
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: {}, refresh: { token: "r1" } });
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    deps.login = async () => ({ headers: { authorization: "Bearer new" } });
    const s = refreshSite();
    await client({ ...s, login: { ...s.login!, postLogin: async () => ({}) } }, deps).signIn(true, { keepRefresh: true });
    expect(loadSession(home.dir)!.refresh).toEqual({ token: "r1" });
  });

  test("a refused renew rereads session.json: another run's renewal is taken over, never overwritten (review 2)", async () => {
    savedWithRefresh();
    const { fetch } = site();
    const { deps, loginCalls } = makeDeps(fetch, home.dir);
    const racing = refreshSite(async () => {
      // Another run renews while this one's request is in flight; this one's token is then spent.
      saveSession(home.dir, { headers: { authorization: "Bearer new", cookie: "sid=1" }, ids: { customerId: "C-1" }, refresh: { token: "r2" } });
      return null;
    });
    await client(racing, deps).call(getCustomer, { customerId: "C-1" });
    expect(loginCalls).toEqual([]);
    expect(loadSession(home.dir)).toMatchObject({ headers: { authorization: "Bearer new" }, refresh: { token: "r2" } });
  });

  test("a renew whose answer no longer parses (ZodError, SyntaxError) is not sent again: the token may already be rotated (review 2)", async () => {
    savedWithRefresh();
    const { fetch } = site("Bearer chrome");
    const { deps, loginCalls, notes } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    let attempts = 0;
    const changed = refreshSite(async () => {
      attempts++;
      throw Object.assign(new Error("bad shape"), { name: "ZodError" });
    });
    await client(changed, deps).call(getCustomer, { customerId: "C-1" });
    expect(attempts).toBe(1);
    expect(loginCalls).toEqual([true]);
    expect(notes.join("\n")).toContain("so it is dropped");
    expect(loadSession(home.dir)!.refresh).toBeUndefined(); // possibly spent: never sent again, not even by a later run (review 3)
  });

  test("listAccounts never writes back a session older than another run's renewal (review 3)", async () => {
    savedWithRefresh();
    const { fetch } = site("Bearer old");
    const { deps } = makeDeps(fetch, home.dir);
    const c = client(loginSite({ accounts: async () => [{ id: "A1" }] }), deps);
    c.peek();
    saveSession(home.dir, { headers: { authorization: "Bearer new", cookie: "sid=1" }, ids: { customerId: "C-1" }, refresh: { token: "r2" } });
    await c.listAccounts();
    expect(loadSession(home.dir)).toMatchObject({ headers: { authorization: "Bearer new" }, refresh: { token: "r2" }, accounts: [{ id: "A1" }] });
  });

  test("taking over another run's session does not write session.json again (review 2)", async () => {
    savedWithRefresh();
    const { fetch } = site();
    const { deps } = makeDeps(fetch, home.dir);
    const c = client(refreshSite(async () => null), deps);
    c.peek();
    const theirs = saveSession(home.dir, { headers: { authorization: "Bearer new" }, ids: { customerId: "C-1" }, refresh: { token: "r2" }, savedAt: "2026-01-02T00:00:00.000Z" });
    await c.call(getCustomer, { customerId: "C-1" });
    expect(loadSession(home.dir)!.savedAt).toBe(theirs.savedAt);
  });
});

describe("bot block: network with `blocked`, never Drift, no sign-in spent on it (#95)", () => {
  const challenge = "<!doctype html><title>Just a moment...</title><div id=cf-chl-widget>Checking your browser</div>";

  const blocked = async (answer: () => Response, site = loginSite()) => {
    saved();
    const { fetch, calls } = fakeFetch(answer);
    const { deps, loginCalls } = makeDeps(fetch, home.dir, [{ authorization: "Bearer new" }]);
    const e = await failure(client(site, deps).call(getCustomer, { customerId: "C-1" }));
    return { e, loginCalls, calls };
  };

  test("a 403 with Cloudflare's cf-mitigated header", async () => {
    const { e, loginCalls, calls } = await blocked(() => html("<html>blocked</html>", 403, { "cf-mitigated": "challenge" }));
    expect(e.kind).toBe("network");
    expect(e.details.blocked).toBe("cloudflare");
    expect(e.message).toMatch(/getCustomer: the site refused the request as automated traffic \(bot protection: cloudflare\)/);
    expect(loginCalls).toEqual([]); // a sign-in would not get past it
    expect(calls).toHaveLength(1); // nor would a retry
  });

  test("a challenge page with no header, as 403, 503 or even 200 where JSON is expected", async () => {
    for (const status of [403, 503, 200]) {
      const { e } = await blocked(() => html(challenge, status));
      expect([status, e.kind, e.details.blocked]).toEqual([status, "network", "cloudflare"]);
    }
  });

  test("other vendors' markers: DataDome, PerimeterX, Imperva, a captcha", async () => {
    const cases: [Response, string][] = [
      [html(`<script src="https://geo.captcha-delivery.com/captcha/"></script>`, 403), "datadome"],
      [html(`<div id="px-captcha"></div>`, 403), "perimeterx"],
      [html("Request unsuccessful. Incapsula incident ID: 0-0", 403), "imperva"],
      [html(`<div class="g-recaptcha"></div>`, 403), "captcha"],
      [html(`<title>One moment, please...</title><div id="text">Please wait while your request is being verified...</div>`), "imunify360"],
      [json({ message: "Access denied by Imunify360 bot-protection. IPs used for automation should be whitelisted" }, 403), "imunify360"],
    ];
    for (const [res, vendor] of cases) expect((await blocked(() => res.clone())).e.details.blocked).toBe(vendor);
  });

  test("AWS WAF's challenge (202, empty body) and captcha, told by its x-amzn-waf-action header (#287)", async () => {
    for (const [status, action] of [[202, "challenge"], [405, "captcha"]] as const) {
      const { e, loginCalls, calls } = await blocked(() => new Response(null, { status, headers: { "x-amzn-waf-action": action } }));
      expect([e.kind, e.details.blocked, e.fingerprint]).toEqual(["network", "aws-waf", undefined]);
      expect(loginCalls).toEqual([]);
      expect(calls).toHaveLength(1);
    }
    // The header with another value is no block.
    expect((await blocked(() => new Response(null, { status: 202, headers: { "x-amzn-waf-action": "allow" } }))).e.details.blocked).toBeUndefined();
  });

  test("a plain refusal is still what it was: a JSON 403 is auth Drift after a sign-in, an HTML 404 is http Drift", async () => {
    const auth = await blocked(() => json({ error: "forbidden" }, 403));
    expect([auth.e.kind, auth.e.details.blocked]).toEqual(["drift", undefined]);
    expect(auth.loginCalls).toEqual([true]);
    const gone = await blocked(() => html("<html><h1>Not found</h1></html>", 404));
    expect([gone.e.kind, gone.e.fingerprint]).toEqual(["drift", expect.stringContaining(":http::404")]);
  });

  test("blockSignal is not fooled by ordinary pages of protected sites (review)", () => {
    const h = (o: Record<string, string> = {}) => new Headers({ "content-type": "text/html", ...o });
    // DataDome tags ordinary answers with x-datadome too: a header alone is no block.
    expect(blockSignal(401, h({ "x-datadome": "protected" }), "")).toBeUndefined();
    expect(blockSignal(404, h({ "x-datadome": "protected" }), "<html>Not found</html>")).toBeUndefined();
    // Cloudflare injects its challenge-platform script into ordinary pages.
    expect(blockSignal(404, h(), `<html><h1>Not found</h1><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></html>`)).toBeUndefined();
    // A sign-in page with a captcha on it is a sign-in page.
    expect(blockSignal(401, h(), `<form action="/login"><div class="g-recaptcha"></div></form>`)).toBeUndefined();
    expect(blockSignal(200, h(), `<form action="/login"><div class="g-recaptcha"></div></form>`)).toBeUndefined();
    // Still blocks: a captcha wall, DataDome's captcha host, Cloudflare's challenge page.
    expect(blockSignal(403, h(), `<div class="g-recaptcha"></div>`)).toBe("captcha");
    expect(blockSignal(403, h({ "x-datadome": "protected" }), `<script src="https://geo.captcha-delivery.com/c.js"></script>`)).toBe("datadome");
    expect(blockSignal(200, h(), "<title>Just a moment...</title>")).toBe("cloudflare");
    // An API call is blocked with JSON by DataDome and PerimeterX (review 2).
    expect(blockSignal(403, h(), { url: "https://geo.captcha-delivery.com/captcha/?initialCid=x" })).toBe("datadome");
    expect(blockSignal(403, h(), { appId: "PXabc", blockScript: "/abc/captcha.js", jsClientSrc: "/abc/init.js" })).toBe("perimeterx");
    expect(blockSignal(403, h(), { error: "forbidden" })).toBeUndefined();
    expect(blockSignal(200, h(), { url: "https://geo.captcha-delivery.com/captcha/" })).toBeUndefined(); // data, not a refusal
    // A sign-in page with a captcha stays a sign-in page, even as a 403 (review 2).
    expect(blockSignal(403, h(), `<form action="/login"><input type="password" name="pw"><div class="g-recaptcha"></div></form>`)).toBeUndefined();
    // Akamai writes its markers as HTML entities (review 2).
    expect(blockSignal(403, h(), "<H1>Access Denied</H1> Reference&#32;&#35;18&#46;a1b2c3d4&#46;1700000000&#46;5e6f7a8b <P>https&#58;&#47;&#47;errors&#46;edgesuite&#46;net&#47;")).toBe("akamai");
  });

  test("a hook's own request that meets the wall is a block too, never a bug; renew keeps its token (review)", async () => {
    const wall = () => html(challenge, 403);
    // bootstrap's first request
    const boot = makeSite({ bootstrap: async (ctx) => {
      const res = await ctx.fetch(`${ctx.origin}/`);
      if (!res.ok) throw new Error(`front page answered HTTP ${res.status}`);
      return { headers: {} };
    } });
    const { fetch } = fakeFetch(wall);
    const e = await failure(client(boot, makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C" }));
    expect([e.kind, e.details.blocked]).toEqual(["network", "cloudflare"]);
    // renew's request: only the token endpoint is walled, so Chrome signs in instead (review 2);
    // the refresh token, which the site never took, stays.
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
    const renewing = loginSite({ login: { ...loginSite().login!, postLogin: async () => ({ customerId: "C-1" }), refresh: { renew: async (ctx) => {
      const res = await ctx.fetch("https://auth.example.test/token");
      return res.ok ? { headers: { authorization: "Bearer new" } } : null;
    } } } });
    const site401 = fakeFetch((r) =>
      r.url.includes("auth.example.test") ? wall() : r.headers.authorization === "Bearer chrome" ? json({ data: { getCustomer: { id: "C-1", name: "n" } } }) : json({}, 401),
    );
    const d = makeDeps(site401.fetch, home.dir);
    d.deps.login = async () => ({ headers: { authorization: "Bearer chrome" } });
    const out: any = await client(renewing, d.deps).call(getCustomer, { customerId: "C-1" });
    expect(out.data.getCustomer.id).toBe("C-1");
    expect(d.notes.join("\n")).toContain("automated traffic");
  });

  test("a hook reads an answer as an Operation does: a JSON refusal is a block, an HTML page labelled JSON is read too (review 2)", async () => {
    const boot = (answer: () => Response) => {
      const site = makeSite({ bootstrap: async (ctx) => {
        const res = await ctx.fetch(`${ctx.origin}/`);
        if (!res.ok) throw new Error(`front page answered HTTP ${res.status}`);
        return { headers: {} };
      } });
      return failure(client(site, makeDeps(fakeFetch(answer).fetch, home.dir).deps).call(getCustomer, { customerId: "C" }));
    };
    const dd = await boot(() => json({ url: "https://geo.captcha-delivery.com/captcha/?initialCid=x" }, 403));
    expect([dd.kind, dd.details.blocked]).toEqual(["network", "datadome"]);
    const mislabelled = await boot(() => new Response(challenge, { status: 403, headers: { "content-type": "application/json" } }));
    expect([mislabelled.kind, mislabelled.details.blocked]).toEqual(["network", "cloudflare"]);
  });

  test("an ordinary page that mentions a reference number is no Akamai block (review 3)", () => {
    const h = () => new Headers();
    expect(blockSignal(200, h(), "<p>See Reference #2.1 in the terms</p>")).toBeUndefined();
    expect(blockSignal(200, h(), "Order Reference #12345.0")).toBeUndefined();
    expect(blockSignal(403, h(), "<H1>Access Denied</H1> Reference #18.5b3c1002.1700000000.1a2b3c")).toBe("akamai");
  });

  test("a hook's manual redirect to a captcha host is a block, not the hook's bug (review 3)", async () => {
    const site = makeSite({ bootstrap: async (ctx) => {
      const res = await ctx.fetch(`${ctx.origin}/`, { redirect: "manual" });
      if (!res.ok) throw new Error(`front page answered HTTP ${res.status}`);
      return { headers: {} };
    } });
    const { fetch } = fakeFetch(() => new Response(null, { status: 302, headers: { location: "https://geo.captcha-delivery.com/captcha/?initialCid=x" } }));
    const e = await failure(client(site, makeDeps(fetch, home.dir).deps).call(getCustomer, { customerId: "C" }));
    expect([e.kind, e.details.blocked]).toEqual(["network", "datadome"]);
  });

  test("a renew refused by the wall with no Chrome sign-in after it (the Setup page's check, MCP) reports the wall, not an expired sign-in (review 3)", async () => {
    const wall = () => html(challenge, 403);
    const site = loginSite({ login: { ...loginSite().login!, refresh: { renew: async (ctx) => {
      const res = await ctx.fetch("https://auth.example.test/token");
      return res.ok ? { headers: { authorization: "Bearer new" } } : null;
    } } } });
    const answer = (r: { url: string }) => (r.url.includes("auth.example.test") ? wall() : json({}, 401));
    const session = { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" }, savedAt: new Date().toISOString() };
    // The Setup page's check: renew only.
    const setup = await failure(new Client(site, makeDeps(fakeFetch(answer).fetch, home.dir).deps, { session, reauth: "renew" }).call(getCustomer, { customerId: "C-1" }));
    expect([setup.kind, setup.details.blocked]).toEqual(["network", "cloudflare"]);
    // MCP: the headless sign-in does not complete either.
    saveSession(home.dir, session);
    const mcp = makeDeps(fakeFetch(answer).fetch, home.dir);
    mcp.deps.login = async () => null;
    const viaMcp = await failure(new Client(site, mcp.deps, { surface: "mcp" }).call(getCustomer, { customerId: "C-1" }));
    expect([viaMcp.kind, viaMcp.details.blocked]).toEqual(["network", "cloudflare"]);
  });

  test("a block that comes as a redirect to a captcha host is a block, not offsite Drift (review 2)", async () => {
    saved();
    const { fetch } = fakeFetch(() => new Response(null, { status: 302, headers: { location: "https://geo.captcha-delivery.com/captcha/?initialCid=x" } }));
    const { deps } = makeDeps(fetch, home.dir);
    const e = await failure(client(loginSite(), deps).call(getCustomer, { customerId: "C-1" }));
    expect([e.kind, e.details.blocked]).toEqual(["network", "datadome"]);
  });

  test("ctx.cookies(): the session's cookie whatever the header's case, and only cookies of the site's own hosts (review 2)", async () => {
    saveSession(home.dir, { headers: { Cookie: "sid=s1" }, ids: {} });
    const asked: (string | undefined)[] = [];
    let seen: Record<string, string> = {};
    const site = loginSite({
      accounts: async (ctx) => {
        await ctx.fetch("https://auth.example.test/x");
        await ctx.fetch(`${ctx.origin}/y`);
        seen = await ctx.cookies();
        return [];
      },
    });
    const { fetch } = fakeFetch((r) =>
      new Response("{}", { headers: [["content-type", "application/json"], ["set-cookie", r.url.includes("auth.example.test") ? "csrf=other-host" : "csrf=ours"]] }),
    );
    const { deps } = makeDeps(fetch, home.dir);
    deps.cookies = async (cookie) => (asked.push(cookie), {});
    await client(site, deps).listAccounts(true);
    expect(asked).toEqual(["sid=s1"]);
    expect(seen).toEqual({ csrf: "ours" });
  });

  test("a sessionProbe answered by a challenge is not a sign-out: no sign-in, the Operation reports the block", async () => {
    const s = loginSite({ login: { ...loginSite().login!, sessionProbe: "/api/me" } });
    const { e, loginCalls } = await blocked(() => html(challenge, 403), s);
    expect([e.kind, e.details.blocked]).toEqual(["network", "cloudflare"]);
    expect(loginCalls).toEqual([]);
  });
});

describe("rest.host (#263)", () => {
  const onApi = (extra = {}) =>
    defineOperation({ name: "GET /api/items/:id", effect: "read", rest: { method: "GET", path: "/api/items/:id", host: "api.shop.example.test", ...extra }, variables: z.object({ id: z.string() }), response: z.object({ id: z.string() }) });
  const answer = () => fakeFetch(() => json({ id: "1" }));

  test("an Operation with rest.host is sent to that host over https", async () => {
    const { fetch, calls } = answer();
    await client(makeSite(), makeDeps(fetch, home.dir).deps).call(onApi(), { id: "1" });
    expect(calls[0]!.url).toBe("https://api.shop.example.test/api/items/1");
  });

  test("rest.host gets the Session's cookie, authorization and site.headers only as rest.sends says (#263, review)", async () => {
    saved({ authorization: "Bearer cached", cookie: "sid=1" });
    const site = loginSite({ headers: { "x-requested-with": "XMLHttpRequest", accept: "never-wins", "x-client": "cli" } });
    const plain = answer();
    await client(site, makeDeps(plain.fetch, home.dir).deps).call(onApi(), { id: "1" });
    expect(plain.calls[0]!.headers.cookie).toBeUndefined();
    expect(plain.calls[0]!.headers.authorization).toBeUndefined();
    expect(plain.calls[0]!.headers["x-requested-with"]).toBeUndefined();
    expect(plain.calls[0]!.headers["x-client"]).toBeUndefined();
    expect(plain.calls[0]!.credentials).toBe("same-origin");
    const sending = answer();
    await client(site, makeDeps(sending.fetch, home.dir).deps).call(onApi({ sends: { authorization: true, cookie: true, siteHeaders: ["x-requested-with", "accept"] } }), { id: "1" });
    expect(sending.calls[0]!.headers.cookie).toBe("sid=1");
    expect(sending.calls[0]!.headers.authorization).toBe("Bearer cached");
    expect(sending.calls[0]!.headers["x-requested-with"]).toBe("XMLHttpRequest");
    expect(sending.calls[0]!.headers.accept).toBe("application/json");
    expect(sending.calls[0]!.headers["x-client"]).toBeUndefined();
    expect(sending.calls[0]!.credentials).toBeUndefined();
  });

  test("under transport browser a rest.host request without sends.cookie keeps the Session's cookie, which only seeds the origin's tab, and goes with credentials same-origin (#263, review)", async () => {
    saved({ cookie: "sid=1" });
    const { fetch, calls } = answer();
    await client(loginSite({ transport: "browser" }), makeDeps(fetch, home.dir).deps).call(onApi(), { id: "1" });
    expect(calls[0]!.headers.cookie).toBe("sid=1");
    expect(calls[0]!.credentials).toBe("same-origin");
  });

  test("under SITE_CLI_ORIGIN (tests) rest.host stays on the effective origin", async () => {
    const { fetch, calls } = answer();
    const { deps } = makeDeps(fetch, home.dir);
    deps.env = { ...deps.env, SITE_CLI_TEST: "1", SITE_CLI_ORIGIN: "http://127.0.0.1:4100" };
    await client(makeSite(), deps).call(onApi(), { id: "1" });
    expect(calls[0]!.url).toBe("http://127.0.0.1:4100/api/items/1");
  });

  test("site.never applies on rest.host as on the origin", async () => {
    const { fetch, calls } = answer();
    const site = makeSite({ never: [{ method: "GET", path: "/api/items/*", why: "w" }] });
    await expect(client(site, makeDeps(fetch, home.dir).deps).call(onApi(), { id: "1" })).rejects.toBeInstanceOf(NeverSent);
    expect(calls).toEqual([]);
  });

  test("the CLI refuses at startup an Operation whose rest.host is off the site's domain", async () => {
    const { fetch, calls } = answer();
    const r = await run(["help"], makeApp(makeSite(), makeDeps(fetch, home.dir).deps, { operations: [onApi({ host: "api.other.test" })] }));
    expect(r.code).toBe(1);
    expect(errorOf(r.output).message).toContain("rest.host api.other.test is not on the site's domain shop.example.test");
    expect(calls).toEqual([]);
  });
});

describe("notFound (#273)", () => {
  const getListing = defineOperation({
    name: "GET /api/listings/:id",
    effect: "read",
    rest: { method: "GET", path: "/api/listings/:id" },
    notFound: { status: [404, 410] },
    variables: z.object({ id: z.string() }),
    response: z.object({ id: z.string() }),
  });
  const getLot = defineOperation({
    name: "GET /lot/:id",
    effect: "read",
    rest: { method: "GET", path: "/lot/:id" },
    html: { fields: { title: "h1" } },
    notFound: { redirectTo: "/lots" },
    variables: z.object({ id: z.string() }),
    response: z.object({ title: z.string().min(1) }),
  });
  const run1 = (answer: () => Response) => {
    const { fetch, calls } = fakeFetch(answer);
    return { c: client(makeSite(), makeDeps(fetch, home.dir).deps), calls };
  };
  const to = (location: string) => new Response(null, { status: 302, headers: { location } });

  test("a status the Contract declares notFound returns null instead of Drift; another status is still Drift", async () => {
    for (const status of [404, 410]) {
      const { c, calls } = run1(() => json({}, status));
      expect(await c.call(getListing, { id: "X-1" })).toBeNull();
      expect(calls).toHaveLength(1);
    }
    const e = await failure(run1(() => json({}, 405)).c.call(getListing, { id: "X-1" }));
    expect([e.kind, e.fingerprint]).toEqual(["drift", "acme:shop:GET /api/listings/{id}:http::405"]);
    const other = await failure(run1(() => json({}, 404)).c.call(getOrder, { orderId: "1" }));
    expect([other.kind, other.fingerprint?.endsWith(":http::404")]).toEqual(["drift", true]);
  });

  test("a same-origin redirect to notFound.redirectTo returns null without loading that page", async () => {
    for (const location of ["/lots?q=1", `${ORIGIN}/lots`]) {
      const { c, calls } = run1(() => to(location));
      expect(await c.call(getLot, { id: "X-1" })).toBeNull();
      expect(calls).toHaveLength(1);
    }
    const { fetch, calls } = fakeFetch((r) => (r.url.endsWith("/lots/other") ? html("<p>other</p>") : to("/lots/other")));
    const followed = await failure(client(makeSite(), makeDeps(fetch, home.dir).deps).call(getLot, { id: "X-1" }));
    expect(followed.kind).toBe("drift");
    expect(followed.fingerprint).toMatch(/:(html|zod):/);
    expect(calls).toHaveLength(2);
    const offsite = await failure(run1(() => to("https://other.test/lots")).c.call(getLot, { id: "X-1" }));
    expect(offsite.fingerprint).toBe("acme:shop:GET /lot/{id}:http::302");
  });

  test("an Operation with rest.host redirected to notFound.redirectTo on its own host returns null without loading that page (#263, review)", async () => {
    const onApi = defineOperation({ ...getLot, rest: { ...getLot.rest!, host: "api.shop.example.test" } });
    for (const location of ["/lots", "https://api.shop.example.test/lots?q=1"]) {
      const { c, calls } = run1(() => to(location));
      expect(await c.call(onApi, { id: "X-1" })).toBeNull();
      expect(calls).toHaveLength(1);
    }
  });

  test("a notFound on a write, a GraphQL or WebMCP Operation, naming nothing, with a 401/403/407/429 or non-4xx status, or a redirectTo that is no path, is a ContractError before anything is sent", async () => {
    const webmcp = { page: "/", tool: "t", inputSchema: {} };
    const bad = [
      defineOperation({ ...renameOrder, notFound: { status: [404] } }),
      defineOperation({ ...getCustomer, notFound: { status: [404] } }),
      defineOperation({ ...getListing, webmcp }),
      defineOperation({ ...getListing, notFound: {} }),
      defineOperation({ ...getListing, notFound: { status: [] } }),
      ...[401, 403, 407, 429, 302, 500].map((status) => defineOperation({ ...getListing, notFound: { status: [status] } })),
      ...["lots", "//x", "/lots?x=1", "https://x.test/lots"].map((redirectTo) => defineOperation({ ...getListing, notFound: { redirectTo } })),
    ];
    for (const op of bad) {
      const { c, calls } = run1(() => json({}));
      await expect(c.call(op, { id: "X-1", orderId: "1", name: "n", customerId: "C-1" } as never)).rejects.toThrow(ContractError);
      expect(calls).toHaveLength(0);
    }
  });

  test("the type of call says null only for a notFound Operation", () => {
    const _types = async (c: Client) => {
      const r = await c.call(getListing, { id: "x" });
      // @ts-expect-error a notFound Operation may answer null
      r.id;
      const o = await c.call(getOrder, { orderId: "1" });
      o.id;
    };
    expect(typeof _types).toBe("function");
  });

  test("a notFound.redirectTo that is /, a login.paths page or a signInWall page is a ContractError before anything is sent (review)", async () => {
    const withLogin = loginSite({ login: { ...loginSite().login!, paths: ["/login"] } });
    const walled = makeSite({ signInWall: { paths: ["/signin"] } });
    for (const [site, redirectTo, words] of [
      [makeSite(), "/", "front page"],
      [withLogin, "/login", "login.paths"],
      [withLogin, "/login/", "login.paths"],
      [walled, "/signin", "signInWall.paths"],
    ] as const) {
      const { fetch, calls } = fakeFetch(() => json({}));
      const { deps, loginCalls } = makeDeps(fetch, home.dir);
      await expect(client(site, deps).call(defineOperation({ ...getListing, notFound: { redirectTo } }), { id: "X-1" })).rejects.toThrow(words);
      expect(calls).toHaveLength(0);
      expect(loginCalls).toEqual([]);
    }
  });

  test("on a login skill, a redirect to notFound.redirectTo before the run has shown the sign-in current renews it and sends the request once more (review)", async () => {
    let renews = 0;
    const site = (sessionProbe?: string) =>
      loginSite({ login: { ...loginSite().login!, ...(sessionProbe && { sessionProbe }), refresh: { renew: async (ctx) => (renews++, { headers: { ...ctx.headers, authorization: "Bearer new" } }) } } });
    const go = async (answer: (r: Recorded) => Response, sessionProbe?: string) => {
      renews = 0;
      saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
      const { fetch, calls } = fakeFetch(answer);
      const { deps, loginCalls } = makeDeps(fetch, home.dir);
      const out = await client(site(sessionProbe), deps).call(getLot, { id: "X-1" });
      return { out, lots: calls.filter((c) => new URL(c.url).pathname.startsWith("/lot/")).length, loginCalls };
    };
    // An expired session the site sends to the list: renewed, then the lot.
    const expired = await go((r) => (r.headers.authorization === "Bearer new" ? html("<h1>A lot</h1>") : to("/lots")));
    expect([expired.out, renews, expired.lots]).toEqual([{ title: "A lot" }, 1, 2]);
    // The same redirect after the renewal: notFound.
    const gone = await go(() => to("/lots"));
    expect([gone.out, renews, gone.lots]).toEqual([null, 1, 2]);
    // A session login.sessionProbe showed current: notFound at once, no renewal.
    const proven = await go((r) => (new URL(r.url).pathname === "/api/me" ? json({}) : to("/lots")), "/api/me");
    expect([proven.out, renews, proven.lots]).toEqual([null, 0, 1]);
    expect([...expired.loginCalls, ...gone.loginCalls, ...proven.loginCalls]).toEqual([]);
  });

  test("on a login skill, a redirect to notFound.redirectTo after an Operation the site answered with 2xx returns null without renewing (review)", async () => {
    let renews = 0;
    const site = loginSite({ login: { ...loginSite().login!, refresh: { renew: async (ctx) => (renews++, { headers: ctx.headers }) } } });
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
    const { fetch, calls } = fakeFetch((r) => (new URL(r.url).pathname.startsWith("/lot/") ? to("/lots") : json({ id: "X-1" })));
    const { deps, loginCalls } = makeDeps(fetch, home.dir);
    const c = client(site, deps);
    expect(await c.call(getListing, { id: "X-1" })).toEqual({ id: "X-1" });
    expect(await c.call(getLot, { id: "X-2" })).toBeNull();
    expect([renews, calls.length]).toEqual([0, 2]);
    expect(loginCalls).toEqual([]);
  });

  test("on a login skill, a rest.host Operation the site answered without the Session (no rest.sends.cookie or authorization) does not show it current: a redirect to notFound.redirectTo still renews first (#263, review)", async () => {
    let renews = 0;
    const site = loginSite({ login: { ...loginSite().login!, refresh: { renew: async (ctx) => (renews++, { headers: ctx.headers }) } } });
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
    const onApi = (sends?: { authorization?: true; cookie?: true }) =>
      defineOperation({ ...getListing, notFound: undefined, rest: { method: "GET", path: "/api/listings/:id", host: "api.shop.example.test", ...(sends && { sends }) } });
    const go = async (op: ReturnType<typeof onApi>) => {
      renews = 0;
      const { fetch } = fakeFetch((r) => (new URL(r.url).pathname.startsWith("/lot/") ? to("/lots") : json({ id: "X-1" })));
      const { deps, loginCalls } = makeDeps(fetch, home.dir);
      const c = client(site, deps);
      expect(await c.call(op, { id: "X-1" })).toEqual({ id: "X-1" });
      const answered = c.answered;
      expect(await c.call(getLot, { id: "X-2" })).toBeNull();
      expect(loginCalls).toEqual([]);
      return [answered, renews];
    };
    expect(await go(onApi())).toEqual([false, 1]);
    // With the Session's authorization or cookie the site did take it: no renewal.
    expect(await go(onApi({ authorization: true }))).toEqual([true, 0]);
    expect(await go(onApi({ cookie: true }))).toEqual([true, 0]);
  });
});

describe("a hook's request answered 429 (#314)", () => {
  type Renew = NonNullable<NonNullable<ReturnType<typeof loginSite>["login"]>["refresh"]>["renew"];
  const refreshSite = (renew: Renew) => loginSite({ login: { ...loginSite().login!, refresh: { renew } } });
  const savedWithRefresh = () => saveSession(home.dir, { headers: { authorization: "Bearer old", cookie: "sid=1" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
  /** The token endpoint and /api/ answer 429; otherwise only "Bearer chrome" is signed in. */
  const limitedSite = () =>
    fakeFetch((r) =>
      r.url.includes("/oauth/token") || r.url.includes("/api/")
        ? json({}, 429, { "retry-after": "30" })
        : r.headers.authorization === "Bearer chrome"
          ? json({ data: { getCustomer: { id: "C-1", name: "n" } } })
          : json({}, 401),
    );
  const renewKeeps = async (renew: Renew) => {
    savedWithRefresh();
    const { fetch } = limitedSite();
    const { deps, loginCalls, notes } = makeDeps(fetch, home.dir, [{ authorization: "Bearer chrome" }]);
    const out: any = await client(refreshSite(renew), deps).call(getCustomer, { customerId: "C-1" });
    expect(out.data.getCustomer.id).toBe("C-1");
    expect(loadSession(home.dir)!.refresh).toEqual({ token: "r1" });
    expect(notes.join("\n")).toContain("rate limited");
    expect(loginCalls).toEqual([true]);
  };

  test("renew's ctx.fetch answered 429 keeps the refresh token and says rate limited", async () => {
    await renewKeeps(async (ctx) => {
      const res = await ctx.fetch(`${ctx.origin}/oauth/token`, { method: "POST" });
      if (!res.ok) throw new Error(`token endpoint answered ${res.status}`);
      return { headers: { ...ctx.headers, authorization: "Bearer new" } };
    });
  });

  test("a renew that catches the 429 from ctx.fetch and returns null keeps the token too", async () => {
    await renewKeeps(async (ctx) => {
      try {
        const res = await ctx.fetch(`${ctx.origin}/oauth/token`, { method: "POST" });
        return res.ok ? { headers: ctx.headers } : null;
      } catch {
        return null;
      }
    });
  });

  test("a renew that catches the 429 from ctx.call and returns null keeps the token too", async () => {
    await renewKeeps(async (ctx) => {
      try {
        await ctx.call(getOrder, { orderId: "1" });
      } catch {
        return null;
      }
      return null;
    });
  });

  test("a renew that catches the 429 from ctx.fetch and throws an error of its own keeps the token too (review)", async () => {
    await renewKeeps(async (ctx) => {
      try {
        await ctx.fetch(`${ctx.origin}/oauth/token`, { method: "POST" });
      } catch {
        throw new Error("the token endpoint failed");
      }
      return { headers: { ...ctx.headers, authorization: "Bearer new" } };
    });
  });

  test("bootstrap's ctx.fetch answered 429 is network with blocked rate-limit, never a bug in the hook", async () => {
    const site = makeSite({
      bootstrap: async (ctx) => {
        const r = await ctx.fetch(`${ctx.origin}/`);
        if (!r.ok) throw new Error(`front page answered ${r.status}`);
        return { headers: {} };
      },
    });
    const { fetch } = fakeFetch(() => json({}, 429));
    const e = await failure(client(site, makeDeps(fetch, home.dir).deps).call(getOrder, { orderId: "1" }));
    expect([e.kind, e.details.blocked]).toEqual(["network", RATE_LIMIT]);
    expect(e.message).toContain("is limiting requests (HTTP 429)");
  });
});
