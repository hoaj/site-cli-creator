import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRequest } from "../starter/skill/cli/src/runtime/call";
import { capturedVariables, compareWrite, parseCaptured } from "../starter/skill/cli/src/runtime/check";
import { extractHtml } from "../starter/skill/cli/src/runtime/html";
import { draftedEffect, draftOperation, namePathParams, operationFileName } from "../tools/lib/draft";
import { mergeOperation } from "../tools/lib/operation-shape";
import { fromSource } from "../tools/lib/draft-html";
import { GENERATOR_ROOT, SKILL_ROOT } from "../tools/lib/paths";
import type { OperationShape } from "../tools/lib/operation-shape";
import { CaptureRecorder, type RequestInfo } from "../tools/lib/recorder";

const TOOL = join(SKILL_ROOT, "tools", "draft-contract.ts");
const RUNTIME = join(SKILL_ROOT, "starter", "skill", "cli", "src", "runtime");
const ORIGIN = "https://www.shop.example";
const json = (v: unknown) => Buffer.from(JSON.stringify(v));

const accountBody = {
  data: {
    getAccount: {
      id: "A-1",
      name: "x",
      "kebab-key": 1,
      plan: { price: 1.5, currency: "DKK" },
      tags: ["a"],
      endsAt: null,
      lines: [{ msisdn: "1", roaming: true }, { msisdn: "2" }],
    },
  },
};

function capture(requests: { req: Partial<RequestInfo> & { url: string }; status?: number; body?: unknown; aborted?: boolean }[], opts: { allowRead?: string[] } = {}) {
  const r = new CaptureRecorder({ origin: ORIGIN, ...opts });
  for (const { req, status = 200, body, aborted } of requests) {
    const plan = r.plan({ method: "GET", headers: {}, postData: null, resourceType: "fetch", ...req })!;
    r.record(plan, aborted ? { aborted } : { response: { status, headers: { "content-type": "application/json" }, body: json(body) } });
  }
  return r.operations();
}

const [graphqlOp] = capture([
  {
    req: {
      url: `${ORIGIN}/graphql`,
      method: "POST",
      postData: json({
        operationName: "getAccount",
        query: "query getAccount($customerId: ID!) {\n  getAccount(customerId: $customerId) { id name `tick` ${x} }\n}",
        variables: { customerId: "C-1", filter: { since: null } },
      }),
    },
    body: accountBody,
  },
]) as [OperationShape];

const [restOp] = capture([
  {
    req: {
      url: `${ORIGIN}/api/customers/123456/invoices/987654?status=open&page=1`,
      method: "PATCH",
      headers: { "content-type": "application/json" },
      postData: json({ note: "n", flags: { pinned: true } }),
    },
    body: { invoice: { id: "I", total: 10, lines: [] } },
  },
]) as [OperationShape];

const [abortedWrite] = capture([
  { req: { url: `${ORIGIN}/graphql`, method: "POST", postData: json({ query: "mutation addNote($text: String!) { addNote(text: $text) { id } }", variables: { text: "t" } }) }, aborted: true },
]) as [OperationShape];

let work: string;

/** A throwaway cli/ where zod and playwright-core resolve and runtime/operation.ts exists. */
function scaffoldCli(): string {
  const cli = join(work, "cli");
  mkdirSync(join(cli, "src", "operations"), { recursive: true });
  mkdirSync(join(cli, "src", "runtime"), { recursive: true });
  symlinkSync(join(GENERATOR_ROOT, "node_modules"), join(cli, "node_modules"));
  // The whole runtime: operation.ts imports site.ts, which reaches most of it.
  cpSync(RUNTIME, join(cli, "src", "runtime"), { recursive: true });
  return cli;
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "draft-test-"));
  scaffoldCli();
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

async function importDraft(file: string, source: string) {
  const path = join(work, "cli", "src", "operations", file);
  writeFileSync(path, source);
  return (await import(path)).default as {
    name: string;
    effect: string;
    graphql?: string;
    rest?: { method: string; path: string; query?: (v: any) => unknown; body?: (v: any) => unknown };
    html?: { from?: (body: unknown) => unknown; extra?: (body: unknown) => Record<string, unknown>; fields: Parameters<typeof extractHtml>[1] };
    variables: import("zod").ZodType;
    response: import("zod").ZodType;
  };
}

describe("draftOperation", () => {
  test("GraphQL: compiles, keeps the captured query, parses what was captured", async () => {
    const { name, source } = draftOperation(graphqlOp, { from: "captures/account-show/getAccount.shape.json" });
    expect(name).toBe("getAccount");
    expect(source.split("\n")[0]).toBe("// From captures/account-show/getAccount.shape.json (GraphQL query).");
    const op = await importDraft("getAccount.ts", source);
    expect(op.name).toBe("getAccount");
    expect(op.effect).toBe("read");
    expect(op.graphql).toBe("query getAccount($customerId: ID!) {\n  getAccount(customerId: $customerId) { id name `tick` ${x} }\n}");
    expect(op.response.safeParse(accountBody).success).toBe(true);
    expect(op.variables.safeParse({ customerId: "C", filter: { since: null } }).success).toBe(true);
    // endsAt was only seen as null: its type is unknown, not null; lines[].roaming only sometimes
    expect(source).toContain("endsAt: z.unknown().nullable() /* TODO: only null was seen; decide the type */");
    expect(source).not.toContain("z.null()");
    expect(source).toContain("msisdn: z.string() /* numeric string */");
    expect(source).toContain("roaming: z.boolean().optional()");
    expect(source).toContain('"kebab-key": z.number()');
    const drifted = structuredClone(accountBody) as any;
    drifted.data.getAccount.plan.price = "1.5";
    expect(op.response.safeParse(drifted).success).toBe(false);
  });

  test("REST: path params, query and body become variables", async () => {
    const { name, source } = draftOperation(restOp);
    expect(name).toBe("PATCH /api/customers/:id/invoices/:id2");
    const op = await importDraft("patchInvoice.ts", source);
    expect(op.rest?.method).toBe("PATCH");
    expect(op.rest?.path).toBe("/api/customers/:id/invoices/:id2");
    // A JSON object body's fields are variables of their own, next to path params and query (as check reads them).
    const vars = { id: "1", id2: "2", status: "open", page: "1", note: "n", flags: { pinned: true } };
    expect(op.variables.safeParse(vars).success).toBe(true);
    expect(op.rest?.query?.(vars)).toEqual({ status: "open", page: "1" });
    expect(op.rest?.body?.(vars)).toEqual({ note: "n", flags: { pinned: true } });
    expect(op.rest).not.toHaveProperty("bodyType");
    expect(op.effect).toBe("write");
    expect(op.response.safeParse({ invoice: { id: "I", total: 1, lines: [] } }).success).toBe(true);
    expect(source).toContain("trigger(page)");
  });

  test("REST: the name is the method + the path template, with the same renamed params (cold read)", async () => {
    // A Next.js data route: the build id and the page's id are both `:id` in the Capture.
    const [data] = capture(
      ["AbC123xyz/en-US/987654", "AbC123xyz/en-US/123456"].map((p) => ({ req: { url: `${ORIGIN}/_next/data/${p}/events.json` }, body: { pageProps: { events: [{ id: "1" }] } } })),
    ) as [OperationShape];
    expect(data.operation).toBe("GET /_next/data/:id/en-US/:id/events.json");
    const { name, source } = draftOperation(data);
    const op = await importDraft("getEventsJson.ts", source);
    expect(op.rest?.path).toBe("/_next/data/:id/en-US/:id2/events.json");
    expect(name).toBe(`${op.rest?.method} ${op.rest?.path}`);
    expect(op.name).toBe(name);
  });

  test("a Next.js data route's draft says its build id changes with every deploy and where to read it (cold read)", () => {
    const [data] = capture([{ req: { url: `${ORIGIN}/_next/data/AbC123xyz/en-US/events.json` }, body: { pageProps: {} } }]) as [OperationShape];
    const { source } = draftOperation(data);
    expect(source).toContain("the build id, which changes with every deploy");
    expect(source).toContain("__NEXT_DATA__");
    expect(draftOperation(restOp).source).not.toContain("__NEXT_DATA__");
  });

  test("a drafted REST write passes check --writes against a page that sends exactly the captured body", async () => {
    const page = { note: "n", flags: { pinned: true } };
    const [write] = capture([
      { req: { url: `${ORIGIN}/api/customers/123456/notes`, method: "POST", headers: { "content-type": "application/json" }, postData: json(page) }, aborted: true },
    ]) as [OperationShape];
    const op = (await importDraft("createNote.ts", draftOperation(write).source)) as any;
    const site = { plugin: "p", skill: "s" } as any;
    const captured = { method: "POST", url: new URL(`${ORIGIN}/api/customers/123456/notes`), body: page, contentType: "application/json" };
    expect(compareWrite(site, op, captured)).toBeNull();
    // ...and the CLI sends the same body back.
    const sent = buildRequest(op, capturedVariables(op, captured), { origin: ORIGIN, headers: {} });
    expect(JSON.parse(sent.body!)).toEqual(page);
    expect(sent.headers["content-type"]).toBe("application/json");
    // A body that changed shape is still request Drift.
    expect(compareWrite(site, op, { ...captured, body: { text: "n" } })?.fingerprint).toBe("p:s:POST /api/customers/{id}/notes:request:note:invalid_type");
  });

  test("a form-urlencoded REST write drafts bodyType form, and check and call agree on it", async () => {
    const [write] = capture([
      { req: { url: `${ORIGIN}/api/orders/7`, method: "PATCH", headers: { "content-type": "application/x-www-form-urlencoded" }, postData: Buffer.from("name=New+Name&qty=2") }, aborted: true },
    ]) as [OperationShape];
    const { source } = draftOperation(write);
    expect(source).toContain('bodyType: "form"');
    const op = (await importDraft("updateOrder.ts", source)) as any;
    const site = { plugin: "p", skill: "s" } as any;
    const contentType = "application/x-www-form-urlencoded";
    const captured = { method: "PATCH", url: new URL(`${ORIGIN}/api/orders/7`), body: parseCaptured("name=New+Name&qty=2", contentType), contentType };
    expect(compareWrite(site, op, captured)).toBeNull();
    const sent = buildRequest(op, capturedVariables(op, captured), { origin: ORIGIN, headers: {} });
    expect(sent.headers["content-type"]).toBe(contentType);
    expect(sent.body).toBe("name=New+Name&qty=2");
  });

  test("a JSON body that is not an object stays one `body` variable", async () => {
    const [write] = capture([
      { req: { url: `${ORIGIN}/api/tags`, method: "PUT", headers: { "content-type": "application/json" }, postData: json(["a", "b"]) }, aborted: true },
    ]) as [OperationShape];
    const op = (await importDraft("updateTag.ts", draftOperation(write).source)) as any;
    const captured = { method: "PUT", url: new URL(`${ORIGIN}/api/tags`), body: ["a", "b"], contentType: "application/json" };
    expect(compareWrite({ plugin: "p", skill: "s" } as any, op, captured)).toBeNull();
    expect(JSON.parse(buildRequest(op, capturedVariables(op, captured), { origin: ORIGIN, headers: {} }).body!)).toEqual(["a", "b"]);
  });

  test("a JSON object body keyed by data: its keys are variables too, and check agrees", async () => {
    const page = { "12345678": { qty: 1 }, "87654321": { qty: 2 } };
    const [write] = capture([
      { req: { url: `${ORIGIN}/api/carts/42?mode=x`, method: "PUT", headers: { "content-type": "application/json" }, postData: json(page) }, aborted: true },
    ]) as [OperationShape];
    const op = (await importDraft("updateCart.ts", draftOperation(write).source)) as any;
    const captured = { method: "PUT", url: new URL(`${ORIGIN}/api/carts/42?mode=x`), body: page, contentType: "application/json" };
    expect(compareWrite({ plugin: "p", skill: "s" } as any, op, captured)).toBeNull();
    expect(JSON.parse(buildRequest(op, capturedVariables(op, captured), { origin: ORIGIN, headers: {} }).body!)).toEqual(page);
  });

  test("aborted write: unknown response, still compiles", async () => {
    const { source } = draftOperation(abortedWrite, { name: "addNote" });
    expect(source).toContain("the request was aborted during the Capture");
    const op = await importDraft("addNote.ts", source);
    expect(op.effect).toBe("write");
    expect(op.variables.safeParse({ text: "t" }).success).toBe(true);
  });

  test("a sign-in step the Capture let through points at site.ts instead of trigger(page)", () => {
    const [token] = capture([{ req: { url: `${ORIGIN}/oauth/token`, method: "POST" }, body: { access_token: "x" } }]);
    expect(token!.loginFlow).toBe(true);
    const { source } = draftOperation(token!);
    expect(source).toContain("sign-in step");
    expect(source).not.toContain("trigger(page)");
  });

  test("a POST --allow-read let through drafts as a read, with no trigger(page) note (#259)", async () => {
    const [search] = capture([{ req: { url: `${ORIGIN}/rest/search`, method: "POST", headers: { "content-type": "application/json" }, postData: json({ q: "x", page: 1 }) }, body: { total: 1, hits: [{ id: "1" }] } }], { allowRead: ["/rest/search"] }) as [OperationShape];
    expect(search).toMatchObject({ effect: "read", allowedRead: true });
    const { source } = draftOperation(search);
    expect(source).toContain('  effect: "read",');
    expect(source).toContain("Let through by --allow-read, so drafted as a read");
    expect(source).not.toContain("A write needs trigger(page)");
    expect((await importDraft("getSearch.ts", source)).effect).toBe("read");
  });

  test("a persisted query --allow-read let through drafts as a read, without the treated-as-a-write comment (#259)", async () => {
    const [apq] = capture([{ req: { url: `${ORIGIN}/graphql`, method: "POST", postData: json({ operationName: "getPlan", variables: {}, extensions: { persistedQuery: { sha256Hash: "ab" } } }) }, body: { data: { getPlan: { name: "x" } } } }], { allowRead: ["getPlan"] }) as [OperationShape];
    expect(apq).toMatchObject({ effect: "read", effectUnknown: true, allowedRead: true });
    const { source } = draftOperation(apq);
    expect(source).toContain('  effect: "read",');
    expect(source).toContain("Let through by --allow-read");
    expect(source).not.toContain("was treated as a write");
    expect(source).not.toContain("A write needs trigger(page)");
    expect((await importDraft("getPlanAllowed.ts", source)).effect).toBe("read");
  });

  test("a POST merged from an --allow-read call and an ordinary write stays a write (#259)", () => {
    const req = { url: `${ORIGIN}/api/search`, method: "POST", headers: { "content-type": "application/json" }, postData: json({ q: "x" }) };
    const [allowed] = capture([{ req, body: { total: 1 } }], { allowRead: ["/api/search"] }) as [OperationShape];
    const [plain] = capture([{ req, aborted: true }]) as [OperationShape];
    for (const merged of [mergeOperation(allowed, plain), mergeOperation(plain, allowed)]) {
      expect(merged.allowedRead).toBeUndefined();
      const { source } = draftOperation(merged);
      expect(source).toContain('  effect: "write",');
      expect(source).toContain("A write needs trigger(page)");
      expect(source).not.toContain("Let through by --allow-read");
    }
    expect(mergeOperation(allowed, allowed).allowedRead).toBe(true);
  });

  test("--allow-read drafts only a POST as a read: DELETE, PUT and PATCH stay writes with a write's file name (#259)", () => {
    for (const [method, file] of [["DELETE", "deleteNote"], ["PUT", "updateNote"], ["PATCH", "updateNote"]] as const) {
      const [note] = capture([{ req: { url: `${ORIGIN}/api/notes/1001`, method, headers: { "content-type": "application/json" }, postData: json({ text: "x" }) }, body: { ok: true } }], { allowRead: ["/api/notes"] }) as [OperationShape];
      expect(note.allowedRead, method).toBe(true);
      const { source } = draftOperation(note);
      expect(source, method).toContain('  effect: "write",');
      expect(source, method).toContain("A write needs trigger(page)");
      expect(source, method).not.toContain("Let through by --allow-read");
      expect(operationFileName(note.operation, draftedEffect(note)), method).toBe(file);
    }
  });

  test("a GraphQL mutation --allow-read let through stays a write (#259)", () => {
    const [cancel] = capture([{ req: { url: `${ORIGIN}/graphql`, method: "POST", postData: json({ operationName: "cancelPlan", query: "mutation cancelPlan { cancelPlan { ok } }" }) }, body: { data: { cancelPlan: { ok: true } } } }], { allowRead: ["cancelPlan"] }) as [OperationShape];
    expect(cancel).toMatchObject({ effect: "write", allowedRead: true });
    const { source } = draftOperation(cancel);
    expect(source).toContain('  effect: "write",');
    expect(source).toContain("A write needs trigger(page)");
    expect(source).not.toContain("Let through by --allow-read");
  });

  test("a path segment in capitals drafts a comment that it may be one value of a set (#289)", () => {
    const [search] = capture([{ req: { url: `${ORIGIN}/api/search/LISTING_KIND_A` }, body: { total: 1, items: [] } }]) as [OperationShape];
    expect(search.path).toBe("/api/search/LISTING_KIND_A");
    const { source } = draftOperation(search);
    expect(source).toContain("  // LISTING_KIND_A in the path looks like one value of a set (a search key, a type), and a Capture sees only one.");
    expect(source).toContain("make it a :variable with a needs constant (reference/add-task.md, 5. Generate)");
    expect(draftOperation(restOp).source).not.toContain("one value of a set");
    expect(readFileSync(join(SKILL_ROOT, "reference", "add-task.md"), "utf8")).toContain("**A path segment that varies with the Task's input:**");
  });

  test("a GraphQL variable whose type is no built-in scalar gets a comment pointing to where its values come from (#278)", async () => {
    const [search] = capture([{ req: { url: `${ORIGIN}/graphql`, method: "POST", postData: json({ operationName: "search", query: "query search($sort: SearchSorting, $filters: SearchFiltersInput!, $first: Int, $ids: [ID!]) {\n  search(sort: $sort, filters: $filters, first: $first, ids: $ids) { total }\n}", variables: { sort: "NEWEST", filters: { area: "x" }, first: 1, ids: ["1"] } }) }, body: { data: { search: { total: 1 } } } }]) as [OperationShape];
    const { source } = draftOperation(search);
    expect(source).toContain("  // $sort: SearchSorting, $filters: SearchFiltersInput!: no built-in scalar, so an enum, an input type or a custom scalar. The Capture\n  // kept only the type of what the page sent: take the values or fields a flag needs from the frontend's\n  // JavaScript (reference/contracts.md, GraphQL enums and input types).\n  variables:");
    expect(draftOperation(graphqlOp).source).not.toContain("GraphQL enums and input types");
    expect(readFileSync(join(SKILL_ROOT, "reference", "contracts.md"), "utf8")).toContain("\n### GraphQL enums and input types\n");
    expect((await importDraft("search.ts", source)).variables.safeParse({ sort: "A", filters: { area: "x" }, first: 1, ids: ["1"] }).success).toBe(true);
  });

  test("a list whose objects hold the same list again drafts a z.lazy comment, REST only (#288)", () => {
    const tree = { filters: [{ name: "a", filterOptions: [{ name: "b", filterOptions: [{ name: "c" }] }] }] };
    const [rest] = capture([{ req: { url: `${ORIGIN}/api/filters` }, body: tree }]) as [OperationShape];
    expect(draftOperation(rest).source).toContain("  // filterOptions: a list whose objects hold the same field again, a tree of unknown depth. Write it as one\n  // schema that refers to itself with z.lazy, never a fixed number of levels (reference/contracts.md, Cutting `response` down).");
    const [gql] = capture([{ req: { url: `${ORIGIN}/graphql`, method: "POST", postData: json({ operationName: "getFilters", query: "query getFilters { filters { name filterOptions { name filterOptions { name } } } }" }) }, body: { data: tree } }]) as [OperationShape];
    expect(draftOperation(gql).source).not.toContain("z.lazy");
    expect(draftOperation(restOp).source).not.toContain("z.lazy");
  });

  test("a list-of-enum variable keeps its brackets in the draft's comment, and contracts.md types it z.array(z.string()) (#316)", () => {
    const [search] = capture([{ req: { url: `${ORIGIN}/graphql`, method: "POST", postData: json({ operationName: "search", query: "query search($kinds: [ListingKind!]!, $tags: [[Tag]], $min: Price, $first: Int) {\n  search(kinds: $kinds, tags: $tags, min: $min, first: $first) { total }\n}", variables: { kinds: ["A"], tags: [["b"]], min: 1, first: 1 } }) }, body: { data: { search: { total: 1 } } } }]) as [OperationShape];
    expect(draftOperation(search).source).toContain("  // $kinds: [ListingKind!]!, $tags: [[Tag]], $min: Price: no built-in scalar, so an enum, an input type or a custom scalar. The Capture\n");
    const enums = readFileSync(join(SKILL_ROOT, "reference", "contracts.md"), "utf8").split("### GraphQL enums and input types")[1]!.split("### An Operation the frontend never sends")[0]!;
    expect(enums).toContain("`z.array(z.string())`");
    expect(enums).toContain("`z.number()`");
  });

  test("a tree whose field names alternate by level drafts the z.lazy comment too, and a list under a plain object does not (#316)", () => {
    const [categories] = capture([{ req: { url: `${ORIGIN}/api/categories` }, body: { categories: [{ name: "a", groups: [{ name: "b", categories: [{ name: "c" }] }] }] } }]) as [OperationShape];
    expect(draftOperation(categories).source).toContain("  // categories: a list whose objects hold the same field again, a tree of unknown depth. Write it as one\n");
    const [products] = capture([{ req: { url: `${ORIGIN}/api/products` }, body: { items: [{ product: { variants: { items: [{ sku: "x" }] } } }] } }]) as [OperationShape];
    expect(draftOperation(products).source).not.toContain("z.lazy");
    const cutting = readFileSync(join(SKILL_ROOT, "reference", "contracts.md"), "utf8").split("### Cutting `response` down")[1]!.split("### Persisted queries")[0]!;
    expect(cutting).toContain("alternate by level");
    expect(cutting).toContain("the Capture saw one level of");
  });

  test("a field named like an outer list deeper down, but no list of objects there, drafts no z.lazy comment (#316, review)", () => {
    const [counts] = capture([{ req: { url: `${ORIGIN}/api/items` }, body: { items: [{ variants: [{ sku: "x", items: 3 }] }] } }]) as [OperationShape];
    expect(draftOperation(counts).source).not.toContain("z.lazy");
    const [nested] = capture([{ req: { url: `${ORIGIN}/api/items` }, body: { items: [{ variants: [{ sku: "x", items: { total: 1 } }] }] } }]) as [OperationShape];
    expect(draftOperation(nested).source).not.toContain("z.lazy");
    // The direct child keeps #288's rule: the same name one level down is a tree even when the Capture saw it only empty.
    const [leaves] = capture([{ req: { url: `${ORIGIN}/api/filters` }, body: { filters: [{ name: "a", filterOptions: [{ name: "b", filterOptions: [] }] }] } }]) as [OperationShape];
    expect(draftOperation(leaves).source).toContain("  // filterOptions: a list whose objects hold the same field again");
  });

  // A server-rendered page (#102): no </li>, inline JSON, a link and a date per item, a data id.
  const EVENTS = `<!doctype html><html><head><script type="application/ld+json">{"name":"n","startDate":"2026-01-01"}</script></head><body>
<main class="content"><ul><li class="event" data-id="e1"><h2 class="title">Koncert</h2><a href="/e/1">mere</a><time datetime="2026-12-01">1. dec</time>
<li class="event" data-id="e2"><h2 class="title">Foredrag</h2><a href="/e/2">mere</a><time datetime="2026-12-02">2. dec</time></ul></main></body></html>`;
  const htmlCapture = (url: string, body: string, contentType: string, resourceType = "document") => {
    const r = new CaptureRecorder({ origin: ORIGIN });
    const plan = r.plan({ method: "GET", url, headers: {}, postData: null, resourceType })!;
    r.record(plan, { response: { status: 200, headers: { "content-type": contentType }, body: Buffer.from(body) } });
    return r.operations()[0]!;
  };

  test("an HTML page drafts html.fields that pick every item's values from the page it was drafted from (#102)", async () => {
    const shape = htmlCapture(`${ORIGIN}/events?from=2026-01-01`, EVENTS, "text/html; charset=utf-8");
    const { source } = draftOperation(shape);
    expect(source).toContain('each: "li.event", in: "main.content ul"');
    expect(source).toContain("A page load (a document request)");
    const op = await importDraft("listEvents.ts", source);
    expect(op.rest?.query?.({ from: "x" })).toEqual({ from: "x" });
    const picked = extractHtml(EVENTS, op.html!.fields);
    expect(picked.ok).toBe(true);
    const value = (picked as { value: any }).value;
    expect(op.response.safeParse(value).success).toBe(true);
    const [first] = Object.values(value) as any[][];
    expect(first).toHaveLength(2);
    expect(Object.values(first![1])).toEqual(expect.arrayContaining(["e2", "Foredrag", "/e/2", "2026-12-02"]));
  });

  test("a query key seen on only some loads of a page drafts as optional, so check can call it with none (#102, cold read)", async () => {
    const r = new CaptureRecorder({ origin: ORIGIN });
    for (const url of [`${ORIGIN}/events`, `${ORIGIN}/events?area=x&page=2`, `${ORIGIN}/events?page=1`]) {
      const plan = r.plan({ method: "GET", url, headers: {}, postData: null, resourceType: "document" })!;
      r.record(plan, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(EVENTS) } });
    }
    const [shape] = r.operations();
    expect(shape!.request.query).toEqual({ type: "object", fields: { area: { type: "string" }, page: { type: "string" } }, optional: ["area", "page"] });
    const { source } = draftOperation(shape!);
    const op = await importDraft("listEventsByArea.ts", source);
    expect(op.variables.safeParse({}).success).toBe(true);
    expect(op.variables.safeParse({ area: "x" }).success).toBe(true);
    expect(op.rest?.query?.({ area: "x" })).toEqual({ area: "x", page: undefined });
  });

  test("a JSON API with a rich-text field drafts its JSON response, naming the HTML strings in a comment (review)", async () => {
    const items = [1, 2].map((id) => ({ id, name: "n", price: 10.5, descriptionHtml: "<p>Fin <b>vare</b></p>" }));
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/api/products`, JSON.stringify({ items }), "application/json", "fetch"));
    expect(source).not.toContain("html: {");
    expect(source).toContain("items[].descriptionHtml");
    const op = await importDraft("listProducts.ts", source);
    expect(op.response.safeParse({ items }).success).toBe(true);
  });

  test("a repeated element inside an item drafts as all: true, so no value is lost (review)", async () => {
    const page = `<ul class="l">${[1, 2].map((i) => `<li class="e"><h3 class="t">T${i}</h3><span>tag${i}a</span><span>tag${i}b</span></li>`).join("")}</ul>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/tags`, page, "text/html"));
    expect(source).toContain('{ css: "span", all: true }');
    const op = await importDraft("listTags.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, any[]> };
    expect(op.response.safeParse(picked.value).success).toBe(true);
    expect(Object.values(picked.value)[0]![1]).toMatchObject({ text: ["tag2a", "tag2b"] });
  });

  test("an element whose lines repeated <br> separates drafts as lines: true; one <br> after a label stays text, with a TODO (#124)", async () => {
    const addr = (i: number) => `<span class="addr">S${i}<br>C${i}</span>`.repeat(2);
    const page = `<ul class="l">${[1, 2].map((i) => `<li class="e"><h3 class="t">T${i}</h3><p class="s">a${i}<br>b${i}<br>c${i}</p><p class="a">L:<br>v${i}</p>${addr(i)}</li>`).join("")}</ul>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/lines`, page, "text/html"));
    expect(source).toContain('{ css: "p.s", lines: true } /* TODO: if its first line is a label (not a value), drop it in the command */,');
    expect(source).toContain('"p.a" /* TODO: a <br> inside: if it separates values (not a label), { css, lines: true } keeps them apart, with z.array(z.string()).nullable() */,');
    // A repeated element cannot combine all with lines: the TODO names the list that keeps each one's lines.
    expect(source).toContain('{ css: "span.addr", all: true } /* TODO: a <br> inside: if it separates values, make this an { each, in, fields } list whose item field is { css: ":scope", lines: true }, and its response z.array(z.object({ ...: z.array(z.string()) })) */,');
    const op = await importDraft("listLines.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, any[]> };
    expect(op.response.safeParse(picked.value).success).toBe(true);
    expect(Object.values(picked.value)[0]![1]).toMatchObject({ s: ["a2", "b2", "c2"], a: "L: v2", addr: ["S2 C2", "S2 C2"] });
  });

  test("a lines field drafts a TODO to drop a leading label line, which the runtime returns as a value (#166)", async () => {
    const page = `<ul class="l">${[1, 2].map((i) => `<li class="e"><h3 class="t">T${i}</h3><p class="addr">L:<br>a${i}<br>b${i}</p></li>`).join("")}</ul>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/labelled`, page, "text/html"));
    expect(source).toContain('{ css: "p.addr", lines: true } /* TODO: if its first line is a label (not a value), drop it in the command */,');
    const op = await importDraft("listLabelled.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, any[]> };
    expect(op.response.safeParse(picked.value).success).toBe(true);
    expect(Object.values(picked.value)[0]![1]).toMatchObject({ addr: ["L:", "a2", "b2"] });
  });

  test("a lines field drafts .nullable(), as a text field does, so an item without its element still validates (#165)", async () => {
    const streets = (i: number) => (i === 2 ? "" : `<p class="s">a${i}<br>b${i}<br>c${i}</p>`);
    const page = `<ul class="l">${[1, 2, 3].map((i) => `<li class="e"><h3 class="t">T${i}</h3>${streets(i)}</li>`).join("")}</ul>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/gaps`, page, "text/html"));
    expect(source).toContain("s: z.array(z.string()).nullable(),");
    const op = await importDraft("listGaps.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, any[]> };
    expect(Object.values(picked.value)[0]!.map((item) => item.s)).toEqual([["a1", "b1", "c1"], null, ["a3", "b3", "c3"]]);
    expect(op.response.safeParse(picked.value).success).toBe(true);
  });

  test("the <br> TODO never nests a selector's own TODO comment, so the draft still parses (#124, review 2)", async () => {
    // An earlier span.x (inside div.d) matches first, so the repeated span.x's selector carries a TODO of its own.
    const page = `<ul class="l">${[1, 2].map((i) => `<li class="e"><div class="d"><span class="x">q${i}</span></div><span class="x">a${i}<br>b${i}</span><span class="x">c${i}<br>d${i}</span></li>`).join("")}</ul>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/nested`, page, "text/html"));
    expect(source).toContain("an earlier element matches this too");
    expect(source).toContain("a <br> inside");
    await importDraft("listNested.ts", source);
  });

  test("a lines field whose selector carries its own TODO keeps the two comments apart, so the draft parses and type-checks (#168)", async () => {
    // An earlier p.x (inside div.d) matches first, so the lines element falls back to the child path, unverified.
    const page = `<ul class="l">${[1, 2].map((i) => `<li class="e"><div class="d"><p class="x">q${i}</p></div><p class="x">a${i}<br>b${i}<br>c${i}</p></li>`).join("")}</ul>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/nestedLines`, page, "text/html"));
    expect(source).toContain('{ css: "p.x" /* TODO: an earlier element matches this too: make it specific */, lines: true } /* TODO: if its first line is a label (not a value), drop it in the command */,');
    const op = await importDraft("listNestedLines.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, any[]> };
    expect(op.response.safeParse(picked.value).success).toBe(true);
  });

  // Every drafted selector picks, on the page it was drafted from, the element it was drafted from (review 2).
  const picks = async (file: string, page: string) => {
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/p`, page, "text/html"));
    const op = await importDraft(file, source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, any> };
    expect(picked.ok, source).toBe(true);
    return { source, value: picked.value };
  };

  test("a list in a plain ul gets a container no earlier ul matches (review 2)", async () => {
    const page = `<!doctype html><html><body><nav><ul><li><a href="/a">A</a></li><li><a href="/b">B</a></li></ul></nav>
<div><ul>${[1, 2, 3].map((i) => `<li class="it"><h3 class="t">T${i}</h3><time datetime="2026-01-0${i}">d</time><a href="/e/${i}">mere</a></li>`).join("")}</ul></div></body></html>`;
    const { value } = await picks("listIt.ts", page);
    const [list] = Object.values(value) as any[][];
    expect(list!.map((x) => x.t)).toEqual(["T1", "T2", "T3"]);
  });

  test("a plain selector that an earlier element in the item also matches is made specific (review 2)", async () => {
    const page = `<ul class="l">${[1, 2].map((i) => `<li class="it"><span class="icon"></span><span>Title ${i}</span><b class="x">y</b></li>`).join("")}</ul>`;
    const { value } = await picks("listIcons.ts", page);
    const [list] = Object.values(value) as any[][];
    expect(Object.values(list![1])).toContain("Title 2");
  });

  test("with no list, two subtrees' h2s draft two selectors that each pick their own (review 2)", async () => {
    const page = `<!doctype html><html><body><header><h2>Site</h2></header><main><h2>Event title</h2><p class="where">Her</p></main></body></html>`;
    const { value } = await picks("getDetail.ts", page);
    expect(Object.values(value)).toEqual(expect.arrayContaining(["Site", "Event title", "Her"]));
  });

  test("each matches every item, even when one item differs (an active class) (review 3)", async () => {
    const page = `<ul><li class="active"><a href="/">Home</a></li><li><a href="/b">B</a></li><li><a href="/c">C</a></li></ul>`;
    const { value } = await picks("listMenu.ts", page);
    const [list] = Object.values(value) as any[][];
    expect(list!.length).toBeGreaterThanOrEqual(2);
    expect(list!.map((x) => Object.values(x)).flat()).toEqual(expect.arrayContaining(["B", "C"]));
  });

  test("a field is never drafted with a position the collapsed outline cannot know (review 3)", () => {
    const page = `<main><p class="x">a</p><p class="x">b</p><p>c</p></main>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/ps`, page, "text/html"));
    expect(source).not.toContain("nth-of-type");
  });

  test("a page load the Capture did not mark html (an app's empty shell) drafts no html block (review 3)", () => {
    const shell = htmlCapture(`${ORIGIN}/app`, '<!doctype html><html><body><div id="root"></div></body></html>', "text/html");
    expect(shell.html).toBeUndefined();
    const { source } = draftOperation(shell);
    expect(source).not.toContain("html: {");
    expect(source).toContain("response: z.unknown()");
  });

  test("Drupal's /views/ajax: html.from returns the listing's HTML, not an earlier command's (review 4, #2)", async () => {
    const rows = Array.from({ length: 6 }, (_, i) => `<div class="views-row"><h3 class="t">T${i}</h3></div>`).join("");
    const commands = [
      { command: "settings", settings: { pager: 0 } },
      { command: "add_css", data: '<link rel="stylesheet" href="/a.css">' },
      { command: "insert", method: "replaceWith", data: `<div class="view-content">${rows}</div>` },
    ];
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/views/ajax`, JSON.stringify(commands), "application/json", "xhr"));
    const op = await importDraft("getViewsAjaxRows.ts", source);
    const picked = extractHtml(op.html!.from!(commands) as string, op.html!.fields) as { ok: boolean; value: Record<string, any[]> };
    expect(picked.ok, source).toBe(true);
    expect(Object.values(picked.value)[0]).toHaveLength(6);
  });

  test("rows with alternating classes draft an each that matches every row (review 4, #1)", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => `<div class="views-row views-row-${i + 1} views-row-${i % 2 ? "even" : "odd"}"><h3 class="t">T${i}</h3></div>`).join("");
    const { value } = await picks("listViewRows.ts", `<div class="view-content">${rows}</div>`);
    expect(Object.values(value)[0]).toHaveLength(12);
  });

  test("a fragment of table rows drafts verified selectors, with no TODO (review 4, #3)", () => {
    const rows = [1, 2].map((i) => `<tr class="row"><td class="name">N${i}</td><td class="price">${i}</td></tr>`).join("");
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/rows`, rows, "text/html", "xhr"));
    expect(source).toContain('"td.name"');
    expect(source).not.toContain("TODO");
  });

  test("the site's navigation does not win over the data list (review 4, #5)", async () => {
    const page = `<ul class="menu"><li><a href="/a">A</a></li><li><a href="/b">B</a></li></ul><ul class="events"><li class="event"><h2 class="title">E1</h2></li><li class="event"><h2 class="title">E2</h2></li></ul>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/events`, page, "text/html"));
    expect(source).toContain('each: "li.event"');
  });

  test("a list in a hidden element, a modal or a widget loses to the result cards, even with more values (#258)", () => {
    const cards = `<ul class="results">${[1, 2].map((i) => `<li class="card"><a class="title" href="/i/${i}">T${i}</a></li>`).join("")}</ul>`;
    const rich = (i: number) => `<li class="opt"><a class="o" href="/o/${i}">O${i}</a><h3 class="h">H</h3><p class="p">P</p><span class="s">S</span><time datetime="2026-01-0${i}">d</time></li>`;
    for (const [open, close] of [["<dialog>", "</dialog>"], ['<div class="bid-modal">', "</div>"], ["<div hidden>", "</div>"], ['<div aria-hidden="true">', "</div>"], ['<div class="loan-calculator">', "</div>"], ['<section class="promo-widget">', "</section>"]]) {
      const page = `<main>${open}<ul class="opts">${rich(1)}${rich(2)}</ul>${close}${cards}</main>`;
      expect(draftOperation(htmlCapture(`${ORIGIN}/search`, page, "text/html")).source, open).toContain('each: "li.card"');
    }
  });

  test("an item that holds a repeated box outranks the box, and the draft names the box (#258)", () => {
    const box = (i: number) => `<div class="info-box"><span class="k">K${i}</span><span class="v">V${i}</span><time datetime="2026-01-01">d</time></div>`;
    const page = `<div class="grid">${[1, 2].map((i) => `<article class="card"><h3 class="title">T${i}</h3>${box(1)}${box(2)}</article>`).join("")}</div>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/grid`, page, "text/html"));
    expect(source).toContain('each: "article.card"');
    expect(source).toContain("div.info-box repeats inside each item, so its values are not drafted");
  });

  test("an item with a link outranks a list with more values and none, and the draft names the other list (#258)", () => {
    const facts = `<ul class="facts">${[1, 2].map(() => `<li class="fact"><h4 class="k">K</h4><span class="v">V</span><em class="u">U</em><time datetime="2026-01-01">d</time></li>`).join("")}</ul>`;
    const cards = `<div class="results">${[1, 2].map((i) => `<div class="card"><a class="title" href="/i/${i}">T${i}</a></div>`).join("")}</div>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/find`, `<main>${facts}${cards}</main>`, "text/html"));
    expect(source).toContain('each: "div.card"');
    expect(source).toContain('Other repeated elements that could be the list (run the command and compare with what the user saw): each "li.fact" in "ul.facts"');
  });

  test("items that hold the links stay the list when a group around them repeats (#258)", () => {
    const page = `<main>${[1, 2].map((d) => `<section class="day"><h2 class="date">D${d}</h2><ul class="events">${[1, 2].map((i) => `<li class="event"><a class="title" href="/e/${d}${i}">E</a><span class="where">W</span></li>`).join("")}</ul></section>`).join("")}</main>`;
    expect(draftOperation(htmlCapture(`${ORIGIN}/days`, page, "text/html")).source).toContain('each: "li.event"');
  });

  test("a <body> class naming the header does not make every list chrome (#125)", () => {
    const head = `<header class="site"><div class="row">${Array.from({ length: 4 }, (_, i) => `<div><a href="/${i}" title="t">M${i}</a><a href="/x${i}" title="t">N</a><span>s</span><b>b</b></div>`).join("")}</div></header>`;
    const events = [1, 2, 3].map((i) => `<article class="event"><h2 class="title">E${i}</h2></article>`).join("");
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/events`, `<!doctype html><html><body class="header-width-full">${head}<main>${events}</main></body></html>`, "text/html"));
    expect(source).toContain('each: "article.event"');
  });

  test("HTML inside JSON drafts from the richest HTML string, not the first (review 2)", () => {
    const rows = Array.from({ length: 8 }, (_, i) => `<li class="r"><h3>T${i}</h3></li>`).join("");
    const body = { messages: '<div class="msg">ok</div>', content: `<ul class="results">${rows}</ul>` };
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/search`, JSON.stringify(body), "application/json", "xhr"));
    expect(source).toContain("from: (body: any) => body?.content");
  });

  test("HTML inside JSON drafts html.extra from the single values beside the HTML (#266)", async () => {
    const rows = Array.from({ length: 8 }, (_, i) => `<li class="r"><h3>T${i}</h3></li>`).join("");
    const data = `<ul class="results">${rows}</ul>`;
    const body = { data, total: 8, total_pages: 1, filters: { a: 1 }, messages: '<div class="msg">ok</div>' };
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/extra`, JSON.stringify(body), "application/json", "xhr"));
    expect(source).toContain("extra: (body: any) => ({ total: body?.total, total_pages: body?.total_pages }),");
    expect(source).toContain("total: z.number()");
    expect(source).not.toContain("body?.filters");
    expect(source).not.toContain("body?.messages");
    const op = await importDraft("getExtra.ts", source);
    const picked = extractHtml(op.html!.from!(body) as string, op.html!.fields) as { ok: true; value: Record<string, unknown> };
    expect(picked.ok).toBe(true);
    expect(op.response.safeParse({ ...picked.value, ...op.html!.extra!(body) }).success, source).toBe(true);

    const nested = { view: { rendered: data, count: 3 } };
    expect(draftOperation(htmlCapture(`${ORIGIN}/nestedExtra`, JSON.stringify(nested), "application/json", "xhr")).source).toContain("extra: (body: any) => ({ count: body?.view?.count }),");

    const commands = [{ command: "insert", data, count: 3 }];
    expect(draftOperation(htmlCapture(`${ORIGIN}/commands`, JSON.stringify(commands), "application/json", "xhr")).source).not.toContain("extra:");
  });

  test("html.from for a JSON answer that is one HTML string, and for keys that are no identifiers (review)", () => {
    expect(fromSource("")).toBe("(body: any) => body");
    expect(fromSource("content-html")).toBe('(body: any) => body?.["content-html"]');
    expect(fromSource("data.view.rendered")).toBe("(body: any) => body?.data?.view?.rendered");
    expect(fromSource("[].data-html")).toBe('(body: any) => (Array.isArray(body) ? body : []).map((item: any) => item?.["data-html"]).filter((s: unknown): s is string => typeof s === "string").sort((a: string, b: string) => b.length - a.length)[0]');
    expect(fromSource("{}.html")).toContain("TODO");
  });

  test("a page with no repeated element drafts a field per element with text, and inline JSON as json: true (#102)", async () => {
    const page = `<html><head><script type="application/ld+json">{"name":"n","price":1}</script></head><body><article class="event"><h1 class="name">x</h1><p class="where">y</p></article></body></html>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/event/:id`, page, "text/html"));
    expect(source).toContain('json: true');
    const op = await importDraft("getEvent.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, unknown> };
    expect(picked.ok).toBe(true);
    expect(op.response.safeParse(picked.value).success).toBe(true);
    expect(Object.values(picked.value)).toEqual(expect.arrayContaining([{ name: "n", price: 1 }, "x", "y"]));
  });

  // A CMS plugin's data in an inline script, among other code (#112).
  const scriptsPage = (body: string, ...scripts: string[]) => `<!doctype html><html><body>${body}${scripts.map((s) => `<script>${s}</script>`).join("")}</body></html>`;
  const LIST = '<ul class="l"><li class="e"><h3 class="t">A</h3></li><li class="e"><h3 class="t">B</h3></li></ul>';
  const EVENTS_JSON = [{ title: "Koncert", start: "2026-12-01" }, { title: "Foredrag", start: "2026-12-02" }];

  test("a variable whose JSON literal holds a list drafts as a jsVar field under its own name, beside the page's list (#112)", async () => {
    const page = scriptsPage(LIST, `const locale = "da"; let recurringEvents = ${JSON.stringify(EVENTS_JSON)}; render(recurringEvents);`);
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/calendar`, page, "text/html"));
    expect(source).toContain('recurringEvents: { css: "script", jsVar: "recurringEvents" },');
    expect(source).toContain('each: "li.e"');
    const op = await importDraft("listCalendar.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, unknown> };
    expect(picked.ok).toBe(true);
    expect(op.response.safeParse(picked.value).success).toBe(true);
    expect(picked.value.recurringEvents).toEqual(EVENTS_JSON);
  });

  test("with no list on the page, a list-holding variable is still drafted, never camel-cased (#112)", async () => {
    const page = scriptsPage('<article><h1 class="name">x</h1></article>', 'window.__STATE__ = {"events":[{"t":"x"}]};');
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/state`, page, "text/html"));
    expect(source).toContain('__STATE__: { css: "script", jsVar: "__STATE__" },');
    const op = await importDraft("getState.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, unknown> };
    expect(op.response.safeParse(picked.value).success).toBe(true);
    expect(picked.value.__STATE__).toEqual({ events: [{ t: "x" }] });
  });

  test("a variable that holds no list is named in a comment, not drafted; a script's own attributes are no field (#112)", async () => {
    const page = `<!doctype html><html><body><h1 class="name">x</h1><script>var wpcf7 = {"api":{"root":"/"}}; var dataLayer = [];</script><script data-cfasync="false">var x = [1]</script></body></html>`;
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/config`, page, "text/html"));
    expect(source).not.toContain('jsVar: "wpcf7"');
    expect(source).not.toContain('jsVar: "dataLayer"');
    expect(source).toMatch(/\/\/ .*wpcf7, dataLayer/);
    expect(source).toContain('x: { css: "script", jsVar: "x" },');
    expect(source).not.toMatch(/cfasync|scriptCfasync/i);
    const op = await importDraft("getConfig.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, unknown> };
    expect(op.response.safeParse(picked.value).success).toBe(true);
  });

  test("a JSON.parse payload that holds a list drafts as a jsVar field; single values are named in their own comment, never drafted (#256)", async () => {
    const page = scriptsPage(LIST, `window.__data = JSON.parse(${JSON.stringify(JSON.stringify(EVENTS_JSON))}); window.objectsInList = 83; var label = "x";`);
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/payload`, page, "text/html"));
    expect(source).toContain('__data: { css: "script", jsVar: "__data" },');
    expect(source).not.toContain('jsVar: "objectsInList"');
    expect(source).toMatch(/\/\/ Script variables holding one value.*objectsInList, label/);
    const op = await importDraft("getPayload.ts", source);
    const picked = extractHtml(page, op.html!.fields) as { ok: true; value: Record<string, unknown> };
    expect(picked.ok).toBe(true);
    expect(op.response.safeParse(picked.value).success).toBe(true);
    expect(picked.value.__data).toEqual(EVENTS_JSON);
  });

  test("more than 20 single values: the comment names 20 and how many more (#256)", () => {
    const vars = Array.from({ length: 25 }, (_, i) => `var v${i} = ${i};`).join(" ");
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/many`, scriptsPage(LIST, vars), "text/html"));
    expect(source).toContain("v19, and 5 more (jsVars in the shape file).");
    expect(source).not.toContain("v20,");
  });

  test("a name more than one script assigns drafts a TODO to narrow css to the one that holds the data (#112)", async () => {
    const page = scriptsPage(LIST, 'var data = {"a":[1]};', 'var data = {"b":[2]};');
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/twice`, page, "text/html"));
    expect(source).toContain('data: { css: "script" /* TODO: more than one script assigns data');
    await importDraft("listTwice.ts", source);
  });

  test("a variable whose first assignment in a script is no JSON is never drafted as one the runtime can read (#112)", async () => {
    // Init code assigns the name a JavaScript literal before the CMS plugin's JSON one, in the same script.
    const one = scriptsPage(LIST, 'function init(){ const data = {el: "#cal"}; } var data = [{"title":"a"}];');
    const { source: oneSource } = draftOperation(htmlCapture(`${ORIGIN}/one`, one, "text/html"));
    expect(oneSource).not.toContain('jsVar: "data"');
    const oneOp = await importDraft("listOne.ts", oneSource);
    const onePicked = extractHtml(one, oneOp.html!.fields) as { ok: true; value: Record<string, unknown> };
    expect(onePicked.ok).toBe(true);
    expect(oneOp.response.safeParse(onePicked.value).success).toBe(true);
    // In an earlier script: drafted with the TODO to narrow css, and narrowed it reads the data.
    const two = `<!doctype html><html><body>${LIST}<script>function init(){ const events = {el: "#cal"}; }</script><script id="cal-js-extra">var events = ${JSON.stringify(EVENTS_JSON)};</script></body></html>`;
    const { source: twoSource } = draftOperation(htmlCapture(`${ORIGIN}/two`, two, "text/html"));
    expect(twoSource).toContain('events: { css: "script" /* TODO: more than one script assigns events');
    const twoOp = await importDraft("listTwo.ts", twoSource.replace('css: "script" /* TODO', 'css: "script#cal-js-extra" /* TODO'));
    const twoPicked = extractHtml(two, twoOp.html!.fields) as { ok: true; value: Record<string, unknown> };
    expect(twoPicked.ok).toBe(true);
    expect(twoOp.response.safeParse(twoPicked.value).success).toBe(true);
    expect(twoPicked.value.events).toEqual(EVENTS_JSON);
  });

  test("a JSON answer that carries HTML drafts html.from for that place, which finds it (#102)", async () => {
    const commands = [{ command: "settings", settings: {} }, { command: "insert", data: EVENTS.replace(/^[\s\S]*<main/, "<main").replace(/<\/body>[\s\S]*$/, "") }];
    const { source } = draftOperation(htmlCapture(`${ORIGIN}/views/ajax`, JSON.stringify(commands), "application/json", "xhr"));
    expect(source).toContain("carries HTML at [].data");
    const op = await importDraft("getViewsAjax.ts", source);
    const html = op.html!.from!(commands);
    expect(typeof html).toBe("string");
    const picked = extractHtml(html as string, op.html!.fields) as { ok: true; value: Record<string, unknown> };
    expect(op.response.safeParse(picked.value).success).toBe(true);
  });

  // Every draft a test above wrote (#168): a hand-kept list missed some, which were then only transpiled on import.
  test("drafts type-check against the runtime's Operation type", () => {
    const operations = join(work, "cli", "src", "operations");
    const drafts = readdirSync(operations).filter((f) => f.endsWith(".ts"));
    expect(drafts).toEqual(expect.arrayContaining(["listNested.ts", "listNestedLines.ts"]));
    const tsc = Bun.spawnSync(
      [process.execPath, "x", "tsc", "--noEmit", "--strict", "--skipLibCheck", "--target", "esnext", "--module", "esnext",
        "--moduleResolution", "bundler", "--types", "bun", ...drafts.map((f) => join(operations, f))],
      { cwd: GENERATOR_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(tsc.stdout.toString() + tsc.stderr.toString()).toBe("");
    expect(tsc.exitCode).toBe(0);
  }, 60_000);

  test("a persisted query (hash only) says its effect is unknown", async () => {
    const [apq] = capture([{ req: { url: `${ORIGIN}/graphql`, method: "POST", postData: json({ operationName: "getPlan", extensions: { persistedQuery: { sha256Hash: "ab" } } }) }, aborted: true }]);
    expect(apq!.effectUnknown).toBe(true);
    const { source } = draftOperation(apq!);
    expect(source).toContain("nothing in the Capture says whether it writes");
    expect(source).toContain("write the query text here");
    expect(source).not.toContain("trigger(page)");
  });

  test("#250: a persisted query that answered drafts a query rebuilt from the response shape's field paths, says so, and compiles", async () => {
    const [apq] = capture([
      {
        req: { url: `${ORIGIN}/graphql`, method: "POST", postData: json({ operationName: "getAccount", variables: { customerId: "C-1" }, extensions: { persistedQuery: { sha256Hash: "ab" } } }) },
        body: { data: { getAccount: { ...accountBody.data.getAccount, owner: [{ __typename: "Person", name: "x" }, null, { __typename: "Company", vat: "1" }] } } },
      },
    ]);
    const { source } = draftOperation(apq!);
    expect(source).toContain("rebuilt from the response shape");
    expect(source).toContain("$customerId");
    expect(source).toContain("reference/contracts.md, Persisted queries");
    // Every field path the answer had, nested as it was; a key no GraphQL name can be (kebab-key) left out; a nullable list's objects merged.
    // A field seen only as null gets a TODO, and so do merged objects whose __typename may differ (a union wants inline fragments).
    expect(source).toContain(
      "  graphql: `query getAccount {\n  getAccount {\n    id\n    name\n    plan {\n      price\n      currency\n    }\n    tags\n    endsAt # TODO: seen only as null or []: an object field needs its subfields\n    lines {\n      msisdn\n      roaming\n    }\n    owner {\n      # TODO: only some of these objects have some fields: if their __typename differs, select those in inline fragments (... on <Type> { <field> })\n      __typename\n      name\n      vat\n    }\n  }\n}`,",
    );
    expect(source).not.toContain("write the query text here");
    const op = await importDraft("getAccountPersisted.ts", source);
    expect(op.graphql).toStartWith("query getAccount {");
    expect(op.graphql).not.toContain("kebab-key");
  });

  test("#250: a rebuilt query keeps the subfields of a nullable list of nullable objects that another answer had as null; a field seen only as [] gets a TODO", () => {
    const persisted = (owner: unknown) => ({
      req: { url: `${ORIGIN}/graphql`, method: "POST", postData: json({ operationName: "getOwner", variables: {}, extensions: { persistedQuery: { sha256Hash: "ab" } } }) },
      body: { data: { getOwner: { owner, items: [] } } },
    });
    const [apq] = capture([persisted(null), persisted([{ a: 1 }, null])]);
    const { source } = draftOperation(apq!);
    expect(source).toContain("  graphql: `query getOwner {\n  getOwner {\n    owner {\n      a\n    }\n    items # TODO: seen only as null or []: an object field needs its subfields\n  }\n}`,");
  });

  test("a :name+ path param drafts a string variable that takes segments joined by /, and a file named after it (#312)", () => {
    const [op] = capture([{ req: { url: `${ORIGIN}/api/tree/1001` }, body: { items: [] } }]);
    const plus = { ...op!, path: "/api/tree/:path+", operation: "GET /api/tree/:path+" };
    expect(draftOperation(plus).source).toContain('path: z.string() /* one or more path segments joined by "/" (:path+ in rest.path) */,');
    expect(operationFileName("GET /:path+/")).toBe("getPath");
    expect(operationFileName("GET /api/tree/:path+")).toBe("getTree");
    expect(namePathParams("/shop/:path+/")).toEqual({ path: "/shop/:path+/", params: ["path"] });
  });

  test("names: GraphQL passes through, REST files are verb + noun", () => {
    expect(operationFileName("getAccount")).toBe("getAccount");
    for (const [name, file] of [
      ["GET /api/invoices/:id", "getInvoice"],
      ["GET /api/invoices", "listInvoices"],
      ["GET /api/v2/me", "getMe"],
      ["GET /api/account", "getAccount"],
      ["POST /api/notes", "createNote"],
      ["PATCH /api/customers/:id/invoices/:id", "updateInvoice"],
      ["PUT /api/user/settings", "updateSetting"],
      ["DELETE /api/subscriptions/:id", "deleteSubscription"],
      ["GET /api/categories", "listCategories"],
      ["GET /", "getRoot"],
      ["GET /api/search/LISTING_KIND_A", "getSearch"],
      ["GET /api/ITEMS", "listItems"],
      ["GET /api/LISTING_KIND_A", "getListingKindA"],
    ]) {
      expect(operationFileName(name!), name).toBe(file!);
    }
    // A segment of punctuation only names nothing (#270).
    expect(operationFileName("POST /1/indexes/*/queries")).toBe("createQuery");
    expect(operationFileName("GET /api/search/*")).toBe("getSearch");
    expect(namePathParams("/1/indexes/*/queries")).toEqual({ path: "/1/indexes/*/queries", params: [] });
    expect(operationFileName("POST /api/search", "read")).toBe("getSearch");
    expect(operationFileName("POST /api/listings", "read")).toBe("listListings");
    expect(operationFileName("POST /api/search")).toBe("createSearch");
    expect(namePathParams("/a/:id/b/:id/c")).toEqual({ path: "/a/:id/b/:id2/c", params: ["id", "id2"] });
    // A Next.js data path ends in `:id.json` (#251): the param is `id`, `.json` stays after it.
    expect(namePathParams("/_next/data/:id/en-US/:id.json")).toEqual({ path: "/_next/data/:id/en-US/:id2.json", params: ["id", "id2"] });
  });
});

describe("draft-contract.ts", () => {
  function run(...args: string[]) {
    const proc = Bun.spawnSync([process.execPath, TOOL, ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: proc.exitCode, out: JSON.parse(proc.stdout.toString()) };
  }

  test("a REST shape on another host of the site's domain drafts rest.host, and rest.sends from what the page sent there (#263)", () => {
    const skill = join(work, "apihost");
    const dir = join(skill, "captures", "item-show");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(skill, "cli", "src"), { recursive: true });
    writeFileSync(join(skill, "cli", "src", "site.ts"), 'export default { origin: "https://www.shop.example", auth: "none", headers: { "x-requested-with": "XMLHttpRequest" } };\n');
    const api = "https://api.shop.example/api/items/123456";
    const shape = (url: string, headers: Record<string, string> = {}) => capture([{ req: { url, headers }, body: { id: "x" } }])[0]!;
    const shapes = {
      a: shape(api, { authorization: "Bearer t", "x-requested-with": "XMLHttpRequest" }),
      b: shape(api),
      c: shape(`${ORIGIN}/api/items/123456`),
    };
    const sources: Record<string, string> = {};
    for (const [name, value] of Object.entries(shapes)) {
      const file = join(dir, `${name}.shape.json`);
      writeFileSync(file, JSON.stringify(value));
      const r = run(file);
      expect(r.code).toBe(0);
      sources[name] = r.out.source;
    }
    expect(sources.a).toContain('host: "api.shop.example"');
    expect(sources.a).toContain('sends: { authorization: true, siteHeaders: ["x-requested-with"] }');
    expect(sources.b).toContain('host: "api.shop.example"');
    expect(sources.b).not.toContain("sends:");
    expect(sources.c).not.toContain('host: "');
    expect(draftOperation(shapes.a).source).not.toContain('host: "');
  }, 30_000);

  test("a rest.host draft sends only the site.headers the page sent that host with the same value, never origin, referer or sec-fetch-*, and the cookie only when the page sent one (#263, review)", () => {
    const skill = join(work, "apihost-values");
    const dir = join(skill, "captures", "item-show");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(skill, "cli", "src"), { recursive: true });
    writeFileSync(join(skill, "cli", "src", "site.ts"), 'export default { origin: "https://www.shop.example", auth: "none", headers: { "x-requested-with": "XMLHttpRequest", accept: "application/json", "accept-language": "en", "sec-fetch-site": "same-origin", referer: "https://www.shop.example/" } };\n');
    const shape = capture([{ req: { url: "https://api.shop.example/api/items/123456", headers: { "x-requested-with": "XMLHttpRequest", accept: "text/plain", "accept-language": "en", "sec-fetch-site": "same-site", referer: "https://www.shop.example/", cookie: "a=b" } }, body: { id: "x" } }])[0]!;
    const file = join(dir, "a.shape.json");
    writeFileSync(file, JSON.stringify(shape));
    const r = run(file);
    expect(r.code).toBe(0);
    // accept differs from the value the shape keeps; accept-language has none kept (null); sec-fetch-site and referer are origin-only.
    expect(r.out.source).toContain('sends: { cookie: true, siteHeaders: ["accept-language", "x-requested-with"] }');
  }, 30_000);

  test("draft-contract fails a REST shape when the skill's site.ts does not import or names no origin, instead of drafting it for the origin (#263, review)", () => {
    const skill = join(work, "apihost-broken");
    const dir = join(skill, "captures", "item-show");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(skill, "cli", "src"), { recursive: true });
    const site = join(skill, "cli", "src", "site.ts");
    const broken = 'import "./not-installed";\nexport default { origin: "https://www.shop.example", auth: "none" };\n';
    const file = join(dir, "a.shape.json");
    writeFileSync(file, JSON.stringify(capture([{ req: { url: "https://api.shop.example/api/items/123456" }, body: { id: "x" } }])[0]));
    writeFileSync(site, broken);
    const unimported = run(file);
    expect(unimported.code).toBe(1);
    expect(unimported.out.error.message).toContain("could not import");
    expect(unimported.out.error.message).toContain("rest.host");
    writeFileSync(site, 'export default { origin: "__ORIGIN__", auth: "none" };\n');
    const unfilled = run(file);
    expect(unfilled.code).toBe(1);
    expect(unfilled.out.error.message).toContain("origin must be an http(s) URL");
    // GraphQL goes to the origin only, so its draft never reads site.ts.
    writeFileSync(site, broken);
    const graphql = join(dir, "b.shape.json");
    writeFileSync(graphql, JSON.stringify(graphqlOp));
    expect(run(graphql).code).toBe(0);
  }, 30_000);

  test("prints JSON with the source, or writes it with --out", () => {
    const dir = join(work, "captures", "account-show");
    mkdirSync(dir, { recursive: true });
    const shapeFile = join(dir, "getAccount.shape.json");
    writeFileSync(shapeFile, JSON.stringify(graphqlOp));
    const printed = run(shapeFile, "--name", "getAccount");
    expect(printed.code).toBe(0);
    expect(printed.out.operation).toBe("getAccount");
    expect(printed.out.file).toBe("src/operations/getAccount.ts");
    expect(printed.out.source).toStartWith("// From captures/account-show/getAccount.shape.json");

    const out = join(work, "written.ts");
    const written = run(shapeFile, "--out", out).out;
    expect(written.written).toBe(out);
    expect(written.file).toBe(out);
    expect(readFileSync(out, "utf8")).toBe(printed.out.source);
    const again = run(shapeFile, "--out", out);
    expect(again.code).toBe(1);
    expect(again.out.error.message).toContain("refusing to overwrite");
  }, 30_000);

  test("REST: --name is refused (the name is METHOD /path), and the suggested file is verb + noun", () => {
    const dir = join(work, "captures", "invoice-show");
    mkdirSync(dir, { recursive: true });
    const [invoice] = capture([{ req: { url: `${ORIGIN}/api/invoices/INV-2024-0287` }, body: { id: "x", dueDate: "2024-01-01" } }]);
    const shapeFile = join(dir, "GET-api-invoices-id.shape.json");
    writeFileSync(shapeFile, JSON.stringify(invoice));
    const named = run(shapeFile, "--name", "getInvoice");
    expect(named.code).toBe(1);
    expect(named.out.error.message).toContain('a REST Operation\'s name is "GET /api/invoices/:id"');
    expect(named.out.error.message).toContain("operations/getInvoice.ts");
    const printed = run(shapeFile);
    expect(printed.out).toMatchObject({ operation: "GET /api/invoices/:id", file: "src/operations/getInvoice.ts" });
    // A repeated param: the refusal names the drafted name, with its renamed params (cold read).
    const [lines] = capture([{ req: { url: `${ORIGIN}/api/invoices/1001/lines/2002` }, body: { id: "x" } }]);
    const linesFile = join(dir, "GET-api-invoices-id-lines-id.shape.json");
    writeFileSync(linesFile, JSON.stringify(lines));
    expect(run(linesFile, "--name", "getLine").out.error.message).toContain('a REST Operation\'s name is "GET /api/invoices/:id/lines/:id2"');
    expect(run(linesFile).out.operation).toBe("GET /api/invoices/:id/lines/:id2");
  }, 30_000);

  test("a POST --allow-read let through is suggested a read's file name, also in the --name refusal (#259)", () => {
    const dir = join(work, "captures", "search");
    mkdirSync(dir, { recursive: true });
    const [search] = capture([{ req: { url: `${ORIGIN}/api/search`, method: "POST", headers: { "content-type": "application/json" }, postData: json({ q: "x" }) }, body: { total: 1 } }], { allowRead: ["/api/search"] });
    const shapeFile = join(dir, "POST-api-search.shape.json");
    writeFileSync(shapeFile, JSON.stringify(search));
    expect(run(shapeFile).out).toMatchObject({ operation: "POST /api/search", file: "src/operations/getSearch.ts" });
    expect(run(shapeFile, "--name", "x").out.error.message).toContain("operations/getSearch.ts");
  }, 30_000);

  test("an ordinary write in another Capture outweighs --allow-read, also in the --name refusal (#259)", () => {
    const req = { url: `${ORIGIN}/api/search`, method: "POST", headers: { "content-type": "application/json" }, postData: json({ q: "x" }) };
    const [allowed] = capture([{ req, body: { total: 1 } }], { allowRead: ["/api/search"] });
    const [plain] = capture([{ req, aborted: true }]);
    const files = [["mixed-a", allowed], ["mixed-b", plain]].map(([task, shape]) => {
      const dir = join(work, "mixed", "captures", task as string);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "POST-api-search.shape.json"), JSON.stringify(shape));
      return join(dir, "POST-api-search.shape.json");
    });
    expect(run(files[0]!).out).toMatchObject({ file: "src/operations/createSearch.ts", source: expect.stringContaining('effect: "write"') });
    expect(run(files[0]!, "--name", "x").out.error.message).toContain("operations/createSearch.ts");
  }, 30_000);

  test("the same Operation in the skill's other Captures is merged in, so nullability shows", () => {
    const [seenNull] = capture([{ req: { url: `${ORIGIN}/api/invoices/1001` }, body: { id: "x", dueDate: null, pdfUrl: null } }]);
    const [seenString] = capture([{ req: { url: `${ORIGIN}/api/invoices/1002` }, body: { id: "y", dueDate: "2024-01-01", pdfUrl: null } }]);
    for (const [task, op] of [["merge-a", seenNull], ["merge-b", seenString]] as const) {
      mkdirSync(join(work, "merge", "captures", task), { recursive: true });
      writeFileSync(join(work, "merge", "captures", task, "GET-api-invoices-id.shape.json"), JSON.stringify(op));
    }
    const r = run(join(work, "merge", "captures", "merge-a", "GET-api-invoices-id.shape.json"));
    expect(r.code).toBe(0);
    expect(r.out.mergedFrom).toEqual(["captures/merge-b/GET-api-invoices-id.shape.json"]);
    expect(r.out.source).toContain('dueDate: z.string() /* ISO date string */.nullable()');
    expect(r.out.source).toContain("pdfUrl: z.unknown().nullable() /* TODO");
    expect(r.out.source).toStartWith("// From captures/merge-a/GET-api-invoices-id.shape.json + captures/merge-b/");

    // A sibling shape file that cannot be read is skipped, not fatal.
    mkdirSync(join(work, "merge", "captures", "merge-c", "GET-api-invoices-id.shape.json"), { recursive: true });
    const skipped = run(join(work, "merge", "captures", "merge-a", "GET-api-invoices-id.shape.json"));
    expect(skipped.code).toBe(0);
    expect(skipped.out.mergedFrom).toEqual(["captures/merge-b/GET-api-invoices-id.shape.json"]);
  }, 30_000);

  test("the explore Capture is never merged in: after a fix re-captures a Task, its old shapes would come back (#84)", () => {
    const [current] = capture([{ req: { url: `${ORIGIN}/api/invoices/1001` }, body: { id: "x", total: 12 } }]);
    const [stale] = capture([{ req: { url: `${ORIGIN}/api/invoices/1002` }, body: { id: "y", total: "12.00" } }]);
    for (const [task, op] of [["invoice-show", current], ["explore", stale]] as const) {
      mkdirSync(join(work, "explored", "captures", task), { recursive: true });
      writeFileSync(join(work, "explored", "captures", task, "GET-api-invoices-id.shape.json"), JSON.stringify(op));
    }
    const r = run(join(work, "explored", "captures", "invoice-show", "GET-api-invoices-id.shape.json"));
    expect(r.code).toBe(0);
    expect(r.out.mergedFrom).toBeUndefined();
    expect(r.out.source).toContain("total: z.number()");
    expect(r.out.source).not.toContain("z.union");
    // Drafting from the explore Capture itself still merges the Tasks' Captures in.
    const fromExplore = run(join(work, "explored", "captures", "explore", "GET-api-invoices-id.shape.json"));
    expect(fromExplore.out.mergedFrom).toEqual(["captures/invoice-show/GET-api-invoices-id.shape.json"]);
  }, 30_000);

  test("a shape file of a Capture marked scriptFailed is refused, and never merged into another Task's draft (#281)", () => {
    const [current] = capture([{ req: { url: `${ORIGIN}/api/invoices/1001` }, body: { id: "x", total: 12 } }]);
    const [partial] = capture([{ req: { url: `${ORIGIN}/api/invoices/1002` }, body: { id: "y", total: "12.00" } }]);
    for (const [task, op] of [["invoice-show", current], ["invoice-list", partial]] as const) {
      mkdirSync(join(work, "failed", "captures", task), { recursive: true });
      writeFileSync(join(work, "failed", "captures", task, "GET-api-invoices-id.shape.json"), JSON.stringify(op));
    }
    writeFileSync(join(work, "failed", "captures", "invoice-list", "index.json"), JSON.stringify({ scriptFailed: true, operations: [] }));
    const refused = run(join(work, "failed", "captures", "invoice-list", "GET-api-invoices-id.shape.json"));
    expect(refused.code).toBe(1);
    expect(refused.out.error.message).toContain("this Capture's --script failed (its index.json says scriptFailed): capture the Task again first");
    const other = run(join(work, "failed", "captures", "invoice-show", "GET-api-invoices-id.shape.json"));
    expect(other.code).toBe(0);
    expect(other.out.mergedFrom).toBeUndefined();
    expect(other.out.source).not.toContain("z.union");
  }, 30_000);

  test("one call seen at several path depths drafts as one :path+ Contract; a depth whose answer differs is only named (#312)", async () => {
    const list = { items: [{ name: "x" }], total: 1 };
    const plant = (task: string, path: string, body: unknown, file: string) => {
      const [op] = capture([{ req: { url: `${ORIGIN}${path}` }, body }]);
      const dir = join(work, "depths", "captures", task);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${file}.shape.json`), JSON.stringify(op));
      return join(dir, `${file}.shape.json`);
    };
    const first = plant("tree-a", "/api/tree/1001", list, "GET-api-tree-id");
    plant("tree-a", "/api/tree/1001/2002", list, "GET-api-tree-id-id");
    plant("tree-b", "/api/tree/1001/2002/3003", list, "GET-api-tree-id-id-id");
    plant("tree-c", "/api/tree/1001/2002/3003/4004", { id: "x", price: 1 }, "GET-api-tree-id-id-id-id");
    plant("tree-c", "/api/tree/1001/children", list, "GET-api-tree-id-children");
    const r = run(first);
    expect(r.code).toBe(0);
    expect(r.out.operation).toBe("GET /api/tree/:path+");
    expect(r.out.file).toBe("src/operations/getTree.ts");
    expect(r.out.depths).toEqual(["GET /api/tree/:id", "GET /api/tree/:id/:id", "GET /api/tree/:id/:id/:id"]);
    expect(r.out.mergedFrom).toEqual(["captures/tree-a/GET-api-tree-id-id.shape.json", "captures/tree-b/GET-api-tree-id-id-id.shape.json"]);
    expect(r.out.source).toContain('path: "/api/tree/:path+"');
    expect(r.out.source).toContain("Seen at 3 depths and folded into one Contract with :path+");
    expect(r.out.source).toContain("Also seen at other depths, with a different answer or trailing slash, so not folded in: GET /api/tree/:id/:id/:id/:id (captures/tree-c/GET-api-tree-id-id-id-id.shape.json)");
    expect(r.out.source).not.toContain("children");
    const op = await importDraft("getTree.ts", r.out.source);
    expect(op.variables.safeParse({ path: "a/b" }).success).toBe(true);
    expect(buildRequest(op as any, { path: "a/b" }, { origin: ORIGIN, headers: {} }).url).toBe(`${ORIGIN}/api/tree/a/b`);
  }, 30_000);

  test("depths fold page loads with page loads and calls with calls, never one into the other, nor a failed Capture; a folded call is named apart, and so is each call depth in depths and the comment (#312, #271, review)", () => {
    const list = { items: [{ name: "x" }], total: 1 };
    const plant = (task: string, path: string, resourceType: string, file: string) => {
      const r = new CaptureRecorder({ origin: ORIGIN });
      const plan = r.plan({ method: "GET", url: `${ORIGIN}${path}`, headers: {}, postData: null, resourceType })!;
      r.record(plan, { response: { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(list)) } });
      const dir = join(work, "depths-xhr", "captures", task);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${file}.shape.json`), JSON.stringify(r.operations()[0]));
      return join(dir, `${file}.shape.json`);
    };
    const page = plant("tree-a", "/api/tree/1001", "document", "GET-api-tree-id");
    plant("tree-a", "/api/tree/1001", "fetch", "GET-api-tree-id-xhr");
    const call = plant("tree-b", "/api/tree/1001/2002", "fetch", "GET-api-tree-id-id");
    plant("tree-c", "/api/tree/1001/2002/3003", "document", "GET-api-tree-id-id-id");
    plant("tree-d", "/api/tree/1001/2002/3003/4004", "fetch", "GET-api-tree-id-id-id-id");
    writeFileSync(join(work, "depths-xhr", "captures", "tree-d", "index.json"), JSON.stringify({ scriptFailed: true, operations: [] }));
    const calls = run(call);
    expect(calls.code).toBe(0);
    expect(calls.out.operation).toBe("GET /api/tree/:path+ (xhr)");
    expect(calls.out.file).toBe("src/operations/getTreeFragment.ts");
    expect(calls.out.depths).toEqual(["GET /api/tree/:id (xhr)", "GET /api/tree/:id/:id"]);
    expect(calls.out.source).toContain(": GET /api/tree/:id (xhr) (captures/tree-a/GET-api-tree-id-xhr.shape.json), GET /api/tree/:id/:id (captures/tree-b/GET-api-tree-id-id.shape.json).");
    expect(calls.out.mergedFrom).toEqual(["captures/tree-a/GET-api-tree-id-xhr.shape.json"]);
    expect(calls.out.source).not.toContain("Also seen at other depths");
    const pages = run(page);
    expect(pages.code).toBe(0);
    expect(pages.out.operation).toBe("GET /api/tree/:path+");
    expect(pages.out.depths).toEqual(["GET /api/tree/:id", "GET /api/tree/:id/:id/:id"]);
    expect(pages.out.mergedFrom).toEqual(["captures/tree-c/GET-api-tree-id-id-id.shape.json"]);
    expect(pages.out.source).not.toContain("Also seen at other depths");
  }, 30_000);

  test("a folded call is named apart whenever a page load sits at any depth under its prefix, so the two never fold to one name; a page load only in explore or a failed Capture does not count (#312 review, #271)", () => {
    const list = { items: [{ name: "x" }], total: 1 };
    const plant = (skill: string, task: string, path: string, resourceType: string, file: string) => {
      const r = new CaptureRecorder({ origin: ORIGIN });
      const plan = r.plan({ method: "GET", url: `${ORIGIN}${path}`, headers: {}, postData: null, resourceType })!;
      r.record(plan, { response: { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(list)) } });
      const dir = join(work, skill, "captures", task);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${file}.shape.json`), JSON.stringify(r.operations()[0]));
      return join(dir, `${file}.shape.json`);
    };
    const page = plant("depths-apart", "tree-a", "/api/tree/1001", "document", "GET-api-tree-id");
    plant("depths-apart", "tree-b", "/api/tree/1001/2002/3003", "document", "GET-api-tree-id-id-id");
    const call = plant("depths-apart", "tree-c", "/api/tree/1001/2002", "fetch", "GET-api-tree-id-id");
    plant("depths-apart", "tree-d", "/api/tree/1001/2002/3003/4004", "fetch", "GET-api-tree-id-id-id-id");
    expect(run(page).out.operation).toBe("GET /api/tree/:path+");
    const calls = run(call).out;
    expect(calls.operation).toBe("GET /api/tree/:path+ (xhr)");
    expect(calls.file).toBe("src/operations/getTreeFragment.ts");

    for (const skipped of ["explore", "failed"]) {
      const skill = `depths-apart-${skipped}`;
      plant(skill, skipped, "/api/tree/1001", "document", "GET-api-tree-id");
      if (skipped === "failed") writeFileSync(join(work, skill, "captures", skipped, "index.json"), JSON.stringify({ scriptFailed: true, operations: [] }));
      const own = plant(skill, "tree-c", "/api/tree/1001/2002", "fetch", "GET-api-tree-id-id");
      plant(skill, "tree-d", "/api/tree/1001/2002/3003/4004", "fetch", "GET-api-tree-id-id-id-id");
      expect({ skipped, operation: run(own).out.operation }).toEqual({ skipped, operation: "GET /api/tree/:path+" });
    }
  }, 30_000);

  test("HTML pages at several depths fold when they draft the same list, with the trailing slash; an item page stays apart (#312)", () => {
    const listing = `<ul class="products">${[1, 2].map(() => `<li class="product"><a class="t" href="/p/1">P</a></li>`).join("")}</ul>`;
    const item = `<main><h1 class="name">N</h1><p class="price">P</p></main>`;
    const plant = (task: string, path: string, body: string, file: string) => {
      const r = new CaptureRecorder({ origin: ORIGIN });
      const plan = r.plan({ method: "GET", url: `${ORIGIN}${path}`, headers: {}, postData: null, resourceType: "document" })!;
      r.record(plan, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(body) } });
      const dir = join(work, "depths-html", "captures", task);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${file}.shape.json`), JSON.stringify(r.operations()[0]));
      return join(dir, `${file}.shape.json`);
    };
    const first = plant("shop-a", "/shop/1001/", listing, "GET-shop-id");
    plant("shop-b", "/shop/1001/2002/", listing, "GET-shop-id-id");
    plant("shop-a", "/shop/1001/2002/3003/", item, "GET-shop-id-id-id");
    const r = run(first);
    expect(r.code).toBe(0);
    expect(r.out.operation).toBe("GET /shop/:path+/");
    expect(r.out.depths).toEqual(["GET /shop/:id/", "GET /shop/:id/:id/"]);
    expect(r.out.source).toContain('path: "/shop/:path+/"');
    expect(r.out.source).toContain("Also seen at other depths, with a different answer or trailing slash, so not folded in: GET /shop/:id/:id/:id/");
  }, 30_000);

  test("a depth whose trailing slash differs from the drafted shape's is not folded in, only named, and the folded path keeps the slash (#312 review)", () => {
    const listing = `<ul class="products">${[1, 2].map(() => `<li class="product"><a class="t" href="/p/1">P</a></li>`).join("")}</ul>`;
    const plant = (path: string, file: string) => {
      const r = new CaptureRecorder({ origin: ORIGIN });
      const plan = r.plan({ method: "GET", url: `${ORIGIN}${path}`, headers: {}, postData: null, resourceType: "document" })!;
      r.record(plan, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(listing) } });
      const dir = join(work, "depths-slash", "captures", "shop");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${file}.shape.json`), JSON.stringify(r.operations()[0]));
      return join(dir, `${file}.shape.json`);
    };
    const first = plant("/shop/1001/", "GET-shop-id");
    plant("/shop/1001/2002", "GET-shop-id-id");
    plant("/shop/1001/2002/3003/", "GET-shop-id-id-id");
    const r = run(first);
    expect(r.code).toBe(0);
    expect(r.out.operation).toBe("GET /shop/:path+/");
    expect(r.out.depths).toEqual(["GET /shop/:id/", "GET /shop/:id/:id/:id/"]);
    expect(r.out.mergedFrom).toEqual(["captures/shop/GET-shop-id-id-id.shape.json"]);
    expect(r.out.source).toContain("so not folded in: GET /shop/:id/:id (captures/shop/GET-shop-id-id.shape.json)");
  }, 30_000);

  /** Plants the same path at two depths with their own answers, drafts the first and expects the second only named. */
  const expectNotFolded = (name: string, contentType: string, one: unknown, two: unknown) => {
    const dir = join(work, name, "captures", "apart");
    mkdirSync(dir, { recursive: true });
    const [first] = [["/x/1001", one], ["/x/1001/2002", two]].map(([path, body], i) => {
      const r = new CaptureRecorder({ origin: ORIGIN });
      const plan = r.plan({ method: "GET", url: `${ORIGIN}${path}`, headers: {}, postData: null, resourceType: contentType === "text/html" ? "document" : "fetch" })!;
      r.record(plan, { response: { status: 200, headers: { "content-type": contentType }, body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) } });
      const file = join(dir, `${i}.shape.json`);
      writeFileSync(file, JSON.stringify(r.operations()[0]));
      return file;
    });
    const r = run(first!);
    expect(r.code).toBe(0);
    expect(r.out.operation).toBe("GET /x/:id");
    expect(r.out.depths).toBeUndefined();
    expect(r.out.source).toContain("Also seen at other depths, with a different answer or trailing slash, so not folded in: GET /x/:id/:id (captures/apart/1.shape.json)");
  };

  test("two depths answering arrays with different item keys are not folded (#312)", () => {
    expectNotFolded("apart-arrays", "application/json", [{ id: "x", name: "y" }], [{ id: "x", price: 1 }]);
  }, 30_000);

  test("two depths answering the same envelope with different data are not folded (#312)", () => {
    expectNotFolded("apart-object", "application/json", { data: { name: "y" }, meta: { page: 1 } }, { data: { price: 1 }, meta: { page: 1 } });
    expectNotFolded("apart-list", "application/json", { data: [{ name: "y" }], meta: { page: 1 } }, { data: [{ price: 1 }], meta: { page: 1 } });
  }, 30_000);

  test("two HTML pages without a repeated list are not folded (#312)", () => {
    expectNotFolded("apart-html", "text/html", `<main><h1 class="name">N</h1></main>`, `<main><p class="price">P</p></main>`);
  }, 30_000);

  test("two HTML pages that share only a menu, a footer or a modal's list are not folded (#312)", () => {
    const shared = `<ul class="links">${[1, 2].map((i) => `<li class="link"><a href="/s/${i}">S${i}</a></li>`).join("")}</ul>`;
    for (const [name, open, close] of [["apart-nav", "<nav>", "</nav>"], ["apart-footer", "<footer>", "</footer>"], ["apart-modal", "<dialog>", "</dialog>"]] as const)
      expectNotFolded(name, "text/html", `${open}${shared}${close}<main><h1 class="name">N</h1></main>`, `${open}${shared}${close}<main><p class="price">P</p></main>`);
  }, 30_000);

  test("answers that tell no keys are not folded: a body neither JSON nor HTML, an array seen only empty or of scalars, a top-level scalar, empty object or id-keyed record (#312)", () => {
    expectNotFolded("apart-text", "text/plain", "a", "b");
    expectNotFolded("apart-empty-arrays", "application/json", [], []);
    expectNotFolded("apart-scalar-arrays", "application/json", [1], [2]);
    expectNotFolded("apart-numbers", "application/json", "1", "2");
    expectNotFolded("apart-nulls", "application/json", "null", "null");
    expectNotFolded("apart-booleans", "application/json", "true", "false");
    expectNotFolded("apart-empty-objects", "application/json", {}, {});
    expectNotFolded("apart-records", "application/json", { "100001": { name: "a" }, "100002": { name: "b" } }, { "200001": { price: 1 }, "200002": { price: 2 } });
  }, 30_000);

  test("a depth whose object holds an empty or null list folds with the others; a top-level empty array and two answers that differ do not (#312)", () => {
    const plantAll = (name: string, bodies: unknown[]) => {
      const dir = join(work, name, "captures", "leaves");
      mkdirSync(dir, { recursive: true });
      return bodies.map((body, i) => {
        const [op] = capture([{ req: { url: `${ORIGIN}/api/tree${"/1001".repeat(i + 1)}` }, body }]);
        const file = join(dir, `${i}.shape.json`);
        writeFileSync(file, JSON.stringify(op));
        return file;
      });
    };
    for (const [name, full, leaf] of [
      ["leaf-list", { items: [{ name: "x" }] }, { items: [] }],
      ["leaf-null", { folder: { name: "x" } }, { folder: null }],
    ] as const) {
      const files = plantAll(name, [full, full, leaf]);
      for (const file of [files[0]!, files[2]!]) expect({ name, depths: run(file).out.depths?.length }).toEqual({ name, depths: 3 });
    }
    const top = plantAll("leaf-top", [[{ name: "x" }], [{ name: "x" }], []]);
    expect(run(top[0]!).out.depths).toEqual(["GET /api/tree/:id", "GET /api/tree/:id/:id"]);
    expect(run(top[2]!).out.depths).toBeUndefined();
    const r = run(plantAll("leaf-first", [{ items: [] }, { items: [{ name: "x" }] }, { items: [{ price: 1 }] }])[0]!);
    expect(r.out.depths).toEqual(["GET /api/tree/:id", "GET /api/tree/:id/:id"]);
    expect(r.out.source).toContain("so not folded in: GET /api/tree/:id/:id/:id (");
    // The third depth folds with the empty one, into a Contract of the same name.
    expect(r.out.source).toContain("Some of those fold too (GET /api/tree/:id/:id/:id), into a separate Contract with this same name");
  }, 30_000);

  test("two groups of depths that each fold are told to name :path+ apart (#312)", () => {
    const dir = join(work, "two-groups", "captures", "tree");
    mkdirSync(dir, { recursive: true });
    const list = { items: [{ name: "x" }], total: 1 };
    const item = { id: "x", price: 1 };
    // The seventh depth answers like no other, so it folds into nothing.
    const files = [list, list, list, undefined, item, item, { name: "x" }].map((body, i) => {
      const file = join(dir, `${i + 1}.shape.json`);
      if (body) writeFileSync(file, JSON.stringify(capture([{ req: { url: `${ORIGIN}/api/tree${"/1001".repeat(i + 1)}` }, body }])[0]));
      return file;
    });
    const at = (depth: number) => `GET /api/tree${"/:id".repeat(depth)}`;
    for (const [file, others] of [[files[0]!, [5, 6]], [files[4]!, [1, 2, 3]]] as const) {
      const r = run(file);
      expect(r.out.operation).toBe("GET /api/tree/:path+");
      expect(r.out.source).toContain(`${at(7)} (`);
      expect(r.out.source).toContain(`// Some of those fold too (${others.map(at).join(", ")}), into a separate Contract with this same name: give each Contract's :path+ its own name, in name and rest.path.\n`);
    }
  }, 30_000);

  test("#271: a call to a page load's method and path drafts as `METHOD /path (xhr)` with a Fragment file name and is never merged into the page load; alone it keeps `METHOD /path`", () => {
    const r = new CaptureRecorder({ origin: ORIGIN });
    for (const [path, resourceType, html] of [
      ["/webshop?query=x", "document", "<!doctype html><html><body><ul><li><h2>a</h2></li><li><h2>b</h2></li></ul></body></html>"],
      ["/webshop?query=x&page=2", "xhr", "<li><h2>c</h2></li><li><h2>d</h2></li>"],
    ] as const) {
      const plan = r.plan({ method: "GET", url: `${ORIGIN}${path}`, headers: {}, postData: null, resourceType })!;
      r.record(plan, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(html) } });
    }
    const [pageOp, callOp] = r.operations() as [OperationShape, OperationShape];
    const put = (skill: string, task: string, file: string, op: OperationShape) => {
      const dir = join(work, skill, "captures", task);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, file), JSON.stringify(op));
      return join(dir, file);
    };

    const page = put("webshop", "listing-search", "GET-webshop.shape.json", pageOp);
    const call = put("webshop", "listing-search", "GET-webshop-xhr.shape.json", callOp);
    const drafted = run(call).out;
    expect(drafted).toMatchObject({ operation: "GET /webshop (xhr)", file: "src/operations/getWebshopFragment.ts" });
    expect(drafted.mergedFrom).toBeUndefined();
    expect(drafted.source).toContain('name: "GET /webshop (xhr)"');
    expect(drafted.source).toContain('path: "/webshop"');
    const named = run(call, "--name", "x");
    expect(named.code).toBe(1);
    expect(named.out.error.message).toContain('a REST Operation\'s name is "GET /webshop (xhr)"');
    expect(named.out.error.message).toContain("operations/getWebshopFragment.ts");
    const loaded = run(page).out;
    expect(loaded).toMatchObject({ operation: "GET /webshop", file: "src/operations/getWebshop.ts" });
    expect(loaded.mergedFrom).toBeUndefined();

    put("webshop2", "a", "GET-webshop.shape.json", pageOp);
    const apart = run(put("webshop2", "b", "GET-webshop.shape.json", callOp)).out;
    expect(apart.operation).toBe("GET /webshop (xhr)");
    expect(apart.mergedFrom).toBeUndefined();

    const alone = run(put("webshop3", "c", "GET-webshop.shape.json", callOp)).out;
    expect(alone).toMatchObject({ operation: "GET /webshop", file: "src/operations/getWebshop.ts" });

    expect(operationFileName("GET /api/items (xhr)")).toBe("listItemsFragment");
  }, 30_000);

  test("#271 review: a call whose shape file is its -xhr file drafts as `METHOD /path (xhr)` with no page load beside it; a path that ends in xhr is no such file", () => {
    const r = new CaptureRecorder({ origin: ORIGIN });
    const plan = r.plan({ method: "GET", url: `${ORIGIN}/webshop?page=2`, headers: {}, postData: null, resourceType: "xhr" })!;
    r.record(plan, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<li><h2>c</h2></li><li><h2>d</h2></li>") } });
    const [callOp] = r.operations() as [OperationShape];
    const put = (skill: string, task: string, file: string, op: OperationShape) => {
      const dir = join(work, skill, "captures", task);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, file), JSON.stringify(op));
      return join(dir, file);
    };
    expect(run(put("webshop4", "d", "GET-webshop-xhr.shape.json", callOp)).out).toMatchObject({ operation: "GET /webshop (xhr)", file: "src/operations/getWebshopFragment.ts" });

    const [api] = capture([{ req: { url: `${ORIGIN}/api/xhr` }, body: { id: "x" } }]);
    expect(run(put("xhrpath", "e", "GET-api-xhr.shape.json", api!)).out.operation).toBe("GET /api/xhr");
  }, 30_000);

  test("#315: a persisted query an older Capture let through as a hash (effect write, allowedRead) merges with another Task's text query and drafts as a read", () => {
    const post = (body: unknown) => ({ url: `${ORIGIN}/graphql`, method: "POST", headers: { "content-type": "application/json" }, postData: json(body) });
    const [hashOnly] = capture([{ req: post({ operationName: "getPlan", variables: {}, extensions: { persistedQuery: { sha256Hash: "ab" } } }), body: { data: { getPlan: { name: "x" } } } }], { allowRead: ["getPlan"] });
    const [text] = capture([{ req: post({ operationName: "getPlan", query: "query getPlan { getPlan { name } }", variables: {} }), body: { data: { getPlan: { name: "x" } } } }]);
    const [a, b] = ([["plan-a", { ...hashOnly!, effect: "write" }], ["plan-b", text]] as const).map(([task, op]) => {
      const dir = join(work, "plan", "captures", task);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "getPlan.shape.json"), JSON.stringify(op));
      return join(dir, "getPlan.shape.json");
    });
    const first = run(a!).out;
    expect(first.mergedFrom).toEqual(["captures/plan-b/getPlan.shape.json"]);
    expect(first.source).toContain('  effect: "read",');
    expect(first.source).toContain("Let through by --allow-read");
    expect(run(b!).out.source).toContain('  effect: "read",');
  }, 30_000);

  test("#317: in a Capture marked scriptFailed, the write that went through (index.json wrote) drafts with a warning; any other shape is refused, saying the write was already sent", () => {
    const [write] = capture([{ req: { url: `${ORIGIN}/api/notes`, method: "POST", headers: { "content-type": "application/json" }, postData: json({ text: "x" }) }, body: { id: "n-1" } }]);
    const [read] = capture([{ req: { url: `${ORIGIN}/api/me` }, body: { id: "x" } }]);
    const dir = join(work, "sent", "captures", "note-add");
    mkdirSync(dir, { recursive: true });
    const writeFile = join(dir, "POST-api-notes.shape.json");
    const readFile = join(dir, "GET-api-me.shape.json");
    writeFileSync(writeFile, JSON.stringify(write));
    writeFileSync(readFile, JSON.stringify(read));
    writeFileSync(
      join(dir, "index.json"),
      JSON.stringify({
        task: "note-add",
        scriptFailed: true,
        write: true,
        wrote: "POST /api/notes",
        operations: [
          { operation: "POST /api/notes", effect: "write", file: "POST-api-notes.shape.json" },
          { operation: "GET /api/me", effect: "read", file: "GET-api-me.shape.json" },
        ],
      }),
    );
    const sent = run(writeFile);
    expect(sent.code, JSON.stringify(sent.out)).toBe(0);
    expect(sent.out.operation).toBe("POST /api/notes");
    expect(sent.out.warnings[0]).toContain("--script failed after its write POST /api/notes went through");
    const other = run(readFile);
    expect(other.code).toBe(1);
    expect(other.out.error.message).toContain(
      "capture the Task again first. Its write POST /api/notes went through before the script failed, so a fresh --write Capture would send it again: draft that write from this Capture first (POST-api-notes.shape.json)",
    );
    writeFileSync(writeFile, JSON.stringify({ ...write, responses: [] }));
    expect(run(writeFile).code).toBe(1);
  }, 30_000);

  test("#317 review: in a failed Capture, a write that went through without its answer is never offered for drafting: drafting it, or any other shape, says it cannot be drafted and to tell the user", () => {
    const [write] = capture([{ req: { url: `${ORIGIN}/api/notes`, method: "POST", headers: { "content-type": "application/json" }, postData: json({ text: "x" }) }, body: { id: "n-1" } }]);
    const [read] = capture([{ req: { url: `${ORIGIN}/api/me` }, body: { id: "x" } }]);
    const dir = join(work, "sent-unanswered", "captures", "note-add");
    mkdirSync(dir, { recursive: true });
    const writeFile = join(dir, "POST-api-notes.shape.json");
    const readFile = join(dir, "GET-api-me.shape.json");
    writeFileSync(writeFile, JSON.stringify({ ...write, responses: [] }));
    writeFileSync(readFile, JSON.stringify(read));
    writeFileSync(
      join(dir, "index.json"),
      JSON.stringify({
        task: "note-add",
        scriptFailed: true,
        write: true,
        wrote: "POST /api/notes",
        operations: [
          { operation: "POST /api/notes", effect: "write", file: "POST-api-notes.shape.json" },
          { operation: "GET /api/me", effect: "read", file: "GET-api-me.shape.json" },
        ],
      }),
    );
    const sent = run(writeFile);
    expect(sent.code).toBe(1);
    expect(sent.out.error.message).toContain("was recorded without its answer, so draft-contract cannot draft it");
    expect(sent.out.error.message).toContain("tell the user before");
    expect(sent.out.error.message).not.toContain("draft that write from this Capture first");
    const other = run(readFile);
    expect(other.code).toBe(1);
    expect(other.out.error.message).toContain("capture the Task again first");
    expect(other.out.error.message).toContain("POST /api/notes went through before the script failed but was recorded without its answer");
    expect(other.out.error.message).not.toContain("(POST-api-notes.shape.json)");
  }, 30_000);

  test("--help prints the usage and every flag's meaning, exit 0", () => {
    const r = run("--help");
    expect(r.code).toBe(0);
    expect(r.out.usage).toContain("draft-contract.ts <shape.json>");
    expect(Object.keys(r.out.flags)).toEqual(["--name", "--out"]);
  });

  test("errors are JSON with a non-zero exit", () => {
    const missing = run(join(work, "nope.shape.json"));
    expect(missing.code).toBe(1);
    expect(missing.out.error.message).toContain("no such shape file");
    writeFileSync(join(work, "bad.json"), JSON.stringify({ hello: 1 }));
    expect(run(join(work, "bad.json")).out.error.message).toContain("not a Capture shape file");
    mkdirSync(join(work, "dir.shape.json"), { recursive: true });
    expect(run(join(work, "dir.shape.json")).out.error.message).toContain("not a Capture shape file");
    expect(run().out.error.message).toContain("expected one shape file");
    expect(run(join(work, "bad.json"), join(work, "other.json")).out.error.message).toContain('unexpected argument');
  }, 30_000);
});
