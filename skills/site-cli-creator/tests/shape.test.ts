import { describe, expect, test } from "bun:test";
import { bodyShape } from "../tools/lib/body-shape";
import { allowReadLost, captureHints, persistedHint, scriptFailure, unanswered } from "../tools/lib/capture-hints";
import { describeQuery, graphqlFromBody, graphqlFromSearch, isGraphqlPath, NUMBERS_REDACTED, redactQuery } from "../tools/lib/graphql";
import { shapeFileNames, type CaptureEntry, type OperationShape } from "../tools/lib/operation-shape";
import { bearerClaims, blockedBy, CaptureRecorder, setCookieNames, type RequestInfo } from "../tools/lib/recorder";
import { LinkedSlugs, slugHint } from "../tools/lib/linked-slugs";
import { isSignInStep } from "../tools/lib/sign-in-steps";
import { htmlInJson, htmlOutline, mergeOutlines, outlineHasData, type HtmlNode } from "../tools/lib/html-outline";
import { accountPage } from "../fixtures/site/pages";
import { draftedEffect } from "../tools/lib/draft";
import { isIdLike, isValueLikeKey, mergeShapes, redactPath, shapeOf } from "../tools/lib/shape";
import { schemaDiff } from "../starter/skill/cli/src/runtime/webmcp";

// Values that must never show up in anything the Capture produces.
const SECRETS = {
  email: "jens.hansen@example.dk",
  cpr: "010190-1234",
  phone: "+4512345678",
  token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl",
  name: "Jens Hansen",
  street: "Vestergade 12, 2. tv",
  customerId: "C-99812345",
  amount: 349.75,
  uuid: "3f1c2a9e-8b7d-4c6e-9f00-1234567890ab",
  cookie: "SESSION=s3cr3tc00kievalue",
};

function assertNoSecrets(output: string) {
  for (const [kind, value] of Object.entries(SECRETS)) {
    expect(output, `${kind} leaked`).not.toContain(String(value));
  }
  expect(output).not.toContain("349");
  expect(output).not.toContain("99812345");
}

const customer = {
  id: SECRETS.customerId,
  name: SECRETS.name,
  email: SECRETS.email,
  cpr: SECRETS.cpr,
  phones: [SECRETS.phone, null],
  address: { street: SECRETS.street, zip: 8000 },
  balance: SECRETS.amount,
  active: true,
  byEmail: { [SECRETS.email]: { seen: 3 } },
  byId: { "100234": { ok: true }, "100235": { ok: false } },
  products: [
    { id: SECRETS.uuid, price: SECRETS.amount, since: "2020-01-01" },
    { id: "x", price: null, extra: "y" },
  ],
};

describe("shapeOf", () => {
  test("types only, no values", () => {
    const shape = shapeOf(customer);
    assertNoSecrets(JSON.stringify(shape));
    expect(shape).toMatchObject({
      type: "object",
      fields: {
        id: { type: "string" },
        address: { type: "object", fields: { street: { type: "string" }, zip: { type: "number" } } },
        active: { type: "boolean" },
        phones: { type: "array", items: { type: "union", anyOf: [{ type: "string" }, { type: "null" }] } },
      },
    });
  });

  test("arrays merge their elements: nulls make unions, missing keys are optional", () => {
    const shape = shapeOf(customer) as Extract<ReturnType<typeof shapeOf>, { type: "object" }>;
    expect(shape.fields.products).toEqual({
      type: "array",
      items: {
        type: "object",
        fields: {
          id: { type: "string" },
          price: { type: "union", anyOf: [{ type: "number" }, { type: "null" }] },
          since: { type: "string", format: "date" },
          extra: { type: "string" },
        },
        optional: ["extra", "since"],
      },
    });
  });

  test("keys that carry data collapse into a record", () => {
    const shape = shapeOf(customer) as Extract<ReturnType<typeof shapeOf>, { type: "object" }>;
    expect(shape.fields.byEmail).toEqual({ type: "record", values: { type: "object", fields: { seen: { type: "number" } } } });
    expect(shape.fields.byId).toEqual({ type: "record", values: { type: "object", fields: { ok: { type: "boolean" } } } });
  });

  test("strings carry a format class, never a value; it holds only while every observation has it", () => {
    expect(shapeOf({ p: "399.00", d: "2024-01-31", t: "2024-01-31T10:00:00Z", s: SECRETS.name })).toEqual({
      type: "object",
      fields: { p: { type: "string", format: "numeric" }, d: { type: "string", format: "date" }, t: { type: "string", format: "datetime" }, s: { type: "string" } },
    });
    expect(shapeOf(["1", "x"])).toEqual({ type: "array", items: { type: "string" } });
    expect(bodyShape("pin=1234", "application/x-www-form-urlencoded")).toEqual({ kind: "form", shape: { type: "object", fields: { pin: { type: "string" } } } });
  });

  test("dotted keys are data: a map keyed by username collapses into a record", () => {
    expect(isValueLikeKey("jens.hansen")).toBe(true);
    expect(isValueLikeKey("customerId")).toBe(false);
    const shape = shapeOf({ "jens.hansen": { role: "owner" }, "mette.larsen": { role: "admin" } });
    expect(shape).toEqual({ type: "record", values: { type: "object", fields: { role: { type: "string" } } } });
    expect(JSON.stringify(shape)).not.toContain("hansen");
  });

  test("empty arrays have no items; merging fills them", () => {
    expect(shapeOf([])).toEqual({ type: "array" });
    expect(mergeShapes(shapeOf([]), shapeOf(["a"]))).toEqual({ type: "array", items: { type: "string" } });
  });

  test("deeply nested input does not blow the stack", () => {
    let deep: unknown = SECRETS.email;
    for (let i = 0; i < 500; i++) deep = { next: deep };
    assertNoSecrets(JSON.stringify(shapeOf(deep)));
  });
});

describe("redactPath", () => {
  test.each([
    ["/api/customers/12345/orders", "/api/customers/:id/orders"],
    [`/api/products/${SECRETS.uuid}`, "/api/products/:id"],
    [`/api/users/${encodeURIComponent(SECRETS.email)}/settings`, "/api/users/:id/settings"],
    [`/api/cpr/${SECRETS.cpr}`, "/api/cpr/:id"],
    ["/api/orders/9f86d081884c7d659a2feaa0c55ad015", "/api/orders/:id"],
    [`/t/${SECRETS.token}`, "/t/:id"],
    ["/api/v2/invoices", "/api/v2/invoices"],
    ["/graphql", "/graphql"],
    ["/shop/api/session-management/post-login", "/shop/api/session-management/post-login"],
    ["/search/Jens%20Hansen", "/search/:id"],
    ["/api/users/andreas.johansen/profile", "/api/users/:id/profile"],
    ["/api/users/jens.hansen/invoices", "/api/users/:id/invoices"],
    ["/static/app.js", "/static/app.js"],
    ["/.well-known/openid-configuration", "/.well-known/openid-configuration"],
    // A per-session random segment that appears nowhere else in the traffic (#87): PingFederate's resume path.
    ["/as/aB3dE5fGh1/resume/as/authorization.ping", "/as/:id/resume/as/:id"],
    ["/as/QxAbKfPzRt/resume/as/authorization.ping", "/as/:id/resume/as/:id"],
    ["/flow/k3q9zx7mw2/next", "/flow/:id/next"],
    ["/", "/"],
    ["/1/indexes/*/queries", "/:id/indexes/*/queries"],
  ])("%s → %s", (input, expected) => {
    expect(redactPath(input)).toBe(expected);
  });

  test("a segment of punctuation only is no value, free text still is (#270)", () => {
    for (const seg of ["*", "-", "~", "+", "...", "*.*", "!", "@"]) expect({ seg, idLike: isIdLike(seg) }).toEqual({ seg, idLike: false });
    for (const seg of [" ", "a b", "x+y", "ø"]) expect({ seg, idLike: isIdLike(seg) }).toEqual({ seg, idLike: true });
  });

  test("names stay names", () => {
    for (const seg of ["ecare", "oauth2", "v1", "listFtpdProducts", "post-login", "i18n"]) expect(isIdLike(seg)).toBe(false);
    // camelCase names with acronyms and digits are not random (#87).
    for (const seg of ["eSIMsForUser", "oauth2Login", "XMLHttpRequest", "getMSISDNList", "iOSDevices", "s3Bucket", "myYouSee", "openIdConnect", "PaymentMethods", "base64Encoded", "ipv4Address", "x509Certs", "authorization", "subscriptions"]) {
      expect({ seg, idLike: isIdLike(seg) }).toEqual({ seg, idLike: false });
    }
  });
});

describe("bodyShape", () => {
  test("JSON, form, text, binary, multipart, empty", () => {
    const json = bodyShape(Buffer.from(JSON.stringify(customer)), "application/json; charset=utf-8");
    expect(json.kind).toBe("json");
    assertNoSecrets(JSON.stringify(json));
    const form = bodyShape(`email=${encodeURIComponent(SECRETS.email)}&password=hunter2`, "application/x-www-form-urlencoded");
    expect(form).toEqual({
      kind: "form",
      shape: { type: "object", fields: { email: { type: "string" }, password: { type: "string" } } },
    });
    expect(bodyShape(`<p>${SECRETS.name}</p>`, "text/html")).toEqual({ kind: "html", outline: [{ tag: "p", text: true }] });
    expect(bodyShape(SECRETS.email, "text/plain")).toEqual({ kind: "text" });
    expect(bodyShape(Buffer.from([0, 1, 2, 3]), "application/octet-stream")).toEqual({ kind: "binary" });
    expect(bodyShape("--x\r\n", "multipart/form-data; boundary=x")).toEqual({ kind: "multipart" });
    expect(bodyShape(null, "application/json")).toEqual({ kind: "empty" });
  });
});

describe("GraphQL", () => {
  test("query text is kept, literals and comments are not", () => {
    const q = `# fetched for ${SECRETS.name}
query getCustomer($id: ID!, $id2: ID) {
  getCustomer(id: $id, hint: "${SECRETS.email}", n: 99812345, zip: 2100, ref: 1234, amount: 349.75, first: 10) { id name }
}`;
    const red = redactQuery(q);
    assertNoSecrets(red);
    expect(red).toContain("query getCustomer($id: ID!, $id2: ID)");
    // Every number literal is a value: a 4-digit customer id or postcode included.
    for (const v of ["2100", "1234", "349", "10"]) expect(red).not.toContain(v);
    expect(red).toContain("zip: 0, ref: 0, amount: 0, first: 0");
    expect(red.split("\n")[0]).toBe(NUMBERS_REDACTED);
    expect(redactQuery("query q { a(first: 0) }")).toBe("query q { a(first: 0) }");
  });

  test("operation type and name", () => {
    expect(describeQuery("mutation createQuote($i: In!) { createQuote(input: $i) { id } }")).toEqual({
      type: "mutation",
      name: "createQuote",
    });
    expect(describeQuery("{ me { query } }")).toEqual({ type: "query", name: null });
    expect(describeQuery("query A { a } mutation B { b }", "B")).toEqual({ type: "mutation", name: "B" });
    expect(describeQuery('query A { search(query: "mutation X") { query } }')).toEqual({ type: "query", name: "A" });
  });

  test("bodies: single, batch, persisted, GET", () => {
    const single = graphqlFromBody({ operationName: "getCustomer", query: "query getCustomer { x }", variables: { id: SECRETS.customerId } });
    expect(single?.[0]).toMatchObject({ operationName: "getCustomer", operationType: "query", variables: { type: "object", fields: { id: { type: "string" } } } });
    assertNoSecrets(JSON.stringify(single));
    expect(graphqlFromBody([{ query: "mutation m { m }" }, { query: "query q { q }" }])?.map((c) => c.operationName)).toEqual(["m", "q"]);
    expect(graphqlFromBody({ operationName: "p", extensions: { persistedQuery: { sha256Hash: "ab" } } })?.[0]).toMatchObject({ persisted: true, query: null });
    expect(graphqlFromBody({ hello: "world" })).toBeNull();
    const get = graphqlFromSearch(new URLSearchParams({ query: "query q { q }", variables: JSON.stringify({ e: SECRETS.email }) }));
    expect(get?.[0]?.operationName).toBe("q");
    assertNoSecrets(JSON.stringify(get));
  });

  test("GraphQL only on a GraphQL path or with a GraphQL document: a REST `query` parameter is not (#33)", () => {
    // A search word in `?query=` is a value, not a document.
    expect(graphqlFromSearch(new URLSearchParams({ query: "Fjordkaffe", limit: "25" }))).toBeNull();
    expect(graphqlFromSearch(new URLSearchParams({ query: "query" }))).toBeNull();
    expect(graphqlFromBody({ query: "Fjordkaffe", limit: 25 })).toBeNull();
    expect(graphqlFromSearch(new URLSearchParams({ query: "{ me { id } }" }))?.[0]).toMatchObject({ operationType: "query" });
    expect(graphqlFromBody({ query: "query Search($q: String) { search(q: $q) { id } }" })?.[0]?.operationName).toBe("Search");
    expect(graphqlFromBody({ query: "fragment F on X { id } query Q { x { ...F } }" })?.[0]?.operationName).toBe("Q");
    expect(graphqlFromBody({ extensions: { persistedQuery: { sha256Hash: "ab" } } })?.[0]).toMatchObject({ persisted: true });
    // On a GraphQL path, `query` is the document whatever it looks like.
    expect(graphqlFromSearch(new URLSearchParams({ query: "me" }), { graphqlPath: true })).not.toBeNull();
    expect(isGraphqlPath("/graphql")).toBe(true);
    expect(isGraphqlPath("/api/graphql/v2")).toBe(true);
    expect(isGraphqlPath("/gql")).toBe(true);
    expect(isGraphqlPath("/api/search/suppliers")).toBe(false);
  });
});

/** The tab a request comes from unless a test names another (capture.ts passes the Playwright Page). */
const TAB = { tab: "first" };

function req(partial: Partial<RequestInfo> & { url: string }): RequestInfo {
  return { method: "GET", headers: {}, postData: null, resourceType: "fetch", tab: TAB, ...partial };
}

const json = (v: unknown) => Buffer.from(JSON.stringify(v));

describe("CaptureRecorder", () => {
  const origin = "https://www.shop.example";

  test("scope: origin, parent domain, subdomains and login hosts only", () => {
    const r = new CaptureRecorder({ origin, loginHosts: ["login.idp.example"] });
    expect(r.inScope("https://www.shop.example/a")).toBe(true);
    expect(r.inScope("https://api.shop.example/a")).toBe(true);
    expect(r.inScope("https://shop.example/a")).toBe(true);
    expect(r.inScope("https://login.idp.example/authorize")).toBe(true);
    expect(r.inScope("https://evilshop.example/a")).toBe(false);
    expect(r.inScope("https://www.google-analytics.com/collect")).toBe(false);
    expect(r.inScope("data:text/plain,hi")).toBe(false);
  });

  test("a REST GET with ?query=<word> is one REST Operation whose query shape lists `query` as a type (#33)", () => {
    const r = new CaptureRecorder({ origin });
    const plan = r.plan(req({ url: `${origin}/api/search/suppliers?query=Fjordkaffe&limit=25&sortBy=BestMatch` }))!;
    r.record(plan, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ items: [] }) } });
    const ops = r.operations();
    expect(ops.map((o) => [o.kind, o.operation])).toEqual([["rest", "GET /api/search/suppliers"]]);
    expect(ops[0]!.request.query).toEqual({ type: "object", fields: { query: { type: "string" }, limit: { type: "string" }, sortBy: { type: "string" } } });
    expect(JSON.stringify(ops)).not.toContain("Fjordkaffe");
    const post = r.plan(req({ url: `${origin}/api/search`, method: "POST", postData: json({ query: "Fjordkaffe" }), headers: { "content-type": "application/json" } }))!;
    expect(post.calls[0]!.shape.kind).toBe("rest");
    const gql = r.plan(req({ url: `${origin}/graphql?query=${encodeURIComponent("{ me { id } }")}` }))!;
    expect(gql.calls[0]!.shape.kind).toBe("graphql");
  });

  test("Next.js: a server action is flagged serverAction + effectUnknown; RSC streams are marked rsc (#36)", () => {
    const r = new CaptureRecorder({ origin });
    const action = r.plan(
      req({
        url: `${origin}/partner/4711`,
        method: "POST",
        headers: { "next-action": "7f3a9c", accept: "text/x-component", "content-type": "text/plain;charset=UTF-8" },
        postData: Buffer.from('["4711"]'),
      }),
    )!;
    expect(action.calls[0]!.shape).toMatchObject({ effect: "write", effectUnknown: true, serverAction: true });
    expect(action.serverAction).toBe(true);
    expect(r.shouldAbort(action)).toBe(true);
    r.record(action, { aborted: true });
    const rsc = r.plan(req({ url: `${origin}/partner/4711?_rsc=1x2y3`, headers: { rsc: "1" } }))!;
    expect(rsc.calls[0]!.shape.rsc).toBe(true);
    const plain = r.plan(req({ url: `${origin}/api/partners` }))!;
    r.record(plain, { response: { status: 200, headers: { "content-type": "text/x-component" }, body: Buffer.from("0:[]") } });
    const ops = r.operations();
    expect(ops.find((o) => o.operation === "GET /api/partners")?.rsc).toBe(true);
    expect(ops.find((o) => o.operation.startsWith("POST"))).toMatchObject({ serverAction: true, effectUnknown: true });
  });

  test("static assets are skipped, fetches recorded", () => {
    const r = new CaptureRecorder({ origin });
    expect(r.plan(req({ url: `${origin}/app.js`, resourceType: "script" }))).toBeNull();
    expect(r.plan(req({ url: `${origin}/api/me` }))).not.toBeNull();
  });

  test("#307: map tiles, glyph ranges, sprites, fonts and image files are assets, left out by path or by a tile's, glyph's or font's content type and counted by family; an API's image, a protobuf API, a write and an unanswered call stay", () => {
    const r = new CaptureRecorder({ origin });
    for (const url of [
      `${origin}/tiles/data/streets/14/8712/5104.pbf`,
      `${origin}/tiles/data/streets/14/8712/5105.mvt`,
      `${origin}${encodeURI("/tiles/fonts/Open Sans Regular/0-255.pbf")}`,
      `${origin}/tiles/styles/basic/sprite.png`,
      `${origin}/tiles/styles/basic/sprite@2x.json`,
      `${origin}/static/fonts/brand.woff2`,
      `${origin}/img/marker.svg`,
    ])
      expect(r.plan(req({ url })), url).toBeNull();
    expect(r.plan(req({ url: `${origin}/upload/photo.png`, method: "POST", postData: Buffer.from("x") }))).not.toBeNull();
    const answer = (path: string, type: string, body: Buffer) =>
      r.record(r.plan(req({ url: `${origin}${path}` }))!, { response: { status: 200, headers: { "content-type": type }, body } });
    const bytes = Buffer.from([1, 2, 3]);
    answer("/maps/vt/14/8712/5104", "application/vnd.mapbox-vector-tile", bytes);
    answer("/maps/pb/14/8712/5104", "application/x-protobuf", bytes);
    answer("/maps/fonts/Noto/0-255", "application/x-protobuf", bytes);
    answer("/api/glyphs/0-255", "application/x-font-ttf", bytes);
    answer("/api/qr/1001", "image/png", bytes);
    answer("/api/feed", "application/x-protobuf", bytes);
    answer("/api/items", "application/json", json({ items: [] }));
    r.record(r.plan(req({ url: `${origin}/api/slow` }))!, { headers: {} });
    expect(r.operations().filter((o) => o.method === "GET").map((o) => o.operation)).toEqual(["GET /api/qr/:id", "GET /api/feed", "GET /api/items", "GET /api/slow"]);
    expect(r.assets()).toEqual({ tiles: 4, glyphs: 2, sprites: 1, fonts: 2, images: 2 });
  });

  test("#271: a page load and an XHR or fetch to the same method and path are two Operations, also once a value in the path is redacted, each with its own shape file", () => {
    const r = new CaptureRecorder({ origin });
    const answer = (path: string, extra: Partial<RequestInfo>, type: string, body: Buffer) =>
      r.record(r.plan(req({ url: `${origin}${path}`, ...extra }))!, { response: { status: 200, headers: { "content-type": type }, body } });
    const page = Buffer.from("<!doctype html><html><body><ul><li>a</li><li>b</li></ul></body></html>");
    const fragment = Buffer.from("<li>c</li><li>d</li>");
    answer("/api/brands?q=Fjordkaffe", {}, "application/json", json({ items: [] }));
    answer("/brand/Fjordkaffe", { resourceType: "document" }, "text/html", page);
    answer("/brand/Fjordkaffe?page=2", { resourceType: "xhr", headers: { "x-requested-with": "XMLHttpRequest" } }, "text/html", fragment);
    answer("/brand/Fjordkaffe?page=3", {}, "text/html", fragment);
    answer("/webshop?query=x", { resourceType: "document" }, "text/html", page);
    answer("/webshop?query=x&page=2", { resourceType: "xhr" }, "text/html", fragment);
    const ops = r.operations();
    expect(ops.map((o) => [o.operation, o.resourceType, o.navigation ?? false, o.seen])).toEqual([
      ["GET /api/brands", "fetch", false, 1],
      ["GET /brand/:id", "document", true, 1],
      ["GET /brand/:id", "xhr", false, 2],
      ["GET /webshop", "document", true, 1],
      ["GET /webshop", "xhr", false, 1],
    ]);
    const fields = (i: number) => Object.keys((ops[i]!.request.query as { fields?: object } | undefined)?.fields ?? {});
    expect(fields(1)).not.toContain("page");
    expect(fields(2)).toContain("page");
    expect(shapeFileNames(ops, "www.shop.example")).toEqual([
      "GET-api-brands.shape.json",
      "GET-brand-id.shape.json",
      "GET-brand-id-xhr.shape.json",
      "GET-webshop.shape.json",
      "GET-webshop-xhr.shape.json",
    ]);
  });

  test("#271 review: a call keeps its -xhr file across Captures of its Task, gets it when another Capture of the skill holds its page load, and an ordinary shape is never renamed", () => {
    const r = new CaptureRecorder({ origin });
    for (const [resourceType, html] of [
      ["document", "<!doctype html><html><body><ul><li>a</li><li>b</li></ul></body></html>"],
      ["xhr", "<li>c</li><li>d</li>"],
    ] as const)
      r.record(r.plan(req({ url: `${origin}/webshop`, resourceType }))!, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(html) } });
    const call = r.operations().find((o) => o.resourceType === "xhr")!;
    const entry = (file: string, navigation: boolean): CaptureEntry => ({
      operation: "GET /webshop",
      kind: "rest",
      effect: "read",
      method: "GET",
      host: "www.shop.example",
      path: "/webshop",
      file,
      seen: 1,
      aborted: 0,
      ...(navigation ? { navigation: true } : {}),
    });
    const name = (skill?: Parameters<typeof shapeFileNames>[2]) => shapeFileNames([call], "www.shop.example", skill);
    expect(name({ earlier: [entry("GET-webshop.shape.json", true), entry("GET-webshop-xhr.shape.json", false)] })).toEqual(["GET-webshop-xhr.shape.json"]);
    expect(name({ others: [entry("GET-webshop.shape.json", true)] })).toEqual(["GET-webshop-xhr.shape.json"]);
    expect(name({ earlier: [entry("GET-webshop.shape.json", false)], others: [entry("GET-webshop.shape.json", true)] })).toEqual(["GET-webshop.shape.json"]);
    expect(name()).toEqual(["GET-webshop.shape.json"]);
    expect(name({ others: [{ ...entry("GET-other.shape.json", true), path: "/other" }] })).toEqual(["GET-webshop.shape.json"]);
    // A write page load (a form POST) has no `navigation`, and stands before the call in the index.
    const post = (file: string): CaptureEntry => ({ ...entry(file, false), operation: "POST /webshop", method: "POST", effect: "write" });
    const earlier = [post("POST-webshop.shape.json"), post("POST-webshop-xhr.shape.json")];
    expect(shapeFileNames([{ ...call, method: "POST" }], "www.shop.example", { earlier })).toEqual(["POST-webshop-xhr.shape.json"]);
  });

  test("read Task aborts writes; --write lets exactly the first through; login hosts are never blocked", () => {
    const read = new CaptureRecorder({ origin, loginHosts: ["login.idp.example"] });
    const post = () => req({ url: `${origin}/api/notes`, method: "POST", postData: json({ text: "x" }), headers: { "content-type": "application/json" } });
    expect(read.shouldAbort(read.plan(post())!)).toBe(true);
    expect(read.shouldAbort(read.plan(req({ url: `${origin}/api/me` }))!)).toBe(false);
    const gqlRead = req({ url: `${origin}/graphql`, method: "POST", postData: json({ query: "query q { q }" }) });
    expect(read.shouldAbort(read.plan(gqlRead)!)).toBe(false);
    const gqlWrite = req({ url: `${origin}/graphql`, method: "POST", postData: json({ query: "mutation m { m }" }) });
    expect(read.shouldAbort(read.plan(gqlWrite)!)).toBe(true);
    const login = req({ url: "https://login.idp.example/token", method: "POST", postData: Buffer.from("a=b") });
    expect(read.shouldAbort(read.plan(login)!)).toBe(false);

    const write = new CaptureRecorder({ origin, allowWrite: true });
    write.noteGesture(TAB);
    expect(write.shouldAbort(write.plan(post())!)).toBe(false);
    expect(write.shouldAbort(write.plan(post())!)).toBe(true);
  });

  test("sign-in steps are recognised by path, operation name or host", () => {
    for (const yes of ["/oauth/token", "/shop/api/session-management/post-login", "/api/session/post-login", "/u/login", "/sign-in", "signIn", "loginUser", "/connect/authorize", "/saml2/acs"]) {
      expect(isSignInStep("POST", yes), yes).toBe(true);
    }
    for (const no of ["/api/notes", "/api/authors", "/assortment", "addNote", "/api/quotes", "createQuote", "/api/tokenized-cards-x", "/api/payment-tokens", "revokeApiToken", "/api/user/session-preferences", "/api/password", "logoutUser", "/api/auth/logout"]) {
      expect(isSignInStep("POST", no), no).toBe(false);
    }
    for (const yes of ["/connect/token", "/api/token", "/token/refresh", "/api/session", "refreshToken", "tokenAuth", "createSession"]) {
      expect(isSignInStep("POST", yes), yes).toBe(true);
    }
    expect(isSignInStep("DELETE", "/api/sessions")).toBe(false);
    expect(isSignInStep("DELETE", "/oauth/token")).toBe(false);
    const r = new CaptureRecorder({ origin });
    const post = (url: string, body: unknown = {}) => req({ url, method: "POST", postData: json(body) });
    const token = r.plan(post(`${origin}/oauth/token`))!;
    expect(token.loginFlow).toBe(true);
    expect(token.calls[0]!.shape.loginFlow).toBe(true);
    expect(r.shouldAbort(token)).toBe(false);
    // A host that only looks like a sign-in host: its sign-in form (a document POST) goes through, its API writes do not.
    const form = (url: string) => req({ url, method: "POST", postData: Buffer.from("a=b"), resourceType: "document", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(r.shouldAbort(r.plan(form("https://login.shop.example/u/password"))!)).toBe(false);
    expect(r.shouldAbort(r.plan(form("https://id.shop.example/x"))!)).toBe(false);
    expect(r.shouldAbort(r.plan(post("https://id.shop.example/x"))!)).toBe(true);
    expect(r.shouldAbort(r.plan(post(`${origin}/graphql`, { query: "mutation signInUser { signInUser { ok } }" }))!)).toBe(false);
    expect(r.shouldAbort(r.plan(post(`${origin}/graphql`, [{ query: "mutation signIn { a }" }, { query: "mutation addNote { b }" }]))!)).toBe(true);
    const quote = r.plan(post(`${origin}/api/quotes`))!;
    expect(quote.loginFlow).toBe(false);
    expect(quote.calls[0]!.shape.loginFlow).toBeUndefined();
    expect(r.shouldAbort(quote)).toBe(true);
    expect(r.plan(req({ url: `${origin}/api/session` }))!.loginFlow).toBe(false); // reads need no exemption

    const write = new CaptureRecorder({ origin, allowWrite: true });
    write.noteGesture(TAB);
    expect(write.shouldAbort(write.plan(post(`${origin}/oauth/token`))!)).toBe(false);
    expect(write.shouldAbort(write.plan(post(`${origin}/api/notes`))!)).toBe(false); // the sign-in did not use up the one write
    expect(write.shouldAbort(write.plan(post(`${origin}/api/notes`))!)).toBe(true);
  });

  test("recorded operations carry shapes only", () => {
    const r = new CaptureRecorder({ origin });
    const gql = r.plan(
      req({
        url: `${origin}/graphql`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${SECRETS.token}`,
          cookie: SECRETS.cookie,
          "x-apollo-operation-name": "getCustomer",
        },
        postData: json({ operationName: "getCustomer", query: `query getCustomer($id: ID!) { getCustomer(id: $id) { id email } }`, variables: { id: SECRETS.customerId, email: SECRETS.email } }),
      }),
    )!;
    r.record(gql, {
      headers: { "content-type": "application/json", authorization: `Bearer ${SECRETS.token}`, cookie: SECRETS.cookie },
      response: { status: 200, headers: { "content-type": "application/json", "set-cookie": SECRETS.cookie }, body: json({ data: { getCustomer: customer } }) },
    });
    const rest = r.plan(req({ url: `${origin}/api/customers/${SECRETS.customerId}/invoices?email=${encodeURIComponent(SECRETS.email)}&page=2`, headers: { accept: "application/json" } }))!;
    r.record(rest, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ invoices: [{ amount: SECRETS.amount, cpr: SECRETS.cpr }] }) } });
    const rest2 = r.plan(req({ url: `${origin}/api/customers/C-11112222/invoices` }))!;
    r.record(rest2, { response: { status: 404, headers: {}, body: null } });
    const write = r.plan(req({ url: `${origin}/api/notes`, method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, postData: json({ text: SECRETS.street }) }))!;
    r.record(write, { aborted: true, headers: { "content-type": "application/json; charset=utf-8" } });

    const ops = r.operations();
    assertNoSecrets(JSON.stringify(ops));
    expect(ops.map((o) => [o.operation, o.effect])).toEqual([
      ["getCustomer", "read"],
      ["GET /api/customers/:id/invoices", "read"],
      ["POST /api/notes", "write"],
    ]);
    const [g, inv, note] = ops;
    expect(g!.graphql?.query).toContain("getCustomer(id: $id) { id email }");
    expect(g!.request.headers).toEqual({ authorization: null, "content-type": "application/json", cookie: null });
    expect(g!.request.variables).toEqual({ type: "object", fields: { id: { type: "string" }, email: { type: "string" } } });
    expect(inv!.seen).toBe(2);
    expect(inv!.responses.map((x) => x.status)).toEqual([200, 404]);
    // The second call sent no query string: each key is optional (cold read, #102).
    expect(inv!.request.query).toEqual({ type: "object", fields: { email: { type: "string" }, page: { type: "string" } }, optional: ["email", "page"] });
    expect(note!.aborted).toBe(1);
    expect(note!.responses).toEqual([]);
    expect(note!.request.body).toEqual({ kind: "json", shape: { type: "object", fields: { text: { type: "string" } } } });
    expect(shapeFileNames(ops, "www.shop.example")).toEqual([
      "getCustomer.shape.json",
      "GET-api-customers-id-invoices.shape.json",
      "POST-api-notes.shape.json",
    ]);
  });

  test("batched GraphQL splits the response per operation", () => {
    const r = new CaptureRecorder({ origin });
    const plan = r.plan(req({ url: `${origin}/graphql`, method: "POST", postData: json([{ query: "query a { a }" }, { query: "query b { b }" }]) }))!;
    r.record(plan, { response: { status: 200, headers: { "content-type": "application/json" }, body: json([{ data: { a: 1 } }, { data: { b: "x" } }]) } });
    const [a, b] = r.operations();
    expect(a!.responses[0]!.body).toEqual({ kind: "json", shape: { type: "object", fields: { data: { type: "object", fields: { a: { type: "number" } } } } } });
    expect(b!.responses[0]!.body).toEqual({ kind: "json", shape: { type: "object", fields: { data: { type: "object", fields: { b: { type: "string" } } } } } });
  });

  test("file names stay unique and path-safe", () => {
    const r = new CaptureRecorder({ origin });
    for (const url of [`${origin}/`, `https://api.shop.example/`, `${origin}/a/b`]) r.record(r.plan(req({ url }))!, {});
    expect(shapeFileNames(r.operations(), "www.shop.example")).toEqual([
      "GET-root.shape.json",
      "api.shop.example-GET-root.shape.json",
      "GET-a-b.shape.json",
    ]);
  });
});

// Review findings: a Capture must never write for real outside the Task's one write, and must
// never keep a value, wherever it shows up.
describe("Capture safety", () => {
  const origin = "https://www.example.com";
  const post = (url: string, body: unknown = {}, extra: Partial<RequestInfo> = {}) =>
    req({ url, method: "POST", postData: json(body), headers: { "content-type": "application/json" }, ...extra });

  test("a persisted (hash-only) GraphQL POST is treated as a write: aborted in a read Task unless --allow-read names it", () => {
    const apq = (name: string) => post(`${origin}/graphql`, { operationName: name, extensions: { persistedQuery: { version: 1, sha256Hash: "abc" } } });
    const read = new CaptureRecorder({ origin });
    const cancel = read.plan(apq("cancelSubscription"))!;
    expect(cancel.effect).toBe("write");
    expect(cancel.calls[0]!.shape).toMatchObject({ effect: "write", effectUnknown: true });
    expect(read.shouldAbort(cancel)).toBe(true);
    // A persisted query over GET is a query (servers refuse mutations over GET).
    const get = read.plan(req({ url: `${origin}/graphql?operationName=getX&extensions=${encodeURIComponent(JSON.stringify({ persistedQuery: { sha256Hash: "a" } }))}` }))!;
    expect(get.effect).toBe("read");
    // Declared reads go through and are marked.
    const allowed = new CaptureRecorder({ origin, allowRead: ["getSubscription"] });
    const plan = allowed.plan(apq("getSubscription"))!;
    expect(allowed.shouldAbort(plan)).toBe(false);
    expect(plan.calls[0]!.shape.allowedRead).toBe(true);
    expect(allowed.shouldAbort(allowed.plan(apq("cancelSubscription"))!)).toBe(true);
  });

  test("ordinary writes that only mention a sign-in word are aborted in a read Task", () => {
    const r = new CaptureRecorder({ origin, loginHosts: ["login.example.com"] });
    const cases: RequestInfo[] = [
      req({ url: `${origin}/api/sessions/all`, method: "DELETE" }),
      post(`${origin}/api/payment-tokens`),
      post(`${origin}/graphql`, { operationName: "revokeApiToken", query: "mutation revokeApiToken { revokeApiToken { ok } }" }),
      post("https://auth.example.com/api/password"),
      req({ url: `${origin}/api/user/session-preferences`, method: "PUT", postData: json({}) }),
      req({ url: "https://login.example.com/api/sessions/1", method: "DELETE" }),
      post("https://login.example.com/api/logout"),
    ];
    for (const c of cases) {
      const plan = r.plan(c)!;
      expect({ c: `${c.method} ${c.url}`, abort: r.shouldAbort(plan), loginFlow: plan.loginFlow }).toEqual({ c: `${c.method} ${c.url}`, abort: true, loginFlow: false });
    }
    // A declared login host's sign-in form still goes through.
    expect(r.shouldAbort(r.plan(post("https://login.example.com/u/login/password", {}, { resourceType: "document" }))!)).toBe(false);
  });

  test("--write: a write the page fires while loading is aborted; the user's write after a click goes through", () => {
    const r = new CaptureRecorder({ origin, allowWrite: true });
    const quote = post(`${origin}/graphql`, { operationName: "createQuote", query: "mutation createQuote { createQuote { id } }" });
    expect(r.shouldAbort(r.plan(quote)!)).toBe(true); // page load, no gesture yet
    r.noteGesture(TAB);
    expect(r.shouldAbort(r.plan(post(`${origin}/api/settings`))!)).toBe(false);
    expect(r.wrote).toBe("POST /api/settings");
    expect(r.shouldAbort(r.plan(quote)!)).toBe(true); // one write only
    // A new page starts over.
    const again = new CaptureRecorder({ origin, allowWrite: true });
    again.noteGesture(TAB);
    again.noteNavigation(TAB);
    expect(again.shouldAbort(again.plan(quote)!)).toBe(true);
  });

  test("--write-op names the write that may go through, gesture or not", () => {
    const r = new CaptureRecorder({ origin, allowWrite: true, writeOp: "POST /api/settings" });
    r.noteGesture(TAB);
    expect(r.shouldAbort(r.plan(post(`${origin}/graphql`, { operationName: "createQuote", query: "mutation createQuote { a }" }))!)).toBe(true);
    expect(r.shouldAbort(r.plan(post(`${origin}/api/settings`))!)).toBe(false);
    expect(r.wrote).toBe("POST /api/settings");
    const gql = new CaptureRecorder({ origin, allowWrite: true, writeOp: "addNote" });
    expect(gql.shouldAbort(gql.plan(post(`${origin}/graphql`, { operationName: "addNote", query: "mutation addNote { a }" }))!)).toBe(false);
  });

  describe("an API version segment (#103)", () => {
    const api = "https://abc-dsn.search.example";
    const answered = { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ hits: [] }) } };
    /** The Operations a read Capture writes after these GETs. */
    const names = (o: string, urls: string[]) => {
      const r = new CaptureRecorder({ origin: o });
      for (const url of urls) r.record(r.plan(req({ url }))!, answered);
      return r.operations().map((s) => s.operation);
    };

    test("a single digit 1-9 that every REST call to a host starts with is kept (an API version), not :id", () => {
      const r = new CaptureRecorder({ origin: api, allowRead: ["/indexes/events/query"] });
      const search = req({ url: `${api}/1/indexes/events/query`, method: "POST", postData: json({ query: "" }), headers: { "content-type": "application/json" } });
      for (const call of [req({ url: `${api}/1/indexes/events/settings` }), search]) {
        const planned = r.plan(call)!;
        expect(r.shouldAbort(planned)).toBe(false);
        r.record(planned, answered);
      }
      const ops = r.operations();
      expect(ops.map((s) => s.operation)).toEqual(["GET /1/indexes/events/settings", "POST /1/indexes/events/query"]);
      expect(ops.map((s) => (s.kind === "rest" ? s.path : ""))).toEqual(["/1/indexes/events/settings", "/1/indexes/events/query"]);
    });

    test("Algolia's index wildcard * stays a literal and names its shape file (#270)", () => {
      const r = new CaptureRecorder({ origin: api });
      r.record(r.plan(req({ url: `${api}/1/indexes/*/queries` }))!, answered);
      const ops = r.operations();
      expect(ops.map((s) => s.operation)).toEqual(["GET /1/indexes/*/queries"]);
      expect(shapeFileNames(ops, new URL(api).hostname)).toEqual(["GET-1-indexes-queries.shape.json"]);
    });

    test("but not when the calls to a host differ in it, a call lacks it, nothing follows it, it is 0 or it is longer", () => {
      expect(names(api, [`${api}/1/items/a`, `${api}/2/items/b`])).toEqual(["GET /:id/items/a", "GET /:id/items/b"]);
      expect(names(api, [`${api}/1/a`, `${api}/b`])).toEqual(["GET /:id/a", "GET /b"]);
      expect(names(api, [`${api}/7`])).toEqual(["GET /:id"]);
      expect(names(api, [`${api}/0/x`])).toEqual(["GET /:id/x"]);
      expect(names(api, [`${api}/1234/x`])).toEqual(["GET /:id/x"]);
      // Per host: each host's calls decide for that host.
      expect(names("https://www.shop.example", ["https://api.shop.example/1/x", "https://cdn.shop.example/2/y"])).toEqual(["GET /1/x", "GET /2/y"]);
    });

    test("two digits are never a version: a user's id first in every path is :id, in every output, and so is a rare two-digit version (SPEC §3, review)", () => {
      const site = "https://www.shop.example";
      const r = new CaptureRecorder({ origin: site, allowWrite: true });
      for (const url of [`${site}/42/orders`, `${site}/42/profile`]) r.record(r.plan(req({ url }))!, answered);
      r.noteGesture(TAB);
      const write = r.plan(req({ url: `${site}/42/orders`, method: "POST", postData: json({}), headers: { "content-type": "application/json" } }))!;
      expect(r.shouldAbort(write)).toBe(false);
      r.record(write, answered);
      const ops = r.operations();
      expect(ops.map((s) => s.operation)).toEqual(["GET /:id/orders", "GET /:id/profile", "POST /:id/orders"]);
      expect(ops.map((s) => (s.kind === "rest" ? s.path : ""))).toEqual(["/:id/orders", "/:id/profile", "/:id/orders"]);
      expect(r.wrote).toBe("POST /:id/orders");
      expect(JSON.stringify(ops)).not.toMatch(/\/42\b/);
      expect(names(api, [`${api}/10/x`, `${api}/10/y`])).toEqual(["GET /:id/x", "GET /:id/y"]);
    });

    test("a 1 the Capture sent or received elsewhere (?page=1, an objectID, an id) leaves the version alone (review)", () => {
      const r = new CaptureRecorder({ origin: api });
      const answer = (body: unknown) => ({ response: { ...answered.response, body: json(body) } });
      r.record(r.plan(req({ url: `${api}/1/indexes/events/query?page=1` }))!, answer({ hits: [{ objectID: "1" }] }));
      r.record(r.plan(req({ url: `${api}/1/indexes/events/settings` }))!, answer({ id: 1 }));
      expect(r.operations().map((s) => s.operation)).toEqual(["GET /1/indexes/events/query", "GET /1/indexes/events/settings"]);
      expect(r.operations().map((s) => (s.kind === "rest" ? s.path : ""))).toEqual(["/1/indexes/events/query", "/1/indexes/events/settings"]);
    });

    test("--write-op takes the write by the name the Capture writes for it", () => {
      const r = new CaptureRecorder({ origin: api, allowWrite: true, writeOp: "POST /1/indexes/events/query" });
      const planned = r.plan(req({ url: `${api}/1/indexes/events/query`, method: "POST", postData: json({}), headers: { "content-type": "application/json" } }))!;
      expect(r.shouldAbort(planned)).toBe(false);
      r.record(planned, answered);
      expect(r.wrote).toBe("POST /1/indexes/events/query");
    });

    test("--write-op takes back the name `wrote` gave a write with an API version and an id (review)", () => {
      const put = (id: string) => req({ url: `${api}/1/indexes/events/${id}`, method: "PUT", postData: json({}), headers: { "content-type": "application/json" } });
      const first = new CaptureRecorder({ origin: api, allowWrite: true });
      first.noteGesture(TAB);
      const planned = first.plan(put("12345"))!;
      expect(first.shouldAbort(planned)).toBe(false);
      first.record(planned, answered);
      expect(first.wrote).toBe("PUT /1/indexes/events/:id");
      const again = new CaptureRecorder({ origin: api, allowWrite: true, writeOp: first.wrote });
      expect(again.shouldAbort(again.plan(put("67890"))!)).toBe(false);
    });
  });

  test("writes outside the recorded scope are aborted too, except sign-in steps and --allow-read", () => {
    const r = new CaptureRecorder({ origin: "https://api.shop-backend.net", allowRead: ["search.example.net/1/indexes"] });
    const cart = { method: "POST", url: "https://www.shop.dk/api/cart", resourceType: "fetch" };
    expect(r.plan({ ...cart, headers: {}, postData: null })).toBeNull();
    expect(r.allowElsewhere(cart)).toBe(false);
    expect(r.blockedElsewhere).toEqual(["POST www.shop.dk/api/cart"]);
    expect(r.allowElsewhere({ method: "GET", url: "https://www.shop.dk/", resourceType: "document" })).toBe(true);
    expect(r.allowElsewhere({ method: "POST", url: "https://login.microsoftonline.com/common/oauth2/v2.0/token", resourceType: "fetch" })).toBe(true);
    expect(r.allowElsewhere({ method: "POST", url: "https://login.microsoftonline.com/common/login", resourceType: "document" })).toBe(true);
    expect(r.allowElsewhere({ method: "POST", url: "https://search.example.net/1/indexes/x/queries", resourceType: "fetch" })).toBe(true);
    expect(r.allowElsewhere({ method: "POST", url: "https://www.google-analytics.com/g/collect", resourceType: "ping" })).toBe(false);
    expect(r.allowElsewhere({ method: "POST", url: "data:text/plain,x", resourceType: "fetch" })).toBe(true);
  });

  test("--block: a part of a URL is never planned, wins over sign-in steps and --allow-read, and is listed redacted (#126)", () => {
    const site = "https://www.example.dk";
    const r = new CaptureRecorder({ origin: site, allowRead: ["/api/track"], block: ["/api/", "?format=", ".json"] });
    const never: RequestInfo[] = [
      req({ url: `${site}/api/customers/12345678` }),
      req({ url: `${site}/side?format=rss`, resourceType: "document" }),
      req({ url: `${site}/side.json` }),
      // --allow-read names it, and a grant_type form is a sign-in step: --block still wins.
      req({ url: `${site}/api/track`, method: "POST" }),
      req({ url: `${site}/api/token`, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, postData: Buffer.from("grant_type=password") }),
    ];
    for (const c of never) expect({ c: `${c.method} ${c.url}`, plan: r.plan(c) }).toEqual({ c: `${c.method} ${c.url}`, plan: null });
    expect(r.plan(req({ url: `${site}/apiary` }))).not.toBeNull();
    expect(r.blocks({ method: "POST", url: "https://cdn.other.net/api/collect" })).toBe("POST cdn.other.net/api/collect");
    expect(r.blocks({ method: "GET", url: `${site}/apiary` })).toBeUndefined();
    expect(r.blockedRedirect({ method: "GET", url: `${site}/api/after` })).toBe(true);
    expect(r.blockedRedirects).toEqual(["GET www.example.dk/api/after"]);
    expect(r.blocks({ method: "GET", url: `${site}/api/customers/12345678?email=a@b.dk` })).toBe("GET www.example.dk/api/customers/:id");
    expect(r.blockedRequests).toEqual(["GET www.example.dk/api/customers/:id", "POST cdn.other.net/api/collect"]);
    expect(JSON.stringify([r.blockedRequests, r.blockedRedirects])).not.toMatch(/12345678|a@b\.dk/);

    expect(blockedBy(`${site}/api/x`, ["/api/"])).toBe("/api/");
    expect(blockedBy("http://127.0.0.1:3000/api/x", ["127.0.0.1:3000/api/"])).toBe("127.0.0.1:3000/api/");
    expect(blockedBy("http://127.0.0.1:3000/api/x", ["127.0.0.1/api/"])).toBe("127.0.0.1/api/");
    expect(blockedBy("data:text/plain,/api/", ["/api/"])).toBeUndefined();
    // A `$` inside a query is a URL character (OData).
    expect(blockedBy("https://x.dk/odata?$format=json", ["?$format="])).toBe("?$format=");
  });

  test("an OAuth token request (a POST whose body has grant_type) is a sign-in step on any host (#85)", () => {
    const form = (url: string, extra: Partial<RequestInfo> = {}) =>
      req({
        url,
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        postData: Buffer.from("grant_type=authorization_code&code=c0de1234&code_verifier=v3r1f13r&client_id=web&redirect_uri=https%3A%2F%2Fwww.example.com%2Fcb"),
        ...extra,
      });
    // login.<site> is in scope but not declared: the token exchange is a fetch to a path no sign-in word names.
    const r = new CaptureRecorder({ origin });
    const exchange = r.plan(form("https://login.example.com/as/token.oauth2"))!;
    expect({ loginFlow: exchange.loginFlow, abort: r.shouldAbort(exchange) }).toEqual({ loginFlow: true, abort: false });
    expect([...r.signInHosts]).toEqual(["login.example.com"]);
    // A JSON refresh on the site's own API, and a token request on a host outside the Capture.
    const refresh = r.plan(post(`${origin}/api/oauth/v2`, { grant_type: "refresh_token", refresh_token: SECRETS.token }))!;
    expect(r.shouldAbort(refresh)).toBe(false);
    expect(r.allowElsewhere(form("https://idp.partner.net/as/token.oauth2"))).toBe(true);
    // Not a token request: no grant_type, or a grant_type that is only a word in the path.
    expect(r.shouldAbort(r.plan(post(`${origin}/api/grants`, { type: "account" }))!)).toBe(true);
    expect(r.shouldAbort(r.plan(post(`${origin}/api/grant_type`, {}))!)).toBe(true);
    expect(r.allowElsewhere(req({ url: "https://idp.partner.net/oauth/revoke", method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, postData: Buffer.from("token=abc") }))).toBe(false);
  });

  test("well-known eID and sign-in providers are login hosts without --login-host (#85)", () => {
    const r = new CaptureRecorder({ origin });
    for (const url of ["https://signicat-id.mitid.dk/std/method/acme/x1/api/initAuth", "https://acme.criipto.id/oauth2/authorize", "https://acme.eu.auth0.com/u/login", "https://acme.okta.com/api/v1/authn"]) {
      expect(r.inScope(url), url).toBe(true);
      const plan = r.plan(post(url))!;
      expect({ url, loginFlow: plan.loginFlow, abort: r.shouldAbort(plan) }).toEqual({ url, loginFlow: true, abort: false });
    }
    expect([...r.signInHosts].sort()).toEqual(["acme.criipto.id", "acme.eu.auth0.com", "acme.okta.com", "signicat-id.mitid.dk"]);
    // Only those domains: a look-alike is not one.
    expect(r.inScope("https://mitid.dk.example.net/api/initAuth")).toBe(false);
    expect(r.inScope("https://notmitid.dk/api/initAuth")).toBe(false);
    // Even there, a change to the account is no sign-in step.
    expect(r.shouldAbort(r.plan(post("https://acme.okta.com/api/v1/users/me/logout"))!)).toBe(true);
  });

  test("a write aborted on a host this tab navigated to names --login-host at once (#85)", () => {
    const r = new CaptureRecorder({ origin });
    r.notePageHost("https://idp.partner.net/start");
    r.notePageHost(`${origin}/home`);
    expect(r.signInSuspect("https://idp.partner.net/api/begin")).toBe("idp.partner.net");
    expect(r.signInSuspect("https://login.example.com/api/begin")).toBe("login.example.com"); // named like a sign-in host
    expect(r.signInSuspect(`${origin}/api/notes`)).toBeUndefined(); // the site's own host
    expect(r.signInSuspect("https://www.google-analytics.com/g/collect")).toBeUndefined();
    // The site's own subdomains: a page loaded there is just the site, so only a sign-in name makes one a suspect
    // (an explore walk submits forms on purpose, and every such write is aborted).
    r.notePageHost("https://shop.example.com/cart");
    expect(r.signInSuspect("https://shop.example.com/api/cart")).toBeUndefined();
    expect(r.signInSuspect("https://example.com/api/collect")).toBeUndefined();
    const declared = new CaptureRecorder({ origin, loginHosts: ["idp.partner.net"] });
    declared.notePageHost("https://idp.partner.net/start");
    expect(declared.signInSuspect("https://idp.partner.net/api/begin")).toBeUndefined();
  });

  test("an auth: \"none\" skill has no sign-in, so no host is a sign-in suspect (#272)", () => {
    const api = "https://api.search.example";
    const r = new CaptureRecorder({ origin: api, signIn: false });
    r.notePageHost("https://www.shop.example/products");
    expect(r.signInSuspect("https://www.shop.example/api/collect")).toBeUndefined();
    expect(r.signInSuspect("https://login.shop.example/api/begin")).toBeUndefined();
    const login = new CaptureRecorder({ origin: api });
    login.notePageHost("https://www.shop.example/products");
    expect(login.signInSuspect("https://www.shop.example/api/collect")).toBe("www.shop.example");
  });

  test("an auth: \"none\" skill gets no --login-host hint for a page load on a sign-in-named host (#272)", () => {
    const api = "https://api.search.example";
    const hintsOf = (signIn: boolean) => {
      const r = new CaptureRecorder({ origin: api, signIn });
      r.allowElsewhere(req({ url: "https://login.shop.example/authorize", resourceType: "document" }));
      const signInHosts = [...r.signInHosts];
      const hints = captureHints({ write: false, operations: [], signIn, loginHosts: [], signInHosts, suspects: [], blockedElsewhere: [], blockedRequests: [], blockedRedirects: [], sockets: [], explore: false });
      return { signInHosts, named: hints.some((h) => h.includes("--login-host")) };
    };
    expect(hintsOf(false)).toEqual({ signInHosts: [], named: false });
    expect(hintsOf(true)).toEqual({ signInHosts: ["login.shop.example"], named: true });
    // Nor when the hosts are handed in: the hint itself reads signIn.
    expect(captureHints({ write: false, operations: [], signIn: false, loginHosts: [], signInHosts: ["login.shop.example"], suspects: [], blockedElsewhere: [], blockedRequests: [], blockedRedirects: [], sockets: [], explore: false })).toEqual([]);
  });

  test("a path segment that is a value the page sent or received becomes :id", () => {
    const r = new CaptureRecorder({ origin });
    const get = (path: string, body: unknown) => {
      const plan = r.plan(req({ url: `${origin}${path}` }))!;
      r.record(plan, { response: { status: 200, headers: { "content-type": "application/json" }, body: json(body) } });
    };
    get("/u/mette-larsen/orders", { username: "mette-larsen", orders: [] });
    get("/search/Vesterbrogade", { hits: [{ address: "Vesterbrogade 1, 1620 København V" }] });
    get("/api/subscriptions/active", { subscriptions: [{ state: "Active" }] });
    get("/api/invoices", { invoices: [{ status: "paid" }] });
    const ops = r.operations();
    expect(ops.map((o) => o.operation)).toEqual(["GET /u/:id/orders", "GET /search/:id", "GET /api/subscriptions/active", "GET /api/invoices"]);
    const all = JSON.stringify(ops);
    for (const leak of ["mette", "Vesterbrogade"]) expect(all).not.toContain(leak);
    expect(r.redactValues("/search/Vesterbrogade")).toBe("/search/:id");
  });

  test("a page's text (a WebMCP tool's description, #247) loses each value seen, whole or as a capitalised word, and keeps the rest", () => {
    const r = new CaptureRecorder({ origin });
    const plan = r.plan(req({ url: `${origin}/api/me` }))!;
    r.record(plan, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ name: "Mette Larsen", email: "mette@example.dk", street: "Vesterbrogade 1", status: "paid" }) } });
    expect(r.redactText("Books a class for Mette Larsen (mette@example.dk), near Vesterbrogade. Only paid bookings.")).toBe("Books a class for :value (:value), near :value. Only :value bookings.");
    expect(r.redactText("Lists the user's notes.")).toBe("Lists the user's notes.");
  });

  test("a WebMCP tool's pattern holding a value seen in the Capture is redacted there, and check ignores patterns, so the inputSchema copied into the Contract is no Drift (#247)", () => {
    const r = new CaptureRecorder({ origin });
    const plan = r.plan(req({ url: `${origin}/api/me` }))!;
    r.record(plan, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ zone: "planted-zone-7" }) } });
    const live = { type: "object", properties: { zone: { type: "string", pattern: "^(planted-zone-7|other)$" } }, required: ["zone"] };
    const recorded = r.toolSchema(live);
    expect(JSON.stringify(recorded)).not.toContain("planted-zone-7");
    expect(recorded).toEqual({ type: "object", properties: { zone: { type: "string", pattern: "^(:value|other)$" } }, required: ["zone"] });
    expect(schemaDiff(recorded, live, "inputSchema")).toEqual([]);
  });

  test("a WebMCP tool's schema keeps only structural keywords, and a property name or required entry that is data (a value seen, or value-like) is not recorded and not compared by check (#247)", () => {
    const r = new CaptureRecorder({ origin });
    const plan = r.plan(req({ url: `${origin}/api/me` }))!;
    r.record(plan, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ first: "Plantedname", email: "planted@example.test" }) } });
    const live = {
      type: "object",
      $comment: "Filled for Plantedname",
      "x-vendor-note": "planted@example.test",
      errorMessage: "Plantedname must pick one",
      properties: {
        word: { type: "string", minLength: 1, maxLength: 40, format: "email", "x-hint": "Plantedname" },
        people: {
          type: "object",
          properties: { Plantedname: { type: "boolean" }, "planted@example.test": { type: "boolean" } },
          required: ["Plantedname"],
          additionalProperties: false,
        },
        when: { anyOf: [{ type: "string", format: "date" }, { type: "null" }], nullable: true },
        tags: { type: "array", items: { $ref: "#/$defs/tag" }, minItems: 0, maxItems: 5, uniqueItems: true },
      },
      required: ["word", "Plantedname"],
      $defs: { tag: { type: "string", examples: ["Plantedname"] } },
    };
    const recorded = r.toolSchema(live);
    const text = JSON.stringify(recorded);
    for (const planted of ["Plantedname", "planted@example.test", "$comment", "x-vendor-note", "errorMessage", "x-hint", "uniqueItems"]) expect(text).not.toContain(planted);
    expect(recorded).toEqual({
      type: "object",
      properties: {
        word: { type: "string", minLength: 1, maxLength: 40, format: "email" },
        people: { type: "object", properties: "2 names, not recorded", required: "a name, not recorded", additionalProperties: false },
        when: { anyOf: [{ type: "string", format: "date" }, { type: "null" }], nullable: true },
        tags: { type: "array", items: { $ref: "#/$defs/tag" }, minItems: 0, maxItems: 5 },
      },
      required: "2 names, not recorded",
      $defs: { tag: { type: "string" } },
    });
    expect(schemaDiff(recorded, live, "inputSchema")).toEqual([]);
    const changed = { ...live, properties: { ...live.properties, word: { type: "integer" } } };
    expect(schemaDiff(recorded, changed, "inputSchema").map((d) => `${d.path}:${d.code}`)).toEqual([
      "inputSchema.properties.word.type:changed",
      "inputSchema.properties.word.minLength:removed",
      "inputSchema.properties.word.maxLength:removed",
      "inputSchema.properties.word.format:removed",
    ]);
  });

  test("bearer claim names, response header names and Set-Cookie names are recorded, never their values", () => {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const jwt = `${b64({ alg: "HS256" })}.${b64({ sub: "99812345", account_ref: SECRETS.customerId, email: SECRETS.email, exp: 1700000000 })}.c2ln`;
    expect(bearerClaims(`Bearer ${jwt}`)).toEqual({
      type: "object",
      fields: { sub: { type: "string", format: "numeric" }, account_ref: { type: "string" }, email: { type: "string" }, exp: { type: "number" } },
    });
    expect(bearerClaims("Bearer opaque-token")).toBeUndefined();
    // Claim names are schema, never collapsed into a record (#86): dotted and namespaced names stay; a claim
    // name that is itself a value (an email) becomes :id. Nested objects keyed by data still collapse.
    const idp = `${b64({ alg: "RS256" })}.${b64({
      iss: "https://login.example.dk",
      sub: SECRETS.uuid,
      "pi.sri": "x7Yq",
      "https://example.dk/claims/roles": ["user"],
      ciam_id: SECRETS.customerId,
      individualId: "99812345",
      authorization_details: [{ type: "account", locations: ["x"] }],
      households: { [SECRETS.uuid]: "owner" },
      [SECRETS.email]: true,
    })}.c2ln`;
    const claims = bearerClaims(`Bearer ${idp}`) as { type: string; fields: Record<string, { type: string }> };
    expect(claims.type).toBe("object");
    expect(Object.keys(claims.fields)).toEqual(["iss", "sub", "pi.sri", "https://example.dk/claims/roles", "ciam_id", "individualId", "authorization_details", "households", ":id"]);
    expect(claims.fields.households!.type).toBe("record");
    expect(claims.fields[":id"]).toEqual({ type: "boolean" });
    assertNoSecrets(JSON.stringify(claims));
    expect(setCookieNames(`csrf_token=${SECRETS.cookie}; Path=/\nsid=x; HttpOnly`)).toEqual(["csrf_token", "sid"]);

    const r = new CaptureRecorder({ origin });
    const plan = r.plan(req({ url: `${origin}/`, resourceType: "document", headers: { authorization: `Bearer ${jwt}` } }))!;
    r.record(plan, {
      headers: { authorization: `Bearer ${jwt}` },
      response: { status: 200, headers: { "content-type": "text/html; charset=utf-8", "set-cookie": `csrf_token=${SECRETS.cookie}; Path=/`, "x-request-id": SECRETS.uuid }, body: Buffer.from("<html></html>") },
    });
    const [op] = r.operations();
    expect(op!.navigation).toBe(true);
    expect(Object.keys((op!.request.bearerClaims as { fields: object }).fields)).toEqual(["sub", "account_ref", "email", "exp"]);
    expect(op!.responses[0]).toEqual({
      status: 200,
      contentType: "text/html",
      headers: { "content-type": "text/html", "x-request-id": null },
      setCookies: ["csrf_token"],
      body: { kind: "html" },
    });
    assertNoSecrets(JSON.stringify(op));
    expect(JSON.stringify(op)).not.toContain(jwt);
  });

  test("requests to a declared login host are sign-in steps, reads included", () => {
    const r = new CaptureRecorder({ origin, loginHosts: ["login.example.com"] });
    expect(r.plan(req({ url: "https://login.example.com/u/login", resourceType: "document" }))!.calls[0]!.shape.loginFlow).toBe(true);
    expect(r.plan(req({ url: `${origin}/account`, resourceType: "document" }))!.calls[0]!.shape.loginFlow).toBeUndefined();
  });
});

describe("HTML outlines (#102)", () => {
  test("a declarative shadow root's content is outlined in place; JSON-LD with a raw line break in a string gets its Shape (#255, #267)", () => {
    const { outline } = htmlOutline(`<!doctype html><html><head><script type="application/ld+json">{"description":"${SECRETS.name}
${SECRETS.street}"}</script></head><body><div id="app"><template shadowrootmode="open"><h1 class="title">${SECRETS.name}</h1></template></div></body></html>`);
    assertNoSecrets(JSON.stringify(outline));
    expect(outline).toEqual([
      { tag: "script", attrs: ["type"], type: "application/ld+json", json: { type: "object", fields: { description: { type: "string" } } } },
      { tag: "div", id: "app", children: [{ tag: "h1", classes: ["title"], text: true }] },
    ]);
  });

  // A server-rendered list as a CGI script writes it (no </li>), with the planted values in text,
  // attribute values, a data-carrying id and class, and inline JSON.
  const page = `<!doctype html><html><head><title>${SECRETS.name}</title><meta name="x" content="${SECRETS.email}">
<script type="application/ld+json">{"name":"${SECRETS.name}","price":${SECRETS.amount}}</script><script>var t="${SECRETS.token}"</script>
<style>.a{}</style></head><body class="page">
<ul class="events" id="list">
<li class="event c-99812345" id="ev-${SECRETS.customerId}" data-id="${SECRETS.uuid}"><h2 class="title">${SECRETS.name}</h2><a href="/e/${SECRETS.customerId}" title="${SECRETS.street}">x</a>
<li class="event"><h2 class="title">${SECRETS.street}</h2><time datetime="2026-01-01">${SECRETS.phone}</time>
</ul><form><input type="hidden" name="csrf" value="${SECRETS.cookie}"></form><!-- ${SECRETS.email} --></body></html>`;

  test("tags, ids, classes and attribute names only; repeated siblings collapse; inline JSON is a Shape", () => {
    const { outline } = htmlOutline(page);
    assertNoSecrets(JSON.stringify(outline));
    expect(outline).toEqual([
      { tag: "script", attrs: ["type"], type: "application/ld+json", json: { type: "object", fields: { name: { type: "string" }, price: { type: "number" } } } },
      { tag: "script", jsVars: { t: { type: "string" } } },
      {
        tag: "body",
        classes: ["page"],
        children: [
          {
            tag: "ul",
            id: "list",
            classes: ["events"],
            children: [
              {
                tag: "li",
                id: ":id",
                classes: ["event"],
                attrs: ["data-id"],
                many: true,
                children: [
                  { tag: "h2", classes: ["title"], text: true },
                  { tag: "a", attrs: ["href", "title"], text: true },
                  { tag: "time", attrs: ["datetime"], text: true },
                ],
              },
            ],
          },
          { tag: "form", children: [{ tag: "input", attrs: ["name", "type", "value"], type: "hidden" }] },
        ],
      },
    ]);
  });

  test("ids and classes with a record number keep their pattern, not the number, and still collapse into a list (review)", () => {
    const archive = `<!doctype html><html><body class="page-id-45"><main>${[123, 124, 125].map((n) => `<article id="post-${n}" class="post post-${n}"><h2>x</h2></article>`).join("")}</main></body></html>`;
    const { outline } = htmlOutline(archive);
    expect(JSON.stringify(outline)).not.toMatch(/12[345]|45/);
    expect(outline).toEqual([
      { tag: "body", classes: ["page-id-:id"], children: [{ tag: "main", children: [{ tag: "article", id: "post-:id", classes: ["post", "post-:id"], many: true, children: [{ tag: "h2", text: true }] }] }] },
    ]);
  });

  test("siblings with different stable ids stay apart; content slugs in ids and classes are not recorded (review 3)", () => {
    const page = `<!doctype html><html><body><div id="header"><h1>Site</h1></div><div id="content"><article class="post category-jazz author-jensen tag-copenhagen" id="mit-foredrag-om-jazz"><h2>x</h2></article></div></body></html>`;
    const { outline } = htmlOutline(page);
    const text = JSON.stringify(outline);
    for (const v of ["jensen", "jazz", "copenhagen", "foredrag"]) expect(text).not.toContain(v);
    expect(outline.map((n) => [n.tag, n.id, n.many ?? false])).toEqual([["div", "header", false], ["div", "content", false]]);
    expect(outline[1]!.children![0]).toMatchObject({ tag: "article", id: ":id", classes: ["author-:id", "category-:id", "post", "tag-:id"] });
  });

  test("rows with alternating or numbered classes beside a shared one are one list (review 4, #1)", () => {
    const rows = Array.from({ length: 12 }, (_, i) => `<div class="views-row views-row-${i + 1} views-row-${i % 2 ? "even" : "odd"}"><h3>x</h3></div>`).join("");
    const { outline } = htmlOutline(`<div class="view-content">${rows}</div>`);
    expect(outline).toEqual([{ tag: "div", classes: ["view-content"], children: [{ tag: "div", classes: ["views-row"], many: true, children: [{ tag: "h3", text: true }] }] }]);
  });

  test("a prefix like user- or tag- is site code on its own; on a CMS record its value is left out (review 4, #4)", () => {
    const { outline } = htmlOutline('<div class="user-menu"><a>x</a></div><ul class="tag-list"><li>y</li></ul><p class="author-bio">z</p>');
    expect(outline.map((n) => n.classes)).toEqual([["user-menu"], ["tag-list"], ["author-bio"]]);
    const post = htmlOutline('<article class="post-123 post hentry author-jensen"><h2>x</h2></article>').outline[0]!;
    expect(post.classes).toEqual(["author-:id", "hentry", "post", "post-:id"]);
  });

  test("a long list does not use up the outline: what comes after it is still there (review 4, #6)", () => {
    const items = Array.from({ length: 500 }, (_, i) => `<li class="e"><div><h3 class="t">T</h3><p class="a">A</p><time datetime="d">d</time><a href="/x/${i}">l</a><span class="g">g</span><span class="h">h</span></div></li>`).join("");
    const o = htmlOutline(`<!doctype html><html><body><ul class="list">${items}</ul><nav class="pager"><a href="?page=2">2</a></nav></body></html>`);
    expect(o.truncated).toBeUndefined();
    expect(JSON.stringify(o.outline)).toContain('"pager"');
  });

  test("a huge page is cut short and says so", () => {
    // 5000 siblings that are really distinct (each a section with a stable id of its own) cannot collapse.
    const letters = (i: number) => i.toString(26).replace(/\d/g, (d) => "qrstuvwxyz"[Number(d)]!);
    const big = "<div>" + Array.from({ length: 5000 }, (_, i) => `<section id="s${letters(i)}"><b>x</b></section>`).join("") + "</div>";
    const o = htmlOutline(big);
    expect(o.truncated).toBe(true);
    expect(JSON.stringify(o).length).toBeLessThan(400_000);
  });

  test("HTML strings inside JSON: their paths, as in a Fingerprint, and their outlines", () => {
    const commands = [{ command: "settings", settings: { "100234": "<b>x</b>" } }, { command: "insert", data: `<div class="view"><h3>${SECRETS.name}</h3></div>` }];
    const found = htmlInJson(commands);
    assertNoSecrets(JSON.stringify(found));
    expect(found).toEqual([
      { path: "[].settings.{}", outline: [{ tag: "b", text: true }] },
      { path: "[].data", outline: [{ tag: "div", classes: ["view"], children: [{ tag: "h3", text: true }] }] },
    ]);
    expect(htmlInJson({ note: "a < b and c > d", tag: "<b>" })).toEqual([]);
  });

  test("the recorder marks a page load and a JSON answer with HTML strings html, with no values", () => {
    const origin = "https://www.shop.example";
    const r = new CaptureRecorder({ origin });
    const nav = r.plan(req({ url: `${origin}/events?q=${encodeURIComponent(SECRETS.name)}`, resourceType: "document" }))!;
    r.record(nav, { response: { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(page) } });
    const ajax = r.plan(req({ url: `${origin}/views/ajax`, resourceType: "xhr" }))!;
    r.record(ajax, { response: { status: 200, headers: { "content-type": "application/json" }, body: json([{ command: "insert", data: `<ul>${`<li>${SECRETS.name}</li>`.repeat(3)}</ul>` }]) } });
    const plain = r.plan(req({ url: `${origin}/api/me`, resourceType: "fetch" }))!;
    r.record(plain, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ name: SECRETS.name }) } });
    const ops = r.operations();
    assertNoSecrets(JSON.stringify(ops));
    expect(ops.map((o) => [o.operation, o.navigation ?? false, o.html ?? false])).toEqual([
      ["GET /events", true, true],
      ["GET /views/ajax", false, true],
      ["GET /api/me", false, false],
    ]);
    expect(ops[0]!.responses[0]!.body.kind).toBe("html");
    expect(ops[1]!.responses[0]!.htmlInJson).toEqual([{ path: "[].data", outline: [{ tag: "ul", children: [{ tag: "li", text: true, many: true }] }] }]);
    // A page's texts are never values the Capture redacts by: a link's label is often a route's name.
    const detail = r.plan(req({ url: `${origin}/events/4711`, resourceType: "document" }))!;
    r.record(detail, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<p>ok</p>") } });
    expect(r.operations().map((o) => o.operation)).toContain("GET /events/:id");
  });

  test("only a 2xx answer marks html: a JSON API's HTML error or bot-wall page does not (review 2)", () => {
    const origin = "https://www.shop.example";
    const r = new CaptureRecorder({ origin });
    for (const [status, type, body] of [[200, "application/json", json({ invoices: [] })], [403, "text/html", Buffer.from("<h1>Checking your browser</h1>")]] as const) {
      const p = r.plan(req({ url: `${origin}/api/invoices` }))!;
      r.record(p, { response: { status, headers: { "content-type": type }, body } });
    }
    expect(r.operations()[0]!.html).toBeUndefined();
  });

  test("labels of three words or more, from a page or from JSON, never redact a route (review 2)", () => {
    const origin = "https://www.shop.example";
    const r = new CaptureRecorder({ origin });
    const menu = r.plan(req({ url: `${origin}/api/menu` }))!;
    r.record(menu, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ items: ["Mobil og bredbånd", "TV og streaming"] }) } });
    const page = r.plan(req({ url: `${origin}/`, resourceType: "document" }))!;
    r.record(page, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from('<nav><a href="/produkter/kontakt-og-hjaelp-her">Kontakt og hjaelp her</a></nav>') } });
    for (const path of ["/produkter/mobil-og-bredband", "/produkter/tv-og-streaming", "/produkter/kontakt-og-hjaelp-her"]) {
      const p = r.plan(req({ url: `${origin}${path}` }))!;
      r.record(p, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ ok: true }) } });
    }
    expect(r.operations().map((o) => o.operation)).toEqual(["GET /api/menu", "GET /", "GET /produkter/mobil-og-bredband", "GET /produkter/tv-og-streaming", "GET /produkter/kontakt-og-hjaelp-her"]);
  });

  test("page texts never redact a route: a short label, or any label for a path's first segment (review)", () => {
    const origin = "https://www.shop.example";
    const r = new CaptureRecorder({ origin });
    const nav = `<nav><a href="/om-os">Om os</a><a href="/mine-regninger">Mine regninger</a><a href="/kontakt-og-hjaelp-her">Kontakt og hjaelp her</a></nav><h1>Koncert i parken</h1>`;
    const home = r.plan(req({ url: `${origin}/`, resourceType: "document" }))!;
    r.record(home, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(nav) } });
    for (const path of ["/om-os", "/mine-regninger", "/api/mine-regninger", "/kontakt-og-hjaelp-her", "/events/koncert-i-parken"]) {
      const p = r.plan(req({ url: `${origin}${path}`, resourceType: "fetch" }))!;
      r.record(p, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ ok: true }) } });
    }
    // A title's slug stays too: the agent renames such a segment to :id (add-task step 2), as for any value the Capture missed.
    expect(r.operations().map((o) => o.operation)).toEqual(["GET /", "GET /om-os", "GET /mine-regninger", "GET /api/mine-regninger", "GET /kontakt-og-hjaelp-her", "GET /events/koncert-i-parken"]);
  });

  describe("a detail page's slug, linked from a list on a page of the same Capture (#120)", () => {
    const origin = "https://www.shop.example";
    const TITLES = ["koncert-i-parken", "jazz-med-mette-larsen", "marked-paa-torvet-igen", "bogaften-i-kaelderen", "loppemarked-ved-soeerne", "sommerfest-for-alle", "foredrag-om-gamle-huse", "film-under-aaben-himmel", "kor-for-alle-aldre", "dans-til-den-lyse-dag", "quiz-paa-den-gamle-kro"];
    const list = (hrefs: string[]) => `<!doctype html><html><body class="header-width-full"><nav><a href="/om-os-og-huset">Om</a></nav><main><ul>${hrefs.map((h) => `<li><a href="${h}">x</a></li>`).join("")}</ul></main></body></html>`;
    /** A Capture of `pages`, each an HTML answer (a JSON one when it starts with `{` or `[`), and its REST Operations. */
    const captured = (pages: [string, string][]) => {
      const r = new CaptureRecorder({ origin });
      for (const [path, body] of pages) {
        const isJson = /^[{[]/.test(body);
        const p = r.plan(req({ url: `${origin}${path}`, resourceType: isJson ? "xhr" : "document", page: `${origin}${path}` }))!;
        r.record(p, { response: { status: 200, headers: { "content-type": isJson ? "application/json" : "text/html" }, body: Buffer.from(body) } });
      }
      const files = shapeFileNames(r.operations(), "www.shop.example");
      return { r, ops: r.operations(), hint: slugHint(r.operations(), files, (s) => r.isListedSlug(s)), all: JSON.stringify(r.operations()) + shapeFileNames(r.operations(), "www.shop.example").join() };
    };
    const detail = "<main><h1>x</h1></main>";

    test("becomes :id in the page load's Operation, path, pages and file name; a call that carries it is named in the hint", () => {
      const slugs = TITLES.slice(0, 3);
      const { r, ops, all } = captured([["/kalender", list(slugs.map((s) => `kalender/${s}/`))], [`/kalender/${slugs[0]}/`, detail], [`/kalender/${slugs[1]}/billetter`, detail]]);
      expect(ops.map((o) => o.operation)).toEqual(["GET /kalender", "GET /kalender/:id/", "GET /kalender/:id/billetter"]);
      for (const s of slugs) expect(all).not.toContain(s);
      expect(r.redactValues(`/kalender/${slugs[2]}`, true)).toBe("/kalender/:id");
      expect(r.redactValues(`/${slugs[2]}`, true)).toBe("/:id");
      const call = captured([["/kalender", list(slugs.map((s) => `kalender/${s}`))], [`/api/events/${slugs[1]}`, "{}"]]);
      expect(call.ops.map((o) => o.operation)).toEqual(["GET /kalender", `GET /api/events/${slugs[1]}`]);
      expect(call.hint).toContain(`GET /api/events/${slugs[1]} (GET-api-events-${slugs[1]}.shape.json)`);
    });

    test("a link may be absolute, relative to <base>, percent-encoded, or in HTML inside JSON", () => {
      const rows = `<div>${["a-b-c", "d-e-f", "g-h-i"].map((s) => `<article><a href="${origin}/events/${s}?x=1#top">x</a></article>`).join("")}</div>`;
      expect(captured([["/views/ajax", JSON.stringify([{ data: rows }])], ["/events/d-e-f", detail]]).ops.map((o) => o.operation)).toContain("GET /events/:id");
      const based = `<html><head><base href="/kultur/"></head><body><main>${["paa-vej-hjem", "e-f%2Dg", "h-i-j"].map((s) => `<p><a href="${s}">x</a></p>`).join("")}</main></body></html>`;
      expect(captured([["/", based], ["/kultur/e-f-g", detail]]).ops.map((o) => o.operation)).toContain("GET /kultur/:id");
    });

    test("never a short name, nor what a front page links to at the root: those are a site's sections", () => {
      const sections = ["indland", "udland", "kultur", "penge", "vejret", "sport", "politik", "viden", "lokalt", "reels"];
      expect(captured([["/nyheder", list(sections.map((s) => `/nyheder/${s}`))], ["/nyheder/kultur", detail]]).ops.map((o) => o.operation)).toContain("GET /nyheder/kultur");
      expect(captured([["/", list(TITLES.map((s) => `/${s}`))], [`/${TITLES[0]}`, detail]]).ops.map((o) => o.operation)).toContain(`GET /${TITLES[0]}`);
    });

    test("never from the site's chrome or another site, and a page's own list never redacts its routes", () => {
      const chrome = ["nav", "header", "footer", "aside", 'div class="main-menu"', 'ul class="breadcrumb"'].map((t) => `<${t}>${TITLES.slice(0, 3).map((s) => `<a href="/info/${s}">x</a>`).join("")}</${t.split(" ")[0]}>`).join("");
      const other = TITLES.slice(0, 3).map((s) => `<a href="https://elsewhere.example/info/${s}">x</a>`).join("");
      const junk = ['<a href="mailto:a@b.dk">', '<a href="javascript:void(0)">', '<a href="http://[">', "<a>", '<a href="#top">'].map((a) => `${a}x</a>`).join("");
      expect(captured([["/", `<body>${chrome}<main>${other}${junk}</main></body>`], [`/info/${TITLES[0]}`, detail]]).ops.map((o) => o.operation)).toEqual(["GET /", `GET /info/${TITLES[0]}`]);
      // Two linked pages are no list.
      expect(captured([["/", list(TITLES.slice(0, 2).map((s) => `/info/${s}`))], [`/info/${TITLES[0]}`, detail]]).ops.map((o) => o.operation)).toContain(`GET /info/${TITLES[0]}`);
    });

    test("two API methods named like linked help pages stay two Operations (review)", () => {
      const help = ["skift-dit-abonnement", "opsig-dit-abonnement", "flyt-dit-abonnement"];
      const r = new CaptureRecorder({ origin, allowWrite: true, writeOp: "POST /api/opsig-dit-abonnement" });
      const page = r.plan(req({ url: `${origin}/hjaelp`, resourceType: "document" }))!;
      r.record(page, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(list(help.map((s) => `/hjaelp/${s}`))) } });
      for (const s of help.slice(0, 2)) {
        const post = r.plan(req({ url: `${origin}/api/${s}`, method: "POST", resourceType: "fetch" }))!;
        r.record(post, { aborted: r.shouldAbort(post) });
      }
      expect(r.operations().map((o) => o.operation)).toEqual(["GET /hjaelp", "POST /api/skift-dit-abonnement", "POST /api/opsig-dit-abonnement"]);
      expect(r.wrote).toBe("POST /api/opsig-dit-abonnement");
    });

    test("a list item's own header is content, a menu inside the content is not (review)", () => {
      const slugs = TITLES.slice(0, 3);
      const cards = (html: (s: string) => string) => captured([["/k", `<body><main>${slugs.map(html).join("")}</main></body>`], [`/k/${slugs[0]}`, detail]]).ops.map((o) => o.operation);
      expect(cards((s) => `<article><header class="entry-header"><h2><a href="/k/${s}">x</a></h2></header></article>`)).toContain("GET /k/:id");
      expect(cards((s) => `<div class="card"><div class="card-header"><a href="/k/${s}">x</a></div></div>`)).toContain("GET /k/:id");
      expect(cards((s) => `<a class="nav-link" href="/k/${s}">x</a>`)).toContain(`GET /k/${slugs[0]}`);
      expect(cards((s) => `<ul class="menu"><li><a href="/k/${s}">x</a></li></ul>`)).toContain(`GET /k/${slugs[0]}`);
    });

    // Deep enough to overflow a recursive walk. Parsing it is what takes the time (parse5 is quadratic in the depth).
    test("a page nested thousands deep is walked like any other (review)", () => {
      const slugs = new LinkedSlugs();
      const links = TITLES.slice(0, 3).map((s) => `<a href="/k/${s}">x</a>`).join("");
      slugs.addPage(`${"<div>".repeat(30_000)}${links}`, origin, () => true);
      expect(slugs.has(TITLES[0]!)).toBe(true);
    }, 60_000);

    test("wrote and blockedElsewhere are redacted like the Operations they name", () => {
      const r = new CaptureRecorder({ origin, allowWrite: true });
      const me = r.plan(req({ url: `${origin}/api/me` }))!;
      r.record(me, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ username: "mette-larsen" }) } });
      r.noteGesture(TAB);
      const post = r.plan(req({ url: `${origin}/api/users/mette-larsen/follow`, method: "POST" }))!;
      expect(r.shouldAbort(post)).toBe(false);
      r.record(post, {});
      r.allowElsewhere({ method: "POST", url: "https://cart.example.net/add/mette-larsen", resourceType: "fetch" });
      expect(r.wrote).toBe("POST /api/users/:id/follow");
      expect(r.operations().map((o) => o.operation)).toContain(r.wrote!);
      expect(r.blockedElsewhere).toEqual(["POST cart.example.net/add/:id"]);
    });

    test("a page load that may still hold one is named in a hint, with every place that holds it", () => {
      const { hint } = captured([["/kalender", detail], [`/kalender/${TITLES[0]}`, detail], ["/mine-regninger", detail], ["/api/get-my-plan", "{}"]]);
      for (const s of [`GET /kalender/${TITLES[0]} (GET-kalender-${TITLES[0]}.shape.json)`, "startPath", "wrote", "pages", "grep -r"]) expect(hint).toContain(s);
      // A two-word route and an API's method name are left alone.
      expect(hint).not.toMatch(/mine-regninger|get-my-plan/);
      expect(captured([["/kalender", detail]]).hint).toBeUndefined();
    });
  });

  test("html marks only an answer whose HTML carries data: not a SPA's empty shell, not a JSON API with a rich-text field (review)", () => {
    const origin = "https://www.shop.example";
    const r = new CaptureRecorder({ origin });
    const shell = r.plan(req({ url: `${origin}/account`, resourceType: "document" }))!;
    r.record(shell, { response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from('<!doctype html><html><head><script src="/app.js"></script></head><body><div id="root"></div></body></html>') } });
    const products = r.plan(req({ url: `${origin}/api/products` }))!;
    const items = [1, 2, 3].map((id) => ({ id, name: "n", price: 10.5, sku: "s-1", descriptionHtml: "<p>Fin <b>vare</b></p>" }));
    r.record(products, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ items, total: 3, page: 1 }) } });
    const views = r.plan(req({ url: `${origin}/views/ajax`, resourceType: "xhr" }))!;
    const rows = Array.from({ length: 10 }, () => '<li class="row"><h3 class="t">Titel</h3><time datetime="2026-01-01">1. jan</time></li>').join("");
    r.record(views, { response: { status: 200, headers: { "content-type": "application/json" }, body: json([{ command: "settings", settings: { pager: 0 } }, { command: "insert", data: `<ul class="rows">${rows}</ul>` }]) } });
    const ops = r.operations();
    expect(ops.map((o) => [o.operation, o.html ?? false])).toEqual([
      ["GET /account", false],
      ["GET /api/products", false],
      ["GET /views/ajax", true],
    ]);
    // The HTML strings are still listed, for an agent that needs them.
    expect(ops[1]!.responses[0]!.htmlInJson?.map((e) => e.path)).toEqual(["items[].descriptionHtml"]);
  });

  const flat = (nodes: HtmlNode[]): HtmlNode[] => nodes.flatMap((n) => [n, ...flat(n.children ?? [])]);
  const scripts = (html: string) => flat(htmlOutline(html).outline).filter((n) => n.tag === "script");

  test("an inline script's JSON literals assigned to variables are Shapes by name, never values (#112)", () => {
    const page = `<!doctype html><html><head><script src="/app.js"></script><script>var t="${SECRETS.token}"</script></head><body><h1>x</h1>
<script>var cfg = {"key":"${SECRETS.token}"}; let recurringEvents = [{"title":"${SECRETS.name}","start":"2026-01-01"}]; var notJson = {a: "${SECRETS.email}"}; var dataLayer = []; var x_12345678 = {"a":1}; var __proto__ = {"a":1}; window.__STATE__ = {"n":${SECRETS.amount}}</script>
<script type="text/template"><p>${SECRETS.street}</p></script></body></html>`;
    const { outline } = htmlOutline(page);
    assertNoSecrets(JSON.stringify(outline));
    const found = scripts(page);
    // The src script and the text/template one get no node; the head's holds a single value (#256).
    expect(found).toHaveLength(2);
    expect(found[0]!.jsVars).toEqual({ t: { type: "string" } });
    const jsVars = found[1]!.jsVars!;
    expect(Object.getPrototypeOf(jsVars)).toBe(Object.prototype);
    expect(Object.keys(jsVars)).toEqual(["cfg", "recurringEvents", "dataLayer", "__STATE__"]);
    expect(jsVars).toEqual({
      cfg: { type: "object", fields: { key: { type: "string" } } },
      recurringEvents: { type: "array", items: { type: "object", fields: { title: { type: "string" }, start: { type: "string", format: "date" } } } },
      dataLayer: { type: "array" },
      __STATE__: { type: "object", fields: { n: { type: "number" } } },
    });
    expect(found[1]!.jsVarsRepeated).toBeUndefined();
  });

  test("an inline script's JSON.parse payloads and single values are Shapes by name, never values (#256)", () => {
    const payload = JSON.stringify(JSON.stringify({ loaderData: { items: [{ title: SECRETS.name }] } }));
    const page = `<h1>x</h1><script>window.__staticRouterHydrationData = JSON.parse(${payload}); window.objectsInList = 83; var label = "${SECRETS.token}"; var state = null;</script><script>window.state = {"n":1}</script>`;
    const { outline } = htmlOutline(page);
    assertNoSecrets(JSON.stringify(outline));
    const found = scripts(page);
    const jsVars: Record<string, unknown> = Object.assign({}, ...found.map((n) => n.jsVars));
    expect(jsVars).toEqual({
      __staticRouterHydrationData: { type: "object", fields: { loaderData: { type: "object", fields: { items: { type: "array", items: { type: "object", fields: { title: { type: "string" } } } } } } } },
      objectsInList: { type: "number" },
      label: { type: "string" },
      state: { type: "object", fields: { n: { type: "number" } } },
    });
    expect(found.filter((n) => n.jsVarsRepeated)).toEqual([]);
  });

  test("an inline script's literal or value that the statement goes on after has no Shape; a next line starting with `,` or `++` ends the value (#313)", () => {
    const found = scripts('<h1>x</h1><script>var list = [1].concat(more); window.cfg = {"a":1}\n  .a; var total = 5\n  , other = 2\nvar count = 1\n++i</script>');
    const jsVars: Record<string, unknown> = Object.assign({}, ...found.map((n) => n.jsVars));
    expect(jsVars).toEqual({ total: { type: "number" }, count: { type: "number" } });
  });

  test("a name the page assigns a JSON literal to more than once is marked jsVarsRepeated (#112)", () => {
    const found = scripts('<p>x</p><script>function a(){ const data = {"x":1} }</script><script>var data = {"y":[1]}; var once = [1]</script>');
    // The two sibling scripts collapse into one node, as any repeated sibling does: only the count tells them apart.
    expect(found.map((n) => [Object.keys(n.jsVars ?? {}), n.jsVarsRepeated])).toEqual([[["data", "once"], ["data"]]]);
    expect(scripts('<script>function a(){ const data = {"x":1} } function b(){ const data = {"y":2} }</script><div><script>var once = [1]</script></div>').map((n) => n.jsVarsRepeated)).toEqual([["data"], undefined]);
    // Two scripts with one signature collapse; the merged node keeps both names and the marker.
    const merged = mergeOutlines([{ tag: "script", jsVars: { a: { type: "array" } }, jsVarsRepeated: ["a"] }], [{ tag: "script", jsVars: { a: { type: "array", items: { type: "number" } }, b: { type: "null" } }, jsVarsRepeated: ["b"] }]);
    expect(merged).toEqual([{ tag: "script", jsVars: { a: { type: "array", items: { type: "number" } }, b: { type: "null" } }, jsVarsRepeated: ["a", "b"] }]);
    // A name that Object.prototype also has is merged as the variable it is.
    expect(mergeOutlines([{ tag: "script", jsVars: { toString: { type: "array" as const } } }], [{ tag: "script", jsVars: { a: { type: "null" } } }])[0]!.jsVars).toEqual({ toString: { type: "array" as const }, a: { type: "null" as const } });
  });

  test("a SPA shell whose only script holds a variable's literal is still no data (#112 leaves outlineHasData alone)", () => {
    expect(outlineHasData(htmlOutline('<div id="root"></div><script>window.__STATE__ = {"events":[1]}</script>').outline)).toBe(false);
  });

  test("the fixture's front page outlines its QUERIES literal and its single-value constants; the rest of its script is not JSON (#112, #256)", () => {
    const found = scripts(accountPage("none"));
    expect(found.map((n) => Object.keys(n.jsVars ?? {}))).toEqual([["QUERIES", "AUTH", "CLIENT_ID", "NOTE_ARG", "bearer", "accountId", "STORE"]]);
  });

  test("the first assignment of a name in a script decides, as at runtime: one that is no JSON leaves no Shape, and every one counts (#112)", () => {
    // One script: init code's literal comes first, so a jsVar field could never read the later JSON one.
    expect(scripts('<h1>K</h1><script>function init(){ const data = {el: "#cal"}; } var data = [{"title":"a"}];</script>')).toEqual([]);
    // Two scripts: the later one's Shape stays, marked repeated, so the draft says to narrow css to it.
    const found = scripts('<h1>K</h1><script>function init(){ const events = {el: "#cal"}; }</script><script id="cal-js-extra">var events = [{"title":"a","start":"2026-01-01"}];</script>');
    expect(found.map((n) => [n.id, Object.keys(n.jsVars ?? {}), n.jsVarsRepeated])).toEqual([["cal-js-extra", ["events"], ["events"]]]);
    // A JSON literal first and another literal after it: the first is what a jsVar field reads.
    expect(scripts('<script>var data = [1]; function f(){ const data = {a: 1}; }</script>').map((n) => [n.jsVars, n.jsVarsRepeated])).toEqual([[{ data: { type: "array", items: { type: "number" } } }, ["data"]]]);
  });
});

describe("WebSockets (#90)", () => {
  const origin = "https://www.shop.example";

  test("every socket a page opens, on any host, is listed: path redacted like a REST path, query dropped, frames counted, merged once redacted", () => {
    const r = new CaptureRecorder({ origin });
    r.plan(req({ url: `${origin}/api/search?query=Fjordkaffe&near=Kaffegrisen` }));
    const live = r.noteSocket("wss://www.shop.example/live/99812345/stream?token=tok_live_abcdef", `${origin}/app`);
    r.noteFrame(live, "sent");
    r.noteFrame(live, "received");
    r.noteFrame(live, "received");
    const again = r.noteSocket("wss://www.shop.example/live/12345678/stream", `${origin}/other`);
    r.noteFrame(again, "received");
    r.noteFrame(again, "dropped");
    r.noteSocket("wss://www.shop.example/rooms/Fjordkaffe", `${origin}/app`);
    r.noteSocket("wss://www.shop.example/rooms/Kaffegrisen", `${origin}/app`);
    // A chat widget's socket on another host, opened from a page off the site, outside the page's scripts (a Web Worker).
    r.noteUnrouted(r.noteSocket("wss://widget.chat.example/socket", "https://elsewhere.example/x"));
    expect(r.sockets()).toEqual([
      { host: "www.shop.example", path: "/live/:id/stream", pages: ["/app", "/other"], sent: 1, received: 3, dropped: 1 },
      { host: "www.shop.example", path: "/rooms/:id", pages: ["/app"], sent: 0, received: 0, dropped: 0 },
      { host: "widget.chat.example", path: "/socket", pages: [], sent: 0, received: 0, dropped: 0, unstopped: true },
    ]);
    expect(JSON.stringify(r.sockets())).not.toMatch(/tok_live|99812345|12345678|Fjordkaffe|Kaffegrisen/);
    // With --write nothing is dropped, so a socket the Capture cannot reach is no exception.
    const write = new CaptureRecorder({ origin, allowWrite: true });
    write.noteUnrouted(write.noteSocket("wss://widget.chat.example/socket"));
    expect(write.sockets()).toEqual([{ host: "widget.chat.example", path: "/socket", pages: [], sent: 0, received: 0, dropped: 0 }]);
  });

  test("a read Capture drops what a page sends over a WebSocket after a click, key press or submit, until the next page load; not on a login host, not with --write", () => {
    const r = new CaptureRecorder({ origin, loginHosts: ["auth.partner.net"] });
    const url = "wss://www.shop.example/live";
    expect(r.dropsFrame(url, TAB)).toBe(false);
    r.noteGesture(TAB);
    expect(r.dropsFrame(url, TAB)).toBe(true);
    expect(r.dropsFrame("wss://chat.other.net/ws", TAB)).toBe(true);
    expect(r.dropsFrame("wss://auth.partner.net/ws", TAB)).toBe(false);
    expect(r.dropsFrame("wss://acme.okta.com/ws", TAB)).toBe(false);
    r.noteNavigation(TAB);
    expect(r.dropsFrame(url, TAB)).toBe(false);
    const write = new CaptureRecorder({ origin, allowWrite: true });
    write.noteGesture(TAB);
    expect(write.dropsFrame(url, TAB)).toBe(false);
  });

  test("gestures count per page: a click in one page drops none of another's frames, and a page load starts over only in its own page (review)", () => {
    const r = new CaptureRecorder({ origin });
    const url = "wss://www.shop.example/live";
    const other = { tab: "second" };
    r.noteGesture(TAB);
    expect(r.dropsFrame(url, TAB)).toBe(true);
    expect(r.dropsFrame(url, other)).toBe(false);
    r.noteNavigation(other);
    expect(r.dropsFrame(url, TAB)).toBe(true);
    // A socket whose page the Capture does not know: any page's click counts.
    expect(r.dropsFrame(url, undefined)).toBe(true);
    r.noteNavigation(TAB);
    expect(r.dropsFrame(url, TAB)).toBe(false);
    expect(r.dropsFrame(url, undefined)).toBe(false);

    // --write: the write after a click goes through from that page only; another page's load leaves the click standing.
    const w = new CaptureRecorder({ origin, allowWrite: true });
    const save = (tab: object | undefined) => req({ url: `${origin}/api/settings`, method: "POST", postData: json({}), headers: { "content-type": "application/json" }, tab });
    w.noteGesture(TAB);
    expect(w.shouldAbort(w.plan(save(other))!)).toBe(true);
    expect(w.shouldAbort(w.plan(save(undefined))!)).toBe(true);
    w.noteNavigation(other);
    expect(w.shouldAbort(w.plan(save(TAB))!)).toBe(false);
  });

  test("a hint when a socket carried frames to the page, and when one was beyond the Capture's reach; none for a socket that carried nothing", () => {
    const facts = { write: false, operations: [], loginHosts: [], signInHosts: [], suspects: [], blockedElsewhere: [], blockedRequests: [], blockedRedirects: [], explore: false };
    const socket = { host: "www.shop.example", path: "/_stcore/stream", pages: ["/"], sent: 1, received: 3, dropped: 0 };
    const hints = captureHints({ ...facts, sockets: [socket] }).filter((h) => h.includes("WebSocket"));
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("www.shop.example/_stcore/stream");
    expect(hints[0]).toContain("cannot build Contracts");
    for (const sockets of [[], [{ ...socket, received: 0 }]]) expect(captureHints({ ...facts, sockets }).join("\n")).not.toContain("WebSocket");
    const unstopped = captureHints({ ...facts, sockets: [{ ...socket, received: 0, unstopped: true as const }] }).filter((h) => h.includes("WebSocket"));
    expect(unstopped).toHaveLength(1);
    expect(unstopped[0]).toContain("unstopped");
  });
});

describe("client-identification headers (#250)", () => {
  test("#250: client-identification headers the frontend sent (apollographql-*, x-*client*) get a hint naming them for site.ts headers, before the bot-block ladder; none once site.ts sends them", () => {
    const origin = "https://www.shop.example";
    const r = new CaptureRecorder({ origin });
    const sent = (headers: Record<string, string>, operationName: string) =>
      r.record(r.plan(req({ url: `${origin}/graphql`, method: "POST", headers: { "content-type": "application/json", ...headers }, postData: json({ operationName, query: `query ${operationName} { x }` }) }))!, {
        response: { status: 200, headers: { "content-type": "application/json" }, body: json({ data: { x: 1 } }) },
      });
    sent({ "apollographql-client-name": "shop-web", "apollographql-client-version": "4.2.0", "X-Shop-Client": "web" }, "listEvents");
    // Headers that carry a value per request or per device, not the app's name: never pinned in site.ts.
    sent({ "x-request-id": SECRETS.uuid, "x-client-data": "abc", "x-client-transaction-id": "t", "x-client-uuid": SECRETS.uuid, "x-client-ip": "1", "x-client-sku": "s", "x-client-current-telemetry": "c", "x-ms-client-request-id": "r" }, "listCategories");
    // site.headers reaches only the origin: a call to another host of the site does not count.
    r.record(r.plan(req({ url: "https://api.shop.example/graphql", method: "POST", headers: { "content-type": "application/json", "x-other-client": "web" }, postData: json({ operationName: "elsewhere", query: "query elsewhere { x }" }) }))!, {
      response: { status: 200, headers: { "content-type": "application/json" }, body: json({ data: { x: 1 } }) },
    });
    const facts = { origin, write: false, operations: r.operations(), loginHosts: [], signInHosts: [], suspects: [], blockedElsewhere: [], blockedRequests: [], blockedRedirects: [], sockets: [], explore: false };
    const hint = captureHints(facts).filter((h) => h.includes("client-identification"));
    expect(hint).toHaveLength(1);
    expect(hint[0]).toContain("(apollographql-client-name, apollographql-client-version, x-shop-client)");
    for (const name of ["x-request-id", "x-client-data", "x-client-transaction-id", "x-client-uuid", "x-client-ip", "x-client-sku", "x-client-current-telemetry", "x-ms-client-request-id", "x-other-client"]) {
      expect(hint[0]).not.toContain(name);
    }
    expect(hint[0]).toContain("site.ts headers");
    expect(hint[0]).toContain("403 with an empty body");
    expect(hint[0]).toContain("fix.md#2c-a-bot-block");
    assertNoSecrets(hint[0]!);
    expect(hint[0]).not.toContain("shop-web");
    // Already in site.ts headers (any case): no hint for those.
    const declared = captureHints({ ...facts, siteHeaders: ["Apollographql-Client-Name", "apollographql-client-version", "x-shop-client"] });
    expect(declared.join("\n")).not.toContain("client-identification");
  });
});

describe("login.tokenRequest (#215)", () => {
  const origin = "https://www.shop.example";
  const facts = { write: false, loginHosts: [], signInHosts: ["login.idp.example"], suspects: [], blockedElsewhere: [], blockedRequests: [], blockedRedirects: [], sockets: [], explore: false };
  const bearer = { authorization: `Bearer ${SECRETS.token}`, "content-type": "application/json" };

  /** A start page that signs in, loads its data over GraphQL, and only then asks who the user is. */
  function signedInPage() {
    const r = new CaptureRecorder({ origin, loginHosts: ["login.idp.example"] });
    const send = (info: RequestInfo, body: unknown = {}) =>
      r.record(r.plan(info)!, { response: { status: 200, headers: { "content-type": "application/json" }, body: json(body) } });
    send(req({ url: `${origin}/account`, resourceType: "document" }));
    send(req({ url: "https://login.idp.example/userinfo", headers: bearer }));
    send(req({ url: `${origin}/oauth/token`, method: "POST", postData: Buffer.from("grant_type=authorization_code"), headers: { "content-type": "application/x-www-form-urlencoded" } }));
    send(req({ url: `${origin}/api/session/post-login`, method: "POST", postData: json({}), headers: bearer }));
    send(req({ url: `${origin}/api/config` }));
    send(req({ url: `${origin}/graphql`, method: "POST", headers: bearer, postData: json({ operationName: "orders", query: "query orders { orders { id } }" }) }), { data: { orders: [] } });
    send(req({ url: `${origin}/api/me`, headers: bearer }), { id: SECRETS.customerId });
    return { operations: r.operations(), sentUrl: (op: OperationShape) => r.sentUrl(op) };
  }

  test("a tokenRequest that misses the first request carrying an authorization header gets a hint naming that request", () => {
    const { operations, sentUrl } = signedInPage();
    const hints = captureHints({ ...facts, operations, sentUrl, tokenRequest: "/api/me" }).filter((h) => h.includes("tokenRequest"));
    expect(hints).toHaveLength(1);
    // The first authorized read, not the sign-in steps before it, the login host's call, or the later /api/me.
    expect(hints[0]).toContain("www.shop.example/graphql");
    expect(hints[0]).toContain("orders");
    expect(hints[0]).toContain("reference/add-skill.md");
    assertNoSecrets(hints[0]!);
  });

  test("no hint when tokenRequest matches that request (a substring or a RegExp), without a tokenRequest, or when no request carried one", () => {
    const { operations, sentUrl } = signedInPage();
    for (const tokenRequest of ["/graphql", /\/graphql$/, undefined])
      expect(captureHints({ ...facts, operations, sentUrl, tokenRequest }).join("\n")).not.toContain("tokenRequest");
    const anonymous = operations.map((op) => ({ ...op, request: { ...op.request, headers: {} } }));
    expect(captureHints({ ...facts, operations: anonymous, sentUrl: () => `${origin}/graphql`, tokenRequest: "/api/me" }).join("\n")).not.toContain("tokenRequest");
  });

  test("tokenRequest is compared with the request's URL as sent (port, query, an id in its path, http), never written anywhere (review)", () => {
    const local = "http://127.0.0.1:4311";
    const r = new CaptureRecorder({ origin: local });
    for (const url of [`${local}/users/42/token?fields=name`, `${local}/api/me?fields=name`])
      r.record(r.plan(req({ url, headers: bearer }))!, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({}) } });
    const operations = r.operations();
    const hint = (tokenRequest: string | RegExp, sentUrl?: (op: (typeof operations)[number]) => string | undefined) =>
      captureHints({ ...facts, signInHosts: [], operations, tokenRequest, sentUrl }).filter((h) => h.includes("tokenRequest"));
    const sentUrl = (op: (typeof operations)[number]) => r.sentUrl(op);
    for (const tokenRequest of ["/users/42/token", "?fields=", `${local}/users/`, /^http:\/\/127\.0\.0\.1:4311\/users\/\d+\/token/]) expect(hint(tokenRequest, sentUrl)).toEqual([]);
    expect(hint("/api/me", sentUrl)).toHaveLength(1);
    // No URL to compare with: no hint rather than a wrong one.
    expect(hint("/api/me")).toEqual([]);
    expect(JSON.stringify(operations)).not.toContain("fields=name");
    expect(JSON.stringify(operations)).not.toContain("/42/");
  });
});

describe("--block hint (review, #126)", () => {
  const facts = { write: false, operations: [], loginHosts: [], signInHosts: [], suspects: [], blockedElsewhere: [], blockedRedirects: [], sockets: [], explore: false };

  test("a request --block aborted gets a hint: the page may have needed it, answer it inside the page with page.route and a reload", () => {
    const hints = captureHints({ ...facts, blockedRequests: ["GET www.shop.example/api/me"] }).filter((h) => h.includes("blockedRequests"));
    expect(hints).toHaveLength(1);
    for (const part of ["page.route(", "fulfill", "page.reload()", "never reaches the site", "reference/add-task.md"]) expect(hints[0]).toContain(part);
    expect(captureHints({ ...facts, blockedRequests: [] }).join("\n")).not.toContain("blockedRequests");
  });
});

describe("a failed --script's error and calls without an answer (#269, #291)", () => {
  test("scriptFailure keeps the first line and names the element that intercepts a click by tag, id and classes, once, never its text (#291)", () => {
    const dim = (s: string) => `\u001b[2m${s}\u001b[22m`;
    const intercept = dim(`      - <div id="consent" class="cookie-banner c-1234567 open" data-user="${SECRETS.email}">${SECRETS.name}</div> intercepts pointer events`);
    const out = scriptFailure(["click: Timeout 1500ms exceeded.", "Call log:", dim("  - waiting for getByText('Filter')"), intercept, intercept, dim("    - retrying click action")].join("\n"));
    expect(out.startsWith("click: Timeout 1500ms exceeded.")).toBe(true);
    expect(out).toContain('(<div id="consent" class="cookie-banner open"> intercepts pointer events: something covers the target, such as a cookie banner; accept or close it in the script first');
    expect(out.split("intercepts pointer events").length).toBe(2);
    expect(out).not.toContain("\u001b");
    assertNoSecrets(out);
    expect(scriptFailure(`click: Timeout\n  - <section id="${SECRETS.uuid}"> intercepts pointer events`)).toContain('<section id=":id"> intercepts');
    expect(scriptFailure("nope\n  at x")).toBe("nope");
  });

  test("scriptFailure names the root of the covering subtree, not the child the click hit (#291)", () => {
    const line = '      - <span class="text">Accept</span> from <div id="consent" class="cookie-banner">\u2026</div> subtree intercepts pointer events';
    const out = scriptFailure(`click: Timeout 1500ms exceeded.\nCall log:\n${line}`);
    expect(out).toContain('(<div id="consent" class="cookie-banner"> intercepts pointer events');
    expect(out).not.toContain("<span");
    expect(scriptFailure('click: Timeout\n  - <img src="x"/> from <aside class="promo">\u2026</aside> subtree intercepts pointer events')).toContain('(<aside class="promo"> intercepts');
  });

  test("scriptFailure redacts a covering element's id and classes as an HTML outline does: a CMS value, a record number, a slug id (#291)", () => {
    const out = scriptFailure('click: Timeout\n  - <div id="mit-foredrag-om-jazz" class="hentry author-jensen post-123 col-md-6"></div> intercepts pointer events');
    expect(out).toContain('<div id=":id" class="hentry author-:id post-:id col-md-6"> intercepts');
    expect(out).not.toContain("jensen");
  });

  test("scriptFailure adds a note for a request or response wait that timed out (#269)", () => {
    const line = 'waitForResponse: Timeout 30000ms exceeded while waiting for event "response"';
    const out = scriptFailure(line);
    expect(out.startsWith(line)).toBe(true);
    expect(out).toContain("before the --script starts");
    expect(out).toContain("only after an action the script takes itself");
    expect(scriptFailure('waitForEvent: Timeout 500ms exceeded while waiting for event "request"\n=== logs ===')).toContain("before the --script starts");
    expect(scriptFailure("page.waitForSelector: Timeout 3000ms exceeded.")).not.toContain("before the --script starts");
  });

  test("an Operation recorded without its answer gets a hint naming it; an answered, aborted or event-stream one does not (#269)", () => {
    const origin = "https://www.shop.example";
    const r = new CaptureRecorder({ origin });
    r.record(r.plan(req({ url: `${origin}/api/profile` }))!, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ ok: true }) } });
    r.record(r.plan(req({ url: `${origin}/api/search` }))!, { headers: {} });
    r.record(r.plan(req({ url: `${origin}/api/collect`, method: "POST", postData: json({}) }))!, { aborted: true });
    r.record(r.plan(req({ url: `${origin}/api/live`, resourceType: "eventsource" }))!, { headers: {} });
    const facts = { write: false, loginHosts: [], signInHosts: [], suspects: [], blockedElsewhere: [], blockedRequests: [], blockedRedirects: [], sockets: [], explore: false };
    const lost = () => captureHints({ ...facts, operations: r.operations() }).filter((h) => h.includes("recorded without"));
    expect(lost()).toHaveLength(1);
    expect(lost()[0]).toContain("GET /api/search was recorded without its answer (still loading when the Capture ended, or cancelled when its tab loaded another page): its shape file has no responses");
    for (const answered of ["/api/profile", "/api/collect", "/api/live"]) expect(lost()[0]).not.toContain(answered);
    r.record(r.plan(req({ url: `${origin}/api/next` }))!, { headers: {} });
    expect(lost()[0]).toContain("GET /api/search, GET /api/next were recorded without their answers");
  });

  test("#317: a call the page cancelled, a stream still open and a long poll are counted on the shape and get no capture-again hint; a call with one unexplained miss still does", () => {
    const r = new CaptureRecorder({ origin: "https://www.shop.example" });
    const miss = (path: string, noAnswer?: "cancelled" | "stream" | "longPoll") =>
      r.record(r.plan(req({ url: `https://www.shop.example${path}` }))!, { headers: {}, ...(noAnswer ? { noAnswer } : {}) });
    miss("/api/typeahead", "cancelled");
    miss("/api/stream", "stream");
    miss("/api/poll", "longPoll");
    miss("/api/poll", "longPoll");
    miss("/api/search", "cancelled");
    miss("/api/search");
    const byName = Object.fromEntries(r.operations().map((o) => [o.operation, o]));
    expect(byName["GET /api/typeahead"]).toMatchObject({ seen: 1, aborted: 0, cancelled: 1 });
    expect(byName["GET /api/stream"]).toMatchObject({ seen: 1, streams: 1 });
    expect(byName["GET /api/poll"]).toMatchObject({ seen: 2, longPolls: 2 });
    expect(byName["GET /api/search"]).toMatchObject({ seen: 2, cancelled: 1 });
    expect(byName["GET /api/search"]).not.toHaveProperty("streams");
    expect(unanswered(r.operations())).toEqual(["GET /api/search"]);
  });
});

describe("the blockedElsewhere hint (#272)", () => {
  test("a skill with no sign-in gets no advice to add a sign-in host; any other does", () => {
    const facts = { write: false, operations: [], loginHosts: [], signInHosts: [], suspects: [], blockedElsewhere: ["POST www.shop.example"], blockedRequests: [], blockedRedirects: [], sockets: [], explore: false };
    const none = captureHints({ ...facts, signIn: false }).join("\n");
    expect(none).toContain("(blockedElsewhere). An API the Task needs on another domain is a CLI skill of its own");
    expect(none).not.toContain("--login-host");
    expect(captureHints(facts).join("\n")).toContain("A sign-in host among them: add --login-host <host>.");
  });
});

describe("the data-is-in-the-HTML hint (#102, #221)", () => {
  const origin = "https://www.shop.example";
  const facts = { write: false, loginHosts: [], signInHosts: [], suspects: [], blockedElsewhere: [], blockedRequests: [], blockedRedirects: [], sockets: [], explore: false };
  const HTML_HINT = "the data is in the HTML";

  /** A page load with text (an HTML Operation), then one JSON call that answered `status`. */
  function page(status: number) {
    const r = new CaptureRecorder({ origin });
    r.record(r.plan(req({ url: `${origin}/account`, resourceType: "document" }))!, {
      response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<html><body><h1>Your account</h1><p>Loading</p></body></html>") },
    });
    r.record(r.plan(req({ url: `${origin}/api/profile` }))!, { response: { status, headers: { "content-type": "application/json" }, body: json({ error: "UNAUTHENTICATED" }) } });
    return r.operations();
  }

  /** The sentence the denied hint ends with when a page load answered 2xx with text (#221, review). */
  const HTML_ESCAPE = "If the Task's data is in the page's HTML (a public page whose script only asks who is signed in), ignore this hint and keep the page load as an HTML Operation.";
  const DENIED = "The site answered every data call of this Capture with 401 (sign-in steps aside).";

  test("only a call that answered JSON with data (2xx) means no hint; a denied Capture gets no HTML hint, its denied hint ends with the sentence that the data may be in the page's HTML (#221, review)", () => {
    expect(captureHints({ ...facts, operations: page(200) }).join("\n")).not.toContain(HTML_HINT);
    for (const status of [401, 403]) {
      const hints = captureHints({ ...facts, denied: DENIED, operations: page(status) });
      expect(hints.join("\n"), String(status)).not.toContain(HTML_HINT);
      expect(hints.filter((h) => h.startsWith(DENIED)), String(status)).toEqual([`${DENIED} ${HTML_ESCAPE}`]);
    }
  });

  test("a denied Capture whose page loads hold no text: the denied hint alone, without the sentence (#221, review)", () => {
    const r = new CaptureRecorder({ origin });
    r.record(r.plan(req({ url: `${origin}/account`, resourceType: "document" }))!, {
      response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from('<html><body><div id="root"></div></body></html>') },
    });
    r.record(r.plan(req({ url: `${origin}/api/profile` }))!, { response: { status: 401, headers: { "content-type": "application/json" }, body: json({ error: "UNAUTHENTICATED" }) } });
    const hints = captureHints({ ...facts, denied: DENIED, operations: r.operations() });
    expect(hints.filter((h) => h.startsWith(DENIED))).toEqual([DENIED]);
    expect(hints.join("\n")).not.toContain(HTML_HINT);
  });

  test("the fixture site under --drift auth with no earlier Capture: its SPA shell and every data call (REST and GraphQL) answering 401 give the denied hint and no HTML hint (#221, review)", () => {
    const r = new CaptureRecorder({ origin });
    r.record(r.plan(req({ url: `${origin}/account`, resourceType: "document" }))!, {
      response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(accountPage("login")) },
    });
    const denied = { status: 401, headers: { "content-type": "application/json" }, body: json({ errors: [{ message: "Authentication required.", extensions: { code: "UNAUTHENTICATED" } }] }) };
    r.record(r.plan(req({ url: `${origin}/api/invoices` }))!, { response: denied });
    const gql = { operationName: "account", query: "query account { account { id } }" };
    r.record(r.plan(req({ url: `${origin}/graphql`, method: "POST", headers: { "content-type": "application/json" }, postData: Buffer.from(JSON.stringify(gql)) }))!, { response: denied });
    const hints = captureHints({ ...facts, denied: DENIED, operations: r.operations() });
    expect(hints.filter((h) => h.startsWith(DENIED))).toHaveLength(1);
    expect(hints.join("\n")).not.toContain(HTML_HINT);
  });

  test("a side call's JSON error (a 404 feature flag, a 500, a 401 among other answers) in a Capture that is not denied: the hint still comes (#221, review)", () => {
    for (const status of [401, 404, 500]) expect(captureHints({ ...facts, operations: page(status) }).join("\n"), String(status)).toContain(HTML_HINT);
  });

  test("a page load with text and no JSON call: the hint (#102)", () => {
    const r = new CaptureRecorder({ origin });
    r.record(r.plan(req({ url: `${origin}/account`, resourceType: "document" }))!, {
      response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<html><body><h1>Your account</h1><p>Text</p></body></html>") },
    });
    expect(captureHints({ ...facts, operations: r.operations() }).join("\n")).toContain(HTML_HINT);
  });
});

describe("a value in the start URL or in a Next.js route (#251)", () => {
  const origin = "https://www.shop.example";
  // Planted values: a one-word name and a place slug of two parts, as a site's urlnames are.
  const GROUP = "kaffeklubben";
  const PLACE = "dk--aarhus";
  const BUILD = "b1d2Xy9QwErTy5UiOp3As";
  const html = (head: string) => `<!doctype html><html><head>${head}</head><body><main><h1>x</h1></main></body></html>`;
  /** A Next.js page's `__NEXT_DATA__`: its route, the route's values in `query`, and the site's locales. */
  const nextData = (page: string, query: Record<string, unknown>, pageProps: unknown = {}, more: Record<string, unknown> = {}) =>
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps }, page, query, buildId: BUILD, locale: "en-US", locales: ["en-US", "da-DK"], defaultLocale: "en-US", ...more })}</script>`;
  /** A Capture started at `start`, of `calls` ([path, body]: HTML for a page load, JSON for a call), all sent from the start page. */
  const captured = (start: string, calls: [string, string][]) => {
    const r = new CaptureRecorder({ origin, startUrl: `${origin}${start}` });
    for (const [path, body] of calls) {
      const isJson = /^[{[]/.test(body);
      const p = r.plan(req({ url: `${origin}${path}`, resourceType: isJson ? "fetch" : "document", page: `${origin}${start}` }))!;
      r.record(p, { response: { status: 200, headers: { "content-type": isJson ? "application/json" : "text/html" }, body: Buffer.from(body) } });
    }
    const ops = r.operations();
    const files = shapeFileNames(ops, "www.shop.example");
    // Everything capture.ts writes a path into: the shapes (operation, path, pages), the file names, startPath.
    const all = [JSON.stringify(ops), ...files, r.redactValues(redactPath(start), true)].join("\n");
    return { r, ops: ops.map((o) => o.operation), all, hint: slugHint(ops, files, (s) => r.isListedSlug(s)) };
  };

  test("Next.js: a dynamic segment's value is :id in the page load, its _next/data paths, an API call, pages, startPath and file names; the route's words stay", () => {
    const { ops, all } = captured(`/${GROUP}/events/`, [
      // An i18n namespace named like the route's word: a route's word is never a value.
      [`/${GROUP}/events/`, html(nextData("/[urlname]/events", { urlname: GROUP }, { i18n: { ns: ["common", "events"] } }))],
      [`/_next/data/${BUILD}/en-US/${GROUP}/events.json`, "{}"],
      [`/_next/data/${BUILD}/en-US/${GROUP}.json`, "{}"],
      [`/api/groups/${GROUP}/members`, "{}"],
    ]);
    expect(ops).toEqual(["GET /:id/events/", "GET /_next/data/:id/en-US/:id/events.json", "GET /_next/data/:id/en-US/:id.json", "GET /api/groups/:id/members"]);
    expect(all).not.toContain(GROUP);
    expect(all).toContain("GET-_next-data-id-en-US-id-events.json.shape.json");
  });

  test("Next.js: a catch-all's values and a route's value on a page other than the start page are :id too; a locale in the start URL stays", () => {
    const { ops, all } = captured("/en-US/", [
      ["/en-US/", html(nextData("/", {}))],
      [`/en-US/find/${PLACE}/`, html(nextData("/find/[...place]", { place: [PLACE], sort: "newest" }))],
      [`/_next/data/${BUILD}/en-US/find/${PLACE}.json`, "{}"],
      ["/api/newest", "{}"],
    ]);
    expect(ops).toEqual(["GET /en-US/", "GET /en-US/find/:id/", "GET /_next/data/:id/en-US/find/:id.json", "GET /api/newest"]);
    expect(all).not.toContain(PLACE);
  });

  test("Next.js: a page without getServerSideProps (query empty, autoExport) gives its route's values from its own path, locale prefix and trailing slash aside", () => {
    const OTHER = "strikkecafeen";
    const { ops, all } = captured(`/${GROUP}/events/`, [
      [`/${GROUP}/events/`, html(nextData("/[urlname]/events", {}, {}, { autoExport: true }))],
      [`/api/groups/${GROUP}/members`, "{}"],
      [`/da-DK/${OTHER}/events`, html(nextData("/[urlname]/events", {}, {}, { autoExport: true, locale: "da-DK" }))],
      [`/api/groups/${OTHER}/members`, "{}"],
      [`/find/${PLACE}/`, html(nextData("/find/[...place]", {}, {}, { autoExport: true }))],
      [`/api/places/${PLACE}`, "{}"],
    ]);
    expect(ops).toEqual(["GET /:id/events/", "GET /api/groups/:id/members", "GET /da-DK/:id/events", "GET /find/:id/", "GET /api/places/:id"]);
    expect(all).not.toContain(GROUP);
    expect(all).not.toContain(OTHER);
    expect(all).not.toContain(PLACE);
  });

  test("Next.js: a root catch-all (a headless CMS's /[[...slug]]) holds the site's routes: the start segment, its data path and an API segment stay", () => {
    const { ops } = captured("/kalender", [
      ["/kalender", html(nextData("/[[...slug]]", { slug: ["kalender"] }, { page: { slug: "kalender", tabs: ["events"] } }))],
      [`/_next/data/${BUILD}/kalender.json`, "{}"],
      ["/api/kalender/events", "{}"],
      ["/kalender/events", html(nextData("/[[...slug]]", {}, {}, { autoExport: true }))],
      ["/api/events/upcoming", "{}"],
    ]);
    expect(ops).toEqual(["GET /kalender", "GET /_next/data/:id/kalender.json", "GET /api/kalender/events", "GET /kalender/events", "GET /api/events/upcoming"]);
  });

  test("#251: not Next.js: a segment of the start URL that a page's inline JSON holds is :id in page loads, their _next/data paths, pages and startPath, never in an API call's path; one it does not hold stays, and the JSON redacts no other path", () => {
    const state = `<script type="application/json">${JSON.stringify({ group: { urlname: GROUP, place: PLACE }, tabs: ["members"] })}</script>`;
    const { r, ops, all } = captured(`/${PLACE}/${GROUP}/events`, [
      [`/${PLACE}/${GROUP}/events`, html(state)],
      [`/_next/data/${BUILD}/${PLACE}/${GROUP}/events.json`, "{}"],
      [`/api/groups/${GROUP}/events?near=x`, "{}"],
      [`/api/places/${PLACE}`, "{}"],
      ["/api/members", "{}"],
    ]);
    expect(ops).toEqual(["GET /:id/:id/events", "GET /_next/data/:id/:id/:id/events.json", `GET /api/groups/${GROUP}/events`, `GET /api/places/${PLACE}`, "GET /api/members"]);
    expect(r.redactValues(redactPath(`/${PLACE}/${GROUP}/events`), true)).toBe("/:id/:id/events");
    expect(r.operations().map((o) => o.pages)).toEqual(ops.map(() => ["/:id/:id/events"]));
    // An API path is no page: add-task.md's review step reads it.
    expect(all).toContain(GROUP);
  });

  test("#251: not Next.js: a fixed route word in the start URL that the page's state holds (a section) stays in an API call's path", () => {
    const state = `<script type="application/json">${JSON.stringify({ section: "events" })}</script>`;
    const { ops } = captured("/events/today", [
      ["/events/today", html(state)],
      ["/api/events", "{}"],
      ["/api/events/today", "{}"],
    ]);
    expect(ops).toEqual(["GET /:id/today", "GET /api/events", "GET /api/events/today"]);
  });

  test("a _next/data path is judged as the page it mirrors: its last segment without .json, a listed slug included, and the hint", () => {
    expect(redactPath(`/_next/data/${BUILD}/en-US/events/12345.json`)).toBe("/_next/data/:id/en-US/events/:id.json");
    expect(redactPath("/api/events/12345.json")).toBe("/api/events/:id");
    const slugs = ["koncert-i-parken", "jazz-i-den-gamle-have", "marked-paa-torvet"];
    const list = html("").replace("<h1>x</h1>", `<ul>${slugs.map((s) => `<li><a href="/kalender/${s}">x</a></li>`).join("")}</ul>`);
    const { ops, all } = captured("/kalender", [
      ["/kalender", list],
      [`/_next/data/${BUILD}/kalender/${slugs[0]}.json`, "{}"],
    ]);
    expect(ops).toEqual(["GET /kalender", "GET /_next/data/:id/kalender/:id.json"]);
    expect(all).not.toContain(slugs[0]);
    // A title's slug no list named: the hint, as for its page load.
    expect(captured("/", [[`/_next/data/${BUILD}/kalender/bogaften-i-kaelderen.json`, "{}"]]).hint).toContain("bogaften-i-kaelderen");
  });
});

describe("persisted queries and client headers, cold read 1 (#249, #250)", () => {
  const origin = "https://www.shop.example";
  const facts = { origin, write: false, loginHosts: [], signInHosts: [], suspects: [], blockedElsewhere: [], blockedRequests: [], blockedRedirects: [], sockets: [], explore: false };
  // A planted SHA-256 (hex) of a made-up query: the frontend's build artefact, not the user's data.
  const HASH = "9f2c4e1a7b3d5f60817a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70";
  const persisted = (operationName: string, variables: unknown = {}) =>
    req({ url: `${origin}/graphql`, method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${SECRETS.token}` }, postData: json({ operationName, variables, extensions: { persistedQuery: { version: 1, sha256Hash: HASH } } }) });

  test("(b) a page load with text and an aborted persisted query: no data-is-in-the-HTML hint, a hint that the aborted query may have held back the JSON instead", () => {
    const r = new CaptureRecorder({ origin });
    r.record(r.plan(req({ url: `${origin}/account`, resourceType: "document" }))!, {
      response: { status: 200, headers: { "content-type": "text/html" }, body: Buffer.from("<html><body><h1>Your account</h1><p>Loading</p></body></html>") },
    });
    const plan = r.plan(persisted("getAccount"))!;
    expect(r.shouldAbort(plan)).toBe(true);
    r.record(plan, { aborted: true });
    const hints = captureHints({ ...facts, operations: r.operations() });
    expect(hints.join("\n")).not.toContain("the data is in the HTML");
    expect(hints.filter((h) => h.startsWith("No call answered plain JSON"))).toEqual([expect.stringContaining("--allow-read")]);
  });

  test("(c) the first request carrying authorization is a persisted query let through by --allow-read: the tokenRequest hint names it", () => {
    const r = new CaptureRecorder({ origin, allowRead: ["getAccount"] });
    const send = (info: RequestInfo, body: unknown) => {
      const plan = r.plan(info)!;
      expect(r.shouldAbort(plan)).toBe(false);
      r.record(plan, { headers: info.headers, response: { status: 200, headers: { "content-type": "application/json" }, body: json(body) } });
    };
    send(persisted("getAccount"), { data: { getAccount: { id: SECRETS.customerId } } });
    send(req({ url: `${origin}/api/me`, headers: { authorization: `Bearer ${SECRETS.token}` } }), { id: SECRETS.customerId });
    const operations = r.operations();
    const hints = captureHints({ ...facts, operations, sentUrl: (op) => r.sentUrl(op), tokenRequest: "/api/" }).filter((h) => h.includes("tokenRequest"));
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("www.shop.example/graphql (GraphQL getAccount)");
  });

  test("(d) a persisted query's shape records its hash and version; client-identification header values are recorded unless the Capture saw the value elsewhere or it looks like an id", () => {
    const r = new CaptureRecorder({ origin, allowRead: ["getAccount"] });
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${SECRETS.token}`,
      "apollographql-client-name": "shop-web",
      "apollographql-client-version": "4.2.0",
      // A value the user sent elsewhere (here: in the variables) is never written, whatever the header's name.
      "x-shop-client": SECRETS.customerId,
      "x-request-id": SECRETS.uuid,
    };
    const info = { ...persisted("getAccount", { customerId: SECRETS.customerId }), headers };
    r.record(r.plan(info)!, { headers, response: { status: 200, headers: { "content-type": "application/json" }, body: json({ data: { getAccount: { name: SECRETS.name } } }) } });
    const [op] = r.operations();
    expect(op!.graphql).toMatchObject({ operationName: "getAccount", query: null, persisted: true, persistedQuery: { version: 1, sha256Hash: HASH } });
    expect(op!.request.headers).toMatchObject({ "apollographql-client-name": "shop-web", "apollographql-client-version": "4.2.0", "x-shop-client": null, "x-request-id": null, authorization: null });
    assertNoSecrets(JSON.stringify(op));
    // Something that is no SHA-256 in hex is no hash to record.
    expect(graphqlFromBody({ operationName: "p", extensions: { persistedQuery: { version: 1, sha256Hash: SECRETS.email } } })?.[0]).not.toHaveProperty("persistedQuery");
    const hint = captureHints({ ...facts, operations: r.operations() }).filter((h) => h.includes("client-identification"));
    expect(hint).toHaveLength(1);
    expect(hint[0]).toContain("request.headers");
    expect(hint[0]).not.toContain("shop-web");
  });

  test("(d) a client-identification header whose value the Capture saw in another header, a cookie or a Set-Cookie is redacted", () => {
    const r = new CaptureRecorder({ origin });
    const device = "d3v1c3-7f2a9c41b8e0";
    const headers = {
      cookie: `device_id=${device}; theme=dark`,
      "x-device-client": device,
      "x-shop-client": SECRETS.uuid,
      "x-session-id": SECRETS.uuid,
      "x-app-client": "s3cr3tc00kievalue",
      "apollographql-client-name": "shop-web",
    };
    const info = req({ url: `${origin}/api/me`, headers });
    r.record(r.plan(info)!, { headers, response: { status: 200, headers: { "content-type": "application/json", "set-cookie": SECRETS.cookie }, body: json({ ok: true }) } });
    const [op] = r.operations();
    expect(op!.request.headers).toMatchObject({ "x-device-client": null, "x-shop-client": null, "x-app-client": null, "apollographql-client-name": "shop-web" });
    expect(JSON.stringify(op)).not.toContain(device);
    assertNoSecrets(JSON.stringify(op));
  });

  test("(d) an app name a request also sent (an OAuth client_id) stays in a client-identification header; a word the site answered with does not", () => {
    const r = new CaptureRecorder({ origin });
    // The sign-in sends the app's OAuth client_id, which is the same word as the GraphQL client name.
    const login = req({ url: `${origin}/oauth/token`, method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, postData: Buffer.from("grant_type=password&client_id=shop-web") });
    r.record(r.plan(login)!, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ nickname: "plantedword" }) } });
    const headers = { "content-type": "application/json", "apollographql-client-name": "shop-web", "x-shop-client": "plantedword" };
    const info = req({ url: `${origin}/api/me`, headers });
    r.record(r.plan(info)!, { headers, response: { status: 200, headers: { "content-type": "application/json" }, body: json({ ok: true }) } });
    const op = r.operations().find((o) => o.operation.includes("/api/me"))!;
    expect(op.request.headers).toMatchObject({ "apollographql-client-name": "shop-web", "x-shop-client": null });
  });

  test("#250: a per-device or install id sent only in a client-identification header is never written; a version string and an app name stay", () => {
    const r = new CaptureRecorder({ origin });
    // Planted: a device UUID and an install token that appear nowhere else in the traffic.
    const device = "5b0e7c2d-4a19-4f3e-8c6d-2e9f1a7b3c40";
    const install = "Zk8pQ2rT7vXw3yLm9nB4cD6fGh1jK5s";
    const headers = {
      "content-type": "application/json",
      "x-device-client": device,
      "x-shop-client": install,
      "apollographql-client-name": "shop-web",
      "apollographql-client-version": "2026.12.4",
      "x-app-client-version": "v1.2.3-beta",
      "x-web-client-version": "4.2.0",
    };
    r.record(r.plan(req({ url: `${origin}/api/me`, headers }))!, { headers, response: { status: 200, headers: { "content-type": "application/json" }, body: json({ ok: true }) } });
    const [op] = r.operations();
    const shape = JSON.stringify(op);
    expect(shape).not.toContain(device);
    expect(shape).not.toContain(install);
    expect(op!.request.headers).toMatchObject({
      "x-device-client": null,
      "x-shop-client": null,
      "apollographql-client-name": "shop-web",
      "apollographql-client-version": "2026.12.4",
      "x-app-client-version": "v1.2.3-beta",
      "x-web-client-version": "4.2.0",
    });
  });

  test("(e) the persisted-query hint says a page may send more of them once these answer", () => {
    expect(persistedHint(["getAccount"], "")).toContain("a page may send more persisted queries once these answer");
  });

  test("(a) the Operations an earlier Capture let through with --allow-read (or got an answer from) that this one aborted, and the --allow-read flags to pass again", () => {
    const r = new CaptureRecorder({ origin });
    const plan = r.plan(persisted("getAccount"))!;
    expect(r.shouldAbort(plan)).toBe(true);
    r.record(plan, { aborted: true });
    const now = r.operations();
    const m = (op: OperationShape, flag: string) => r.allowReadMatches(op, flag);
    const ok = [{ status: 200 }];
    const earlier = [
      { operation: "getAccount", kind: "graphql" as const, path: "/graphql", effectUnknown: true as const, allowedRead: true as const, responses: ok },
      { operation: "listSubscriptions", kind: "graphql" as const, path: "/graphql", effectUnknown: true as const, allowedRead: true as const, responses: ok },
      { operation: "POST /api/search", kind: "rest" as const, path: "/api/search", allowedRead: true as const, responses: ok },
    ];
    expect(allowReadLost(now, earlier, m)).toEqual({ lost: ["getAccount"], flags: ["getAccount", "listSubscriptions", "/api/search"] });
    // An answer shape without the marker (an older Capture) counts for a persisted query, but not when it was that Capture's write.
    const answered = [{ operation: "getAccount", kind: "graphql" as const, path: "/graphql", effectUnknown: true as const, responses: ok }];
    expect(allowReadLost(now, answered, m)).toEqual({ lost: ["getAccount"], flags: ["getAccount"] });
    expect(allowReadLost(now, answered, m, { wrote: ["getAccount"] }).lost).toEqual([]);
    // Nothing earlier, an earlier denial, or this run let it through: nothing lost.
    expect(allowReadLost(now, [], m).lost).toEqual([]);
    expect(allowReadLost(now, [{ ...answered[0]!, responses: [{ status: 401 }] }], m).lost).toEqual([]);
    const through = new CaptureRecorder({ origin, allowRead: ["getAccount"] });
    const passed = through.plan(persisted("getAccount"))!;
    through.record(passed, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ data: {} }) } });
    expect(allowReadLost(through.operations(), earlier, (op, flag) => through.allowReadMatches(op, flag)).lost).toEqual([]);
  });

  test("#249: a re-capture names the --allow-read the earlier Capture was given (index.json allowRead), so following it lets a REST read through even when the shape's path redacted a value", () => {
    // The page first gets its sections, then POSTs a search to one: the shape's path has :id where the request has the section's word.
    const run = (allowRead: string[]) => {
      const r = new CaptureRecorder({ origin, allowRead });
      r.record(r.plan(req({ url: `${origin}/api/sections` }))!, { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ sections: ["events"] }) } });
      const plan = r.plan(req({ url: `${origin}/api/search/events`, method: "POST", headers: { "content-type": "application/json" }, postData: json({ page: 1 }) }))!;
      const aborted = r.shouldAbort(plan);
      r.record(plan, aborted ? { aborted: true } : { response: { status: 200, headers: { "content-type": "application/json" }, body: json({ hits: [] }) } });
      return { r, aborted, ops: r.operations() };
    };
    const earlier = run(["/api/search"]);
    expect(earlier.aborted).toBe(false);
    expect(earlier.ops[1]).toMatchObject({ path: "/api/search/:id", allowedRead: true });
    const now = run([]);
    expect(now.aborted).toBe(true);
    const matches = (op: OperationShape, flag: string) => now.r.allowReadMatches(op, flag);
    const dropped = allowReadLost(now.ops, earlier.ops, matches, { allowRead: ["/api/search"] });
    expect(dropped).toEqual({ lost: ["POST /api/search/:id"], flags: ["/api/search"] });
    // Following the flags lets the read through: no Capture kept for the same reason again.
    expect(run(dropped.flags).aborted).toBe(false);
    // An older index.json records no flags: the shape's path is named only where it would match. Here it cannot, so the
    // read does not keep the earlier Capture (a flag that never matches would keep it on every run).
    expect(allowReadLost(now.ops, earlier.ops, matches)).toEqual({ lost: [], flags: [] });
  });
});

describe("--allow-read through merges (#315)", () => {
  const origin = "https://www.example.com";
  const ok = (body: unknown) => ({ response: { status: 200, headers: { "content-type": "application/json" }, body: json(body) } });
  const post = (path: string, body: unknown) => req({ url: `${origin}${path}`, method: "POST", headers: { "content-type": "application/json" }, postData: json(body) });

  test("#315: a persisted query let through as a hash only, then retried with its text, keeps allowedRead and is a read in the shape and the draft", () => {
    const r = new CaptureRecorder({ origin, allowRead: ["getPlan"] });
    const sent = { operationName: "getPlan", variables: {}, extensions: { persistedQuery: { version: 1, sha256Hash: "ab" } } };
    const hashOnly = r.plan(post("/graphql", sent))!;
    expect(hashOnly.effect).toBe("write");
    expect(r.shouldAbort(hashOnly)).toBe(false);
    r.record(hashOnly, ok({ errors: [{ message: "PersistedQueryNotFound" }] }));
    r.record(r.plan(post("/graphql", { ...sent, query: "query getPlan { plan { name } }" }))!, ok({ data: { plan: { name: "x" } } }));
    const [op] = r.operations();
    expect(op).toMatchObject({ operation: "getPlan", effect: "read", allowedRead: true });
    expect(draftedEffect(op!)).toBe("read");
    expect(op!.graphql?.query).toBeDefined();
  });

  test("#315: a POST --allow-read let through is recorded with the effect its draft declares; DELETE, PUT, PATCH and a mutation stay writes; the call is still let through", () => {
    const r = new CaptureRecorder({ origin, allowRead: ["/api/search", "/api/notes", "cancelPlan"] });
    const search = r.plan(post("/api/search", { q: "x" }))!;
    expect(search.effect).toBe("write");
    expect(r.shouldAbort(search)).toBe(false);
    expect(search.calls[0]!.shape).toMatchObject({ effect: "read", allowedRead: true });
    const remove = r.plan(req({ url: `${origin}/api/notes/1001`, method: "DELETE" }))!;
    expect(remove.calls[0]!.shape).toMatchObject({ effect: "write", allowedRead: true });
    const cancel = r.plan(post("/graphql", { operationName: "cancelPlan", query: "mutation cancelPlan { cancelPlan { ok } }" }))!;
    expect(cancel.calls[0]!.shape).toMatchObject({ effect: "write", allowedRead: true });
  });

  test("#315: an --allow-read POST merged with a call the flag did not match stays a write; a run that had that flag loses nothing (allowReadLost)", () => {
    const r = new CaptureRecorder({ origin, allowRead: ["/api/search/1001"] });
    for (const id of [1001, 2002]) {
      const plan = r.plan(post(`/api/search/${id}`, { page: 1 }))!;
      r.record(plan, r.shouldAbort(plan) ? { aborted: true } : ok({ hits: [] }));
    }
    const ops = r.operations();
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ operation: "POST /api/search/:id", effect: "write", aborted: 1 });
    expect(ops[0]!.allowedRead).toBeUndefined();
    const earlier = [{ operation: "POST /api/search/:id", kind: "rest" as const, path: "/api/search/:id", allowedRead: true as const, responses: [{ status: 200 }] }];
    const matches = (op: OperationShape, flag: string) => r.allowReadMatches(op, flag);
    expect(allowReadLost(ops, earlier, matches, { allowRead: ["/api/search/1001"] }, ["/api/search/1001"])).toEqual({ lost: [], flags: [] });
    expect(allowReadLost(ops, earlier, matches, { allowRead: ["/api/search/1001"] }).lost).toEqual(["POST /api/search/:id"]);
  });
});
