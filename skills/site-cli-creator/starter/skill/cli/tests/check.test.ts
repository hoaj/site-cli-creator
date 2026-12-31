// check: chain order, --op, drift aggregation, write checks (with a fake checker; the Chrome
// path is covered in browser.test.ts).
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { run } from "../src/main";
import { chainOrder, capturedVariables, check, chromeWriteChecker, compareWrite, isDeclaredRead, isReadOnlyRequest, matchesOperation, parseCaptured, triggerStep, triggerVerdict, withChain, type WriteChecker } from "../src/runtime/check";
import { ContractError, Failure } from "../src/runtime/envelope";
import { defineOperation, pickFrom } from "../src/runtime/operation";
import { saveSession } from "../src/runtime/session";
import { client, failure, fakeFetch, getCustomer, getOrder, happySite, json, listProducts, loginSite, makeApp, makeDeps, makeSite, renameOrder, tempHome } from "./helpers";

let home: ReturnType<typeof tempHome>;
beforeEach(() => {
  home = tempHome();
  saveSession(home.dir, { headers: {}, ids: { customerId: "C-1" } });
});
afterEach(() => home.cleanup());

const getInvoice = defineOperation({
  name: "getInvoice",
  effect: "read",
  graphql: "query getInvoice($productId: ID!) { getInvoice(productId: $productId) { total } }",
  variables: z.object({ productId: z.string() }),
  response: z.object({ data: z.object({ getInvoice: z.object({ total: z.number() }) }) }),
  needs: { productId: { from: "listProducts", pick: (r) => r.data.listProducts[0]?.id } },
});

describe("chain order", () => {
  test("every Operation comes after what it needs; ties keep registry order", () => {
    expect(chainOrder([getInvoice, listProducts, getOrder, getCustomer]).map((o) => o.name)).toEqual([
      "getCustomer",
      "listProducts",
      "getInvoice",
      "GET /api/orders/:orderId",
    ]);
  });

  test("an unknown `from` or a cycle is a ContractError", () => {
    const a = defineOperation({ ...getInvoice, name: "a", needs: { productId: { from: "b", pick: () => "x" } } });
    const b = defineOperation({ ...getInvoice, name: "b", needs: { productId: { from: "a", pick: () => "x" } } });
    expect(() => chainOrder([a])).toThrow("not in the registry");
    expect(() => chainOrder([a, b])).toThrow("cycle");
  });

  test("--op keeps the Operation and its chain; unknown names are input", () => {
    expect(withChain([getOrder, getInvoice, listProducts, getCustomer], "getInvoice").map((o) => o.name)).toEqual(["getInvoice", "listProducts", "getCustomer"]);
    expect(() => withChain([getOrder], "nope")).toThrow(Failure);
  });
});

describe("pickFrom (#274)", () => {
  test("a pick typed by the Operation it reads: a callback inside it typechecks, a field the response lacks does not", () => {
    const need = pickFrom(listProducts, (r) => r.data.listProducts.filter((p) => p.status === "active").map((p) => p.id)[0]);
    // @ts-expect-error -- listProducts' response has no data.products
    pickFrom(listProducts, (r) => r.data.products);
    expect(need.from).toBe("listProducts");
    const op = defineOperation({ ...getInvoice, name: "picked", needs: { productId: need } });
    expect(chainOrder([op, listProducts, getCustomer]).map((o) => o.name)).toEqual(["getCustomer", "listProducts", "picked"]);
    expect(need.pick({ data: { listProducts: [{ id: "P-1", status: "closed" }, { id: "P-2", status: "active" }] } })).toBe("P-2");
  });
});

describe("check over reads", () => {
  test("a bot wall stops check: no further request is sent into it (#95, review 3)", async () => {
    const read = (path: string) => defineOperation({ name: `GET ${path}`, effect: "read", rest: { method: "GET", path }, variables: z.object({}), response: z.object({}) });
    const { fetch, calls } = fakeFetch(() => new Response("<html>blocked</html>", { status: 403, headers: { "content-type": "text/html", "cf-mitigated": "challenge" } }));
    const e = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [read("/a"), read("/b"), read("/c")], {}).catch((x) => x);
    expect(e).toBeInstanceOf(Failure);
    expect([e.kind, e.details.blocked]).toEqual(["network", "cloudflare"]);
    expect(calls.length).toBe(1);
  });

  test("calls reads in chain order, passing picked values and session ids", async () => {
    const { fetch, calls } = fakeFetch((r) =>
      r.body?.operationName === "getInvoice" ? json({ data: { getInvoice: { total: 1 } } }) : happySite(r),
    );
    const result = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [getInvoice, renameOrder, listProducts, getOrder, getCustomer], {});
    expect(calls.map((c) => [c.body?.operationName, c.body?.variables])).toEqual([
      ["getCustomer", { customerId: "C-1" }],
      ["listProducts", { customerId: "C-1" }],
      ["getInvoice", { productId: "P1" }],
    ]);
    // A warning means check did not cover everything: ok is false, but the exit stays 0 (no Drift, SPEC §10).
    expect(result).toEqual({
      ok: false,
      operations: [
        { operation: "getCustomer", effect: "read", status: "ok" },
        { operation: "listProducts", effect: "read", status: "ok" },
        { operation: "getInvoice", effect: "read", status: "ok" },
        { operation: "PATCH /api/orders/:orderId", effect: "write", status: "skipped", reason: "run check --writes" },
        { operation: "GET /api/orders/:orderId", effect: "read", status: "skipped", reason: "never checkable: no needs entry for orderId" },
      ],
      warnings: [
        'GET /api/orders/:orderId is never checked: no needs entry for orderId. Give each a `needs` entry: { from: "session", key }, { from: "<operation>", pick }, or a constant { value: <json> } that fits the variable\'s schema.',
      ],
    });
  });

  test("constant needs ({ value }) feed fixed variables, so an Operation without a chain is checked (#35)", async () => {
    const search = defineOperation({
      name: "GET /api/search/suppliers",
      effect: "read",
      rest: { method: "GET", path: "/api/search/suppliers", query: (v) => ({ limit: String(v.limit), sortBy: v.sortBy }) },
      variables: z.object({ limit: z.number(), sortBy: z.string() }),
      response: z.object({ items: z.array(z.object({ name: z.string() })) }),
      needs: { limit: { value: 1 }, sortBy: { value: "BestMatch" } },
    });
    const { fetch, calls } = fakeFetch((r) => (r.url.includes("/api/search/suppliers") ? json({ items: [{ name: "x" }] }) : happySite(r)));
    const result = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [search], {});
    expect(result).toEqual({ ok: true, operations: [{ operation: "GET /api/search/suppliers", effect: "read", status: "ok" }] });
    expect(calls.map((c) => c.url)).toEqual(["https://shop.example.test/api/search/suppliers?limit=1&sortBy=BestMatch"]);
    // A constant that does not fit the variables schema can never be checked either: skipped, with a warning.
    const wrong = defineOperation({ ...search, needs: { limit: { value: "one" }, sortBy: { value: "BestMatch" } } });
    const skipped = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [wrong], {});
    expect(skipped.ok).toBe(false);
    expect(skipped.operations).toEqual([{ operation: "GET /api/search/suppliers", effect: "read", status: "skipped", reason: "never checkable: the needs entry for limit does not fit variables (expected number)" }]);
    expect(skipped.warnings).toEqual([
      'GET /api/search/suppliers is never checked: the needs entry for limit does not fit variables (expected number). Change each constant to fit the variable\'s schema (a REST query variable drafted as z.string() takes { value: "1" }, not { value: 1 }).',
    ]);
  });

  test("a pick with no value skips the Operation instead of failing", async () => {
    const { fetch } = fakeFetch((r) => (r.body?.operationName === "listProducts" ? json({ data: { listProducts: [] } }) : happySite(r)));
    const result = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [getCustomer, listProducts, getInvoice], {});
    expect(result.operations.at(-1)).toEqual({ operation: "getInvoice", effect: "read", status: "skipped", reason: "no value for productId" });
  });

  test("drifts are aggregated into drifts[]; dependents are skipped; others still run", async () => {
    const other = defineOperation({
      name: "getStatus",
      effect: "read",
      graphql: "query getStatus { getStatus { up } }",
      variables: z.object({}),
      response: z.object({ data: z.object({ getStatus: z.object({ up: z.boolean() }) }) }),
    });
    const { fetch, calls } = fakeFetch((r) => {
      if (r.body.operationName === "getCustomer") return json({ data: { getCustomer: { id: 5, name: "n" } } });
      if (r.body.operationName === "getStatus") return json({ errors: [{ message: 'Cannot query field "up" on type "Status".' }] });
      return happySite(r);
    });
    const e = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [getCustomer, listProducts, other], {}).catch((x) => x);
    expect(e).toBeInstanceOf(Failure);
    expect(e.kind).toBe("drift");
    expect(e.drifts).toEqual([
      { operation: "getCustomer", fingerprint: "acme:shop:getCustomer:zod:data.getCustomer.id:invalid_type", diff: [{ path: "data.getCustomer.id", code: "invalid_type", expected: "string", received: "number" }] },
      { operation: "getStatus", fingerprint: "acme:shop:getStatus:graphql:Status.up:", diff: [{ path: "Status.up", code: "validation" }] },
    ]);
    expect(calls.map((c) => c.body.operationName)).toEqual(["getCustomer", "getStatus"]);
  });

  test("a Drift found before a network failure is still reported, exit 3, with the other Operation marked", async () => {
    const getStatus = defineOperation({ ...getOrder, name: "GET /api/status", rest: { method: "GET", path: "/api/status" }, variables: z.object({}), needs: {} });
    const { fetch, calls } = fakeFetch((r) => (r.body?.operationName === "getCustomer" ? json({ data: { getCustomer: { id: 1, name: "x" } } }) : json({}, 503)));
    const e = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [getCustomer, getStatus], {}).catch((x) => x);
    expect(e.kind).toBe("drift");
    expect(e.drifts.map((d: { operation: string }) => d.operation)).toEqual(["getCustomer"]);
    expect(e.message).toContain("1 other Operation(s) could not be checked (network)");
    expect(calls.filter((c) => c.url.endsWith("/api/status")).length).toBe(3); // retried, then marked
  });

  test("a session failure stops reaching the site, but an earlier Drift still wins", async () => {
    saveSession(home.dir, { headers: { authorization: "Bearer t" }, ids: { customerId: "C-1" } });
    const getStatus = defineOperation({ ...getOrder, name: "GET /api/status", rest: { method: "GET", path: "/api/status" }, variables: z.object({}), needs: {} });
    const { fetch, calls } = fakeFetch((r) => (r.body?.operationName === "getCustomer" ? json({ data: { getCustomer: { id: 1, name: "x" } } }) : json({}, 401)));
    const e = await check(client(loginSite(), makeDeps(fetch, home.dir).deps), [getCustomer, getStatus, getOrder], {}).catch((x) => x);
    expect(e.kind).toBe("drift");
    expect(e.drifts.map((d: { operation: string }) => d.operation)).toEqual(["getCustomer"]);
    expect(calls.filter((c) => c.url.includes("/api/orders")).length).toBe(0);
  });

  test("a site that never answers: after a network failure check reads on only for its first 60 s, so many reads end as network inside the drift check's limit (#242)", async () => {
    const reads = ["a", "b", "c", "d"].map((n) => defineOperation({ ...getOrder, name: `GET /api/${n}`, rest: { method: "GET", path: `/api/${n}` }, variables: z.object({}), needs: {} }));
    let now = Date.now();
    const { fetch, calls } = fakeFetch(() => {
      setSystemTime(new Date((now += 30_000))); // each attempt waits out task.ts's 30 s request timeout
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    setSystemTime(new Date(now));
    try {
      const e = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), reads, {}).catch((x) => x);
      expect(e.kind).toBe("network");
      expect(calls).toHaveLength(3); // the first read's three tries; the other three reads are skipped
    } finally {
      setSystemTime();
    }
  });

  test("a site that answers again after a network failure: reads begun after 60 s still run, so a later Drift is reported (#242)", async () => {
    const read = (n: string) => defineOperation({ name: `GET /api/${n}`, effect: "read", rest: { method: "GET", path: `/api/${n}` }, variables: z.object({}), response: z.object({ up: z.boolean() }) });
    let now = Date.now();
    const { fetch, calls } = fakeFetch((r) => {
      setSystemTime(new Date((now += 15_000))); // every request takes 15 s: /api/a fails by 45 s, /api/b answers by 60 s, /api/c begins at 60 s
      if (r.url.endsWith("/api/a")) return json({}, 503);
      return json({ up: r.url.endsWith("/api/b") ? true : "yes" });
    });
    setSystemTime(new Date(now));
    try {
      const e = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [read("a"), read("b"), read("c")], {}).catch((x) => x);
      expect(e.kind).toBe("drift");
      expect(e.drifts.map((d: { operation: string }) => d.operation)).toEqual(["GET /api/c"]);
      expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/a", "/api/a", "/api/a", "/api/b", "/api/c"]);
    } finally {
      setSystemTime();
    }
  });

  test("a non-drift failure stops check with that kind", async () => {
    const { fetch } = fakeFetch(() => json({}, 503));
    const e = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [getCustomer, listProducts], {}).catch((x) => x);
    expect(e.kind).toBe("network");
  });

  test("a session need with key account takes --account, or the only account", async () => {
    const byAccount = defineOperation({ ...getCustomer, needs: { customerId: { from: "session", key: "account" } } });
    const twoAccounts = makeSite({ accounts: async () => [{ id: "A1" }, { id: "A2", label: "Second" }] });
    const { fetch, calls } = fakeFetch(happySite);
    await check(client(twoAccounts, makeDeps(fetch, home.dir).deps), [byAccount], { account: "A2" });
    expect(calls[0].body.variables).toEqual({ customerId: "A2" });

    const e = await check(client(twoAccounts, makeDeps(fetch, home.dir).deps), [byAccount], {}).catch((x) => x);
    expect(e).toBeInstanceOf(Failure);
    expect(e.kind).toBe("input");
    expect(e.details.accounts.map((a: any) => a.id)).toEqual(["A1", "A2"]);

    home.cleanup();
    home = tempHome();
    const one = fakeFetch(happySite);
    await check(client(makeSite({ accounts: async () => ["ONLY"] }), makeDeps(one.fetch, home.dir).deps), [byAccount], {});
    expect(one.calls[0].body.variables).toEqual({ customerId: "ONLY" });
  });

  test("check never sends a write, even with --confirm", async () => {
    const { fetch, calls } = fakeFetch(happySite);
    await check(client(makeSite(), makeDeps(fetch, home.dir).deps, true), [renameOrder], { writes: true }, async () => new Map([[renameOrder.name, null]]));
    expect(calls).toHaveLength(0);
  });
});

describe("check over writes", () => {
  const triggered = defineOperation({ ...renameOrder, trigger: async () => {} });

  test("--writes hands writes with a trigger to the checker and reports its drifts", async () => {
    const seen: string[] = [];
    const passing: string[] = [];
    const checker: WriteChecker = async (ops, reads) => {
      seen.push(...ops.map((o) => o.name));
      passing.push(...reads.map((o) => o.name));
      return new Map([[triggered.name, { operation: triggered.name, fingerprint: "acme:shop:x:request:name:invalid_type", diff: [] }]]);
    };
    const { fetch } = fakeFetch(happySite);
    const e = await check(client(makeSite(), makeDeps(fetch, home.dir).deps), [triggered, getCustomer, getOrder], { writes: true, op: triggered.name }, checker).catch((x) => x);
    expect(seen).toEqual([triggered.name]);
    // Every registry read may pass while the trigger runs, not only the --op chain.
    expect(passing).toEqual([getCustomer.name, getOrder.name]);
    expect(e.drifts.map((d: any) => d.operation)).toEqual([triggered.name]);
  });

  test("--op <write> checks it without --writes; a write without trigger is skipped", async () => {
    const checker: WriteChecker = async (ops) => new Map(ops.map((o) => [o.name, null]));
    const { fetch } = fakeFetch(happySite);
    const c = client(makeSite(), makeDeps(fetch, home.dir).deps);
    expect((await check(c, [triggered], { op: triggered.name }, checker)).operations).toEqual([{ operation: triggered.name, effect: "write", status: "ok" }]);
    // The Fingerprint's {param} form names the same Operation.
    expect((await check(c, [triggered], { op: "PATCH /api/orders/{orderId}" }, checker)).operations).toEqual([{ operation: triggered.name, effect: "write", status: "ok" }]);
    expect((await check(c, [renameOrder], { writes: true }, checker)).operations).toEqual([{ operation: renameOrder.name, effect: "write", status: "skipped", reason: "no trigger" }]);
  });

  const site = makeSite();
  const origin = "https://shop.example.test";
  const req = (method: string, url: string, body?: unknown) => ({ method, url: new URL(url), body });

  test("matchesOperation: a rest.host Operation's request is matched on that host, not on the origin (#263)", () => {
    const onApi = defineOperation({ ...renameOrder, rest: { ...renameOrder.rest!, host: "api.shop.example.test" } });
    const api = "https://api.shop.example.test";
    expect(matchesOperation(site, onApi, origin, req("PATCH", `${api}/api/orders/77`))).toBe(true);
    expect(matchesOperation(site, onApi, origin, req("PATCH", `${origin}/api/orders/77`))).toBe(false);
    const local = "http://127.0.0.1:4100";
    expect(matchesOperation(site, onApi, local, req("PATCH", `${local}/api/orders/77`))).toBe(true);
    const readOnApi = defineOperation({ ...getOrder, rest: { ...getOrder.rest!, host: "api.shop.example.test" } });
    expect(isDeclaredRead(site, [readOnApi], origin, req("GET", `${api}/api/orders/77`))).toBe(true);
  });

  test("matchesOperation: REST by method + path pattern, GraphQL by operationName", () => {
    expect(matchesOperation(site, renameOrder, origin, req("PATCH", `${origin}/api/orders/77`))).toBe(true);
    expect(matchesOperation(site, renameOrder, origin, req("PATCH", `${origin}/api/orders/77/lines`))).toBe(false);
    expect(matchesOperation(site, renameOrder, origin, req("POST", `${origin}/api/orders/77`))).toBe(false);
    expect(matchesOperation(site, renameOrder, origin, req("PATCH", `https://other.test/api/orders/77`))).toBe(false);
    const gql = defineOperation({ ...listProducts, name: "createQuote", effect: "write" });
    expect(matchesOperation(site, gql, origin, req("POST", `${origin}/graphql`, { operationName: "createQuote", query: "mutation createQuote { x }" }))).toBe(true);
    expect(matchesOperation(site, gql, origin, req("POST", `${origin}/graphql`, { query: "mutation createQuote($a: ID) { x }" }))).toBe(true);
    expect(matchesOperation(site, gql, origin, req("POST", `${origin}/graphql`, { operationName: "other" }))).toBe(false);
  });

  test("a :name+ variable matches one or more segments, and check --writes reads it back whole (#265)", () => {
    const byCategory = defineOperation({ name: "GET /:category+/items", effect: "read", rest: { method: "GET", path: "/:category+/items" }, variables: z.object({ category: z.string() }), response: z.unknown() });
    expect(matchesOperation(site, byCategory, origin, req("GET", `${origin}/a/items`))).toBe(true);
    expect(matchesOperation(site, byCategory, origin, req("GET", `${origin}/a/b/c/items`))).toBe(true);
    expect(matchesOperation(site, byCategory, origin, req("GET", `${origin}/items`))).toBe(false);
    expect(capturedVariables(byCategory, req("GET", `${origin}/a/b%20c/items`))).toEqual({ category: "a/b c" });
  });

  test("declared reads pass: a REST read, a GraphQL batch only if every document is a read", () => {
    const createQuote = { operationName: "createQuote", query: "mutation createQuote { x }" };
    const persisted = { operationName: "listProducts", extensions: { persistedQuery: { sha256Hash: "h" } } };
    const searchOrders = defineOperation({ ...getOrder, name: "POST /api/orders/search", rest: { method: "POST", path: "/api/orders/search" } });
    const reads = [getCustomer, listProducts, searchOrders];
    const v = (url: string, body: unknown) => triggerVerdict(site, renameOrder, [renameOrder], reads, origin, req("POST", url, body));
    expect(v(`${origin}/graphql`, persisted)).toBe("pass");
    expect(v(`${origin}/graphql`, [persisted, { operationName: "getCustomer" }])).toBe("pass");
    expect(v(`${origin}/graphql`, [persisted, createQuote])).toBe("abort");
    expect(v(`${origin}/graphql`, createQuote)).toBe("abort");
    expect(v(`https://other.test/graphql`, persisted)).toBe("abort");
    expect(isDeclaredRead(site, reads, origin, req("POST", `${origin}/api/orders/search`, {}))).toBe(true);
    expect(isDeclaredRead(site, reads, origin, req("PATCH", `${origin}/api/orders/search`, {}))).toBe(false);
    expect(isDeclaredRead(site, reads, origin, req("POST", `https://other.test/api/orders/search`, {}))).toBe(false);
  });

  test("triggerVerdict: the target is captured; login hosts, tokenRequest, reads and readOnlyRequests pass; other non-GETs abort", () => {
    const s = loginSite({ readOnlyRequests: ["/shop/api/session-management/post-login", /\/api\/token\/refresh$/] });
    const deleteOrder = defineOperation({ ...renameOrder, name: "DELETE /api/orders/:orderId", rest: { method: "DELETE", path: "/api/orders/:orderId" } });
    const writes = [renameOrder, deleteOrder];
    const reads = [getCustomer, listProducts, getOrder];
    const v = (method: string, url: string, body?: unknown) => triggerVerdict(s, renameOrder, writes, reads, origin, req(method, url, body));
    expect(v("PATCH", `${origin}/api/orders/1`, { name: "x" })).toBe("target");
    expect(v("GET", `${origin}/api/anything`)).toBe("pass");
    expect(v("POST", "https://login.example.test/oauth/token", {})).toBe("pass");
    expect(v("POST", `${origin}/graphql`, { operationName: "getCustomer", extensions: {} })).toBe("pass");
    expect(v("POST", `${origin}/graphql`, { query: "query other { x }" })).toBe("pass");
    expect(v("POST", `${origin}/shop/api/session-management/post-login`, {})).toBe("pass");
    expect(v("POST", `${origin}/api/token/refresh`, {})).toBe("pass");
    // Undeclared non-GETs never get through.
    expect(v("POST", `${origin}/api/track`, "{}")).toBe("abort");
    expect(v("POST", `${origin}/api/token/refresh/now`, {})).toBe("abort");
    expect(v("POST", `${origin}/graphql`, { operationName: "createQuote", query: "mutation createQuote { x }" })).toBe("abort");
    // A declared write is aborted even when a pass rule (here tokenRequest "/graphql") matches it.
    expect(v("DELETE", `${origin}/api/orders/1`)).toBe("abort");
    const gqlWrite = defineOperation({ ...listProducts, name: "createQuote", effect: "write" });
    expect(triggerVerdict(s, renameOrder, [renameOrder, gqlWrite], reads, origin, req("POST", `${origin}/graphql`, { operationName: "createQuote", query: "mutation createQuote { x }" }))).toBe("abort");
    // An undeclared mutation is aborted although tokenRequest ("/graphql") matches; a mutation declared as a read passes.
    expect(triggerVerdict(s, renameOrder, [renameOrder], reads, origin, req("POST", `${origin}/graphql`, { operationName: "createQuote", query: "mutation createQuote { x }" }))).toBe("abort");
    const readMutation = defineOperation({ ...listProducts, name: "createQuote" });
    expect(triggerVerdict(s, renameOrder, [renameOrder], [readMutation], origin, req("POST", `${origin}/graphql`, { operationName: "createQuote", query: "mutation createQuote { x }" }))).toBe("pass");
    // A document with no query text (persisted, hash only) may write: it passes only as a declared read, never on tokenRequest.
    expect(triggerVerdict(s, renameOrder, [renameOrder], [], origin, req("POST", `${origin}/graphql`, { operationName: "persisted", extensions: {} }))).toBe("abort");
    // tokenRequest only counts for login skills.
    expect(triggerVerdict(makeSite(), renameOrder, writes, [], origin, req("POST", `${origin}/graphql`, { operationName: "p", extensions: {} }))).toBe("abort");
  });

  test("triggerVerdict: a mutation anywhere in a GraphQL document is aborted, whatever URL rule matches", () => {
    // tokenRequest "/graphql" (loginSite) and readOnlyRequests both name the GraphQL endpoint.
    const s = loginSite({ readOnlyRequests: ["/graphql"] });
    const reads = [getCustomer, listProducts];
    const v = (body: unknown, url = `${origin}/graphql`) => triggerVerdict(s, renameOrder, [renameOrder], reads, origin, req("POST", url, body));
    // A fragment before the mutation.
    expect(v({ query: "fragment F on Quote { id }\nmutation createQuote { createQuote { ...F } }" })).toBe("abort");
    expect(v({ operationName: "createQuote", query: "fragment F on Quote { id } mutation createQuote { createQuote { ...F } }" })).toBe("abort");
    // A query first, and operationName selects the mutation after it.
    expect(v({ operationName: "createQuote", query: "query a { x }\nmutation createQuote { y }" })).toBe("abort");
    // ...but when operationName selects the query, only the query runs.
    expect(v({ operationName: "a", query: "query a { x }\nmutation createQuote { y }" })).toBe("pass");
    // Several operations and no operationName: not clear which runs.
    expect(v({ query: "query a { x }\nmutation createQuote { y }" })).toBe("abort");
    // An operationName the text does not define.
    expect(v({ operationName: "nope", query: "query a { x } mutation b { y }" })).toBe("abort");
    // Persisted (hash only): a write unless its operationName is a declared read.
    expect(v({ operationName: "createQuote", variables: {}, extensions: { persistedQuery: { sha256Hash: "h" } } })).toBe("abort");
    expect(v({ extensions: { persistedQuery: { sha256Hash: "h" } } })).toBe("abort");
    expect(v({ operationName: "listProducts", extensions: { persistedQuery: { sha256Hash: "h" } } })).toBe("pass");
    // A batch with one hidden mutation, and a query document that names a read but runs a mutation.
    expect(v([{ operationName: "getCustomer", query: "query getCustomer { x }" }, { query: "fragment F on Q { id } mutation m { y }" }])).toBe("abort");
    expect(v([])).toBe("abort");
    // Not a GraphQL document at all, sent to the GraphQL endpoint: aborted.
    expect(v("not json")).toBe("abort");
    expect(v({ query: "search words" })).toBe("abort");
    // The same rules hold for a GraphQL document sent to another path.
    expect(v({ query: "fragment F on Q { id } mutation m { y }" }, `${origin}/api/gql`)).toBe("abort");
    // Mutation words in comments, strings, field names and fragments are no mutation.
    expect(v({ query: "# mutation\nquery a { mutation(arg: \"mutation x { }\") { id } }" })).toBe("pass");
    expect(v({ query: "{ x { ...F } } fragment F on X { id }" })).toBe("pass");
    expect(v({ operationName: "a", query: "fragment F on X { id } query a { x { ...F } }" })).toBe("pass");
    // Subscriptions are not reads.
    expect(v({ query: "subscription s { x }" })).toBe("abort");
  });

  test("matchesOperation: the GraphQL operation that runs, not the first definition", () => {
    const gql = defineOperation({ ...listProducts, name: "createQuote", effect: "write" });
    expect(matchesOperation(site, gql, origin, req("POST", `${origin}/graphql`, { query: "fragment F on Q { id }\nmutation createQuote { x { ...F } }" }))).toBe(true);
    expect(matchesOperation(site, gql, origin, req("POST", `${origin}/graphql`, { operationName: "a", query: "query a { x } mutation createQuote { y }" }))).toBe(false);
  });

  test("isReadOnlyRequest: strings match the URL path, RegExps the whole URL", () => {
    const s = makeSite({ readOnlyRequests: ["/post-login", /^https:\/\/shop\.example\.test\/api\/refresh\?/g] });
    expect(isReadOnlyRequest(s, `${origin}/x/post-login`)).toBe(true);
    expect(isReadOnlyRequest(s, `${origin}/x?next=/post-login`)).toBe(false);
    expect(isReadOnlyRequest(s, `${origin}/api/refresh?a=1`)).toBe(true);
    expect(isReadOnlyRequest(s, `${origin}/api/refresh?a=1`)).toBe(true); // a /g RegExp keeps no state between calls
    expect(isReadOnlyRequest(makeSite(), `${origin}/x/post-login`)).toBe(false);
  });

  test("check passes every declared write to the checker, so --op <write> still aborts the others", async () => {
    const t = defineOperation({ ...renameOrder, trigger: async () => {} });
    const other = defineOperation({ ...renameOrder, name: "DELETE /api/orders/:orderId", rest: { method: "DELETE", path: "/api/orders/:orderId" } });
    let seen: string[] = [];
    const checker: WriteChecker = async (ops, _reads, declared) => ((seen = (declared ?? []).map((o) => o.name)), new Map(ops.map((o) => [o.name, null])));
    const c = client(makeSite(), makeDeps(fakeFetch(happySite).fetch, home.dir).deps);
    await check(c, [t, other], { op: t.name }, checker);
    expect(seen).toEqual([t.name, other.name]);
  });

  test("capturedVariables + compareWrite: request shape against variables", () => {
    const r = req("PATCH", `${origin}/api/orders/a%20b?x=1`, { name: "N" });
    expect(capturedVariables(renameOrder, r)).toEqual({ orderId: "a b", x: "1", name: "N" });
    expect(compareWrite(site, renameOrder, r)).toBeNull();
    const changed = compareWrite(site, renameOrder, req("PATCH", `${origin}/api/orders/1`, { title: "SECRET" }));
    expect(changed).toEqual({
      operation: renameOrder.name,
      fingerprint: "acme:shop:PATCH /api/orders/{orderId}:request:name:invalid_type",
      diff: [{ path: "name", code: "invalid_type", expected: "string", received: "undefined" }],
    });
    expect(JSON.stringify(changed)).not.toContain("SECRET");
  });

  test("compareWrite: a persisted write whose page now sends another hash, or none, is request Drift; the same hash passes (#250)", () => {
    const hash = "c".repeat(64);
    const write = defineOperation({ ...listProducts, name: "addNote", effect: "write", persistedQuery: { sha256Hash: hash } });
    const sent = (h?: string) =>
      req("POST", `${origin}/graphql`, { operationName: "addNote", variables: { customerId: "C" }, ...(h ? { extensions: { persistedQuery: { version: 1, sha256Hash: h } } } : { query: "mutation addNote { x }" }) });
    expect(compareWrite(site, write, sent(hash))).toBeNull();
    for (const r of [sent("d".repeat(64)), sent()]) {
      const drift = compareWrite(site, write, r);
      expect(drift?.fingerprint).toBe("acme:shop:addNote:request:extensions.persistedQuery.sha256Hash:persisted_hash");
      expect(JSON.stringify(drift)).not.toContain("d".repeat(64));
    }
  });

  test("parseCaptured reads a request body by its content-type: JSON, form, else text", () => {
    expect(parseCaptured('{"name":"N"}', "application/json; charset=utf-8")).toEqual({ name: "N" });
    expect(parseCaptured("name=New+Name&tag=a%26b", "application/x-www-form-urlencoded;charset=UTF-8")).toEqual({ name: "New Name", tag: "a&b" });
    // A form body is never read as JSON, even when its text happens to parse.
    expect(parseCaptured("1", "application/x-www-form-urlencoded")).toEqual({ "1": "" });
    expect(parseCaptured('{"a":1}', undefined)).toEqual({ a: 1 });
    expect(parseCaptured("plain", "text/plain")).toBe("plain");
    expect(parseCaptured(null, "application/json")).toBeUndefined();
  });

  test("compareWrite: a form write passes against a form request, and the body encoding is part of its shape", () => {
    const formRename = defineOperation({ ...renameOrder, rest: { ...renameOrder.rest!, bodyType: "form" } });
    const form = { method: "PATCH", url: new URL(`${origin}/api/orders/7`), body: parseCaptured("name=New", "application/x-www-form-urlencoded"), contentType: "application/x-www-form-urlencoded" };
    expect(capturedVariables(formRename, form)).toEqual({ orderId: "7", name: "New" });
    expect(compareWrite(site, formRename, form)).toBeNull();
    // The page switched from a form post to JSON (or back): request Drift, with type names only.
    const asJson = { method: "PATCH", url: new URL(`${origin}/api/orders/7`), body: { name: "New" }, contentType: "application/json" };
    expect(compareWrite(site, formRename, asJson)).toEqual({
      operation: renameOrder.name,
      fingerprint: "acme:shop:PATCH /api/orders/{orderId}:request::body_type",
      diff: [{ path: "", code: "body_type", expected: "form", received: "json" }],
    });
    expect(compareWrite(site, renameOrder, form)!.diff).toEqual([{ path: "", code: "body_type", expected: "json", received: "form" }]);
    // No content-type (or another one) says nothing about the encoding.
    expect(compareWrite(site, renameOrder, req("PATCH", `${origin}/api/orders/7`, { name: "New" }))).toBeNull();
  });

  test("compareWrite: trigger errors and missing requests are trigger drift", () => {
    const timeout = Object.assign(new Error("locator not found"), { name: "TimeoutError" });
    expect(compareWrite(site, renameOrder, undefined, timeout)!.fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:trigger::TimeoutError");
    expect(compareWrite(site, renameOrder, undefined)!.fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:trigger::no_request");
  });

  test("a trigger timeout names the locator it waited for, safe for a Fingerprint", () => {
    const err = (message: string) => Object.assign(new Error(message), { name: "TimeoutError" });
    const playwright = err("locator.click: Timeout 15000ms exceeded.\nCall log:\n\x1b[2m  - waiting for getByRole('button', { name: 'Gem' })\x1b[22m\n");
    expect(triggerStep(playwright)).toBe("getByRole('button', { name= 'Gem' })");
    expect(compareWrite(site, renameOrder, undefined, playwright)!.fingerprint).toBe("acme:shop:PATCH /api/orders/{orderId}:trigger:getByRole('button', { name= 'Gem' }):TimeoutError");
    expect(triggerStep(err("page.goto: net::ERR_CONNECTION_REFUSED"))).toBe("");
    expect(triggerStep(err(`x\n  - waiting for locator('${"#a".repeat(100)}')`)).length).toBe(80);
  });
});

test("check through run(): warnings make ok false but keep exit 0 (a Contract gap, not Drift; SPEC §10)", async () => {
  const app = makeApp(makeSite(), makeDeps(fakeFetch(happySite).fetch, home.dir).deps);
  const r = await run(["check"], app);
  expect(r.code).toBe(0);
  expect((r.output as any).ok).toBe(false);
  expect((r.output as any).warnings).toEqual([expect.stringContaining("GET /api/orders/:orderId is never checked")]);
  const clean = await run(["check", "--op", "getCustomer"], app);
  expect((clean.output as any).ok).toBe(true);
  expect((clean.output as any).warnings).toBeUndefined();
});

test("check through run(): --op and drift envelope with drifts[] (exit 3)", async () => {
  const { fetch } = fakeFetch((r) => (r.body?.operationName === "listProducts" ? json({ data: { listProducts: [{ id: 1, status: "a" }] } }) : happySite(r)));
  const app = makeApp(makeSite(), makeDeps(fetch, home.dir).deps);
  const ok = await run(["check", "--op", "getCustomer"], app);
  expect(ok.code).toBe(0);
  expect((ok.output as any).operations).toEqual([{ operation: "getCustomer", effect: "read", status: "ok" }]);
  const bad = await run(["check"], app);
  expect(bad.code).toBe(3);
  const e = (bad.output as any).error;
  expect(e.kind).toBe("drift");
  expect(e.drifts).toHaveLength(1);
  expect(e.drifts[0].fingerprint).toBe("acme:shop:listProducts:zod:data.listProducts[].id:invalid_type");
  expect(e.next).toContain("acme-feedback");
  expect((await run(["check", "--op", "nope"], app)).code).toBe(2);
});

describe("check --writes opens Chrome as transport \"browser\" does (#143)", () => {
  // A stand-in for Chrome (SITE_CLI_CHROME) that writes the flags it was started with and exits, so
  // no Chrome is needed: whether the write checker asked for headless shows as --headless.
  test.skipIf(process.platform === "win32")("browserWindow: true runs the triggers in a window; without it, or under SITE_CLI_TEST, headless", async () => {
    const argsFile = join(home.dir, "chrome-args");
    const chrome = join(home.dir, "chrome");
    writeFileSync(chrome, `#!/bin/sh\necho "$@" > "${argsFile}"\nexit 1\n`, { mode: 0o755 });
    const flags = async (site: ReturnType<typeof makeSite>, env: Record<string, string> = {}) => {
      writeFileSync(argsFile, "");
      await chromeWriteChecker(site, { SITE_CLI_HOME: home.dir, SITE_CLI_CHROME: chrome, ...env })([renameOrder], []).catch(() => {});
      const args = readFileSync(argsFile, "utf8");
      expect(args).toContain("--user-data-dir");
      return args;
    };
    const window = { transport: "browser" as const, browserWindow: true };
    expect(await flags(makeSite(window))).not.toContain("--headless");
    expect(await flags(loginSite(window))).not.toContain("--headless");
    expect(await flags(makeSite(window), { SITE_CLI_TEST: "1" })).toContain("--headless");
    expect(await flags(makeSite({ transport: "browser" }))).toContain("--headless");
  });
});

describe("notFound under check (#273)", () => {
  const listItems = defineOperation({
    name: "GET /api/items",
    effect: "read",
    rest: { method: "GET", path: "/api/items" },
    variables: z.object({}),
    response: z.object({ items: z.array(z.object({ id: z.string() })) }),
  });
  const getItem = defineOperation({
    name: "GET /api/items/:id",
    effect: "read",
    rest: { method: "GET", path: "/api/items/:id" },
    notFound: { status: [404] },
    variables: z.object({ id: z.string() }),
    response: z.object({ id: z.string() }),
    needs: { id: pickFrom(listItems, (r) => r.items[0]?.id) },
  });
  const site = (answer: () => Response) => fakeFetch((r) => (new URL(r.url).pathname === "/api/items" ? json({ items: [{ id: "I1" }] }) : answer()));

  test("a declared status is still Drift on check's own needs id", async () => {
    const gone = () => json({}, 404);
    const e = await failure(check(client(makeSite(), makeDeps(site(gone).fetch, home.dir).deps), [listItems, getItem], {}));
    expect(e.kind).toBe("drift");
    expect(e.details.drifts![0]!.fingerprint).toBe("acme:shop:GET /api/items/{id}:http::404");
    expect(await client(makeSite(), makeDeps(site(gone).fetch, home.dir).deps).call(getItem, { id: "I1" })).toBeNull();
  });

  test("a redirect to notFound.redirectTo is Drift too, code the 3xx", async () => {
    const moved = defineOperation({ ...getItem, notFound: { redirectTo: "/items" } });
    const { fetch, calls } = site(() => new Response(null, { status: 302, headers: { location: "/items" } }));
    const e = await failure(check(client(makeSite(), makeDeps(fetch, home.dir).deps), [listItems, moved], {}));
    expect(e.details.drifts![0]!.fingerprint).toBe("acme:shop:GET /api/items/{id}:http::302");
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/items", "/api/items/I1"]);
  });

  test("check refuses a registry holding an unusable notFound before anything is sent", async () => {
    const write = defineOperation({ ...renameOrder, notFound: { status: [404] } });
    const { fetch, calls } = site(() => json({}));
    await expect(check(client(makeSite(), makeDeps(fetch, home.dir).deps), [listItems, write], {})).rejects.toThrow(ContractError);
    expect(calls).toHaveLength(0);
  });

  test("check refuses a notFound.redirectTo of the front page before anything is sent (review)", async () => {
    const front = defineOperation({ ...getItem, notFound: { redirectTo: "/" } });
    const { fetch, calls } = site(() => json({}));
    await expect(check(client(makeSite(), makeDeps(fetch, home.dir).deps), [listItems, front], {})).rejects.toThrow("front page");
    expect(calls).toHaveLength(0);
  });
});
