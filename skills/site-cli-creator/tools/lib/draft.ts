import { stripNoise } from "../../starter/skill/cli/src/runtime/graphql";
import { onSiteDomain, originOnlyHeader, siteDomain } from "../../starter/skill/cli/src/runtime/hosts";
import { mergeBodies, type BodyShape } from "./body-shape";
import { besideHtml, draftedListItem, draftHtml, fromSource } from "./draft-html";
import { sizeOf } from "./html-outline";
import type { Effect, OperationShape } from "./operation-shape";
import { mergeShapes, type Shape } from "./shape";
import { camelCase, IDENT, propertyKey, zodSource } from "./zod-source";

const REST_NAME = /^(GET|HEAD|POST|PUT|PATCH|DELETE)\s+(\/\S*)$/;
/** Path segments that never name the resource: `/api/v2/…`. */
const NOISE_SEGMENT = /^(?:api|rest|v\d+|public|internal|external|gw|bff)$/i;
/** A path segment or word in capitals (`SEARCH_KEY`, `ITEMS`): two or more capital letters, with only digits, `_` or `-` beside them. */
const CAPITALS = /^(?=(?:[^A-Z]*[A-Z]){2})[A-Z0-9_-]+$/;

function capitalise(word: string): string {
  return word ? word[0]!.toUpperCase() + word.slice(1) : word;
}

function singular(noun: string): string {
  if (/ies$/i.test(noun)) return noun.slice(0, -3) + "y";
  if (/(?:ss|us|is)$/i.test(noun)) return noun;
  if (/(?:ches|shes|xes|sses)$/i.test(noun)) return noun.slice(0, -2);
  return noun.endsWith("s") ? noun.slice(0, -1) : noun;
}

/** A call (XHR or fetch) named apart from a page load of the same method and path (#271). */
export const CALL_SUFFIX = " (xhr)";

/**
 * The file name (without .ts) for an Operation. GraphQL names pass through. A REST
 * `METHOD /path` becomes a camelCase verb + noun from its last resource segment:
 * `GET /api/invoices` → `listInvoices`, `GET /api/invoices/:id` → `getInvoice`,
 * `POST /api/notes` → `createNote`, `PATCH /api/notes/:id` → `updateNote`. The Contract's
 * `name` stays `METHOD /path`; only the file is named this way.
 * With `effect` read (draftedEffect: a POST --allow-read let through), a read's verb: `POST /api/search` → `getSearch`.
 * A segment in capitals is skipped when another comes before it (`GET /api/search/SEARCH_KEY` → `getSearch`), and a
 * word in capitals is lower-cased (`GET /api/ITEMS` → `listItems`).
 * A call named apart from a page load (CALL_SUFFIX): `GET /webshop (xhr)` → `getWebshopFragment`.
 */
export function operationFileName(name: string, effect?: Effect): string {
  if (IDENT.test(name)) return name;
  if (name.endsWith(CALL_SUFFIX)) return `${operationFileName(name.slice(0, -CALL_SUFFIX.length), effect)}Fragment`;
  const rest = REST_NAME.exec(name);
  if (rest) {
    const method = rest[1]!;
    const segments = rest[2]!.split("/").filter(Boolean);
    const byId = segments.at(-1)?.startsWith(":") ?? false;
    const nouns = segments.filter((s) => !s.startsWith(":") && !NOISE_SEGMENT.test(s) && /[A-Za-z0-9]/.test(s));
    // A segment in capitals may be one value of a set (#289): name the file after the resource before it.
    const named = nouns.filter((s) => !CAPITALS.test(s));
    // Only variable segments: the last :name+ names what the path holds (`GET /:path+/` → `getPath`).
    const plus = [...segments].reverse().find((s) => /^:[A-Za-z_$][\w$]*\+$/.test(s))?.slice(1, -1);
    const noun = ((named.length ? named : nouns).at(-1) ?? plus ?? "root")
      .split(/[^A-Za-z0-9]+/).filter(Boolean)
      .map((w) => (CAPITALS.test(w) ? w.toLowerCase() : w))
      .map((w, i) => (i === 0 ? w : capitalise(w))).join("");
    const plural = /[^s]s$/i.test(noun) || /ies$/i.test(noun);
    const reads = method === "GET" || method === "HEAD" || effect === "read";
    const verb =
      reads
        ? byId || !plural
          ? "get"
          : "list"
        : method === "POST"
          ? "create"
          : method === "DELETE"
            ? "delete"
            : "update";
    const object = verb === "list" ? noun : singular(noun);
    const joined = `${verb}${capitalise(object)}`;
    if (IDENT.test(joined)) return joined;
  }
  return camelCase(name.replace(/:/g, "").split(/[^A-Za-z0-9]+/).filter(Boolean), "op");
}

function templateLiteral(text: string): string {
  return `\`${text.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${")}\``;
}

function successBody(op: OperationShape): BodyShape | undefined {
  let body: BodyShape | undefined;
  for (const r of op.responses) {
    if (r.status < 200 || r.status >= 300) continue;
    body = body ? mergeBodies(body, r.body) : r.body;
  }
  return body;
}

/**
 * The sorted keys of an object, or of an array's object items; none for a scalar. Undefined when nothing tells them:
 * `null`, or a list seen only empty (a tree's leaf).
 */
function keysOf(shape: Shape): string | undefined {
  const members = (s: Shape): Shape[] => (s.type === "union" ? s.anyOf : [s]);
  const told = members(shape)
    .filter((s) => s.type !== "null")
    .flatMap((s) => (s.type !== "array" ? [s] : s.items ? members(s.items) : []));
  if (!told.length) return undefined;
  return JSON.stringify([...new Set(told.flatMap((s) => (s.type === "object" ? Object.keys(s.fields) : [])))].sort());
}

export type AnswerSignature = { kind: string; below: Record<string, string | undefined> };

/**
 * What a 2xx answer looks like, for telling one call at several depths from another page (#312): a JSON object's keys
 * and those one level down, a JSON array's item keys, or the drafted HTML list item. Undefined, so never folded,
 * without a 2xx JSON or HTML body, for any top-level JSON other than an object with keys or an array of objects (a
 * scalar, an empty object, a record keyed by ids, a union), for an array whose items tell no keys (seen only empty, or scalars), or for HTML
 * without a repeated list outside the site's chrome and overlays.
 */
export function answerSignature(op: OperationShape): AnswerSignature | undefined {
  const body = successBody(op);
  if (body?.kind === "html") {
    const item = draftedListItem(body.outline ?? []);
    return item ? { kind: `html:${item}`, below: {} } : undefined;
  }
  if (body?.kind !== "json") return undefined;
  const { shape } = body;
  if (shape.type === "array") {
    const items = keysOf(shape);
    return items === undefined || items === "[]" ? undefined : { kind: "json:array", below: { items } };
  }
  if (shape.type !== "object") return undefined;
  const keys = Object.keys(shape.fields).sort();
  if (!keys.length) return undefined;
  return { kind: `json:object:${JSON.stringify(keys)}`, below: Object.fromEntries(keys.map((k) => [k, keysOf(shape.fields[k]!)])) };
}

/** Whether two answers can be one call's: the same kind, and the same keys wherever both tell them. */
export function answersAlike(a: AnswerSignature, b: AnswerSignature): boolean {
  return a.kind === b.kind && Object.entries(a.below).every(([k, keys]) => keys === undefined || b.below[k] === undefined || keys === b.below[k]);
}

/** HTML strings inside the successful JSON answers, by path. */
function successHtmlInJson(op: OperationShape) {
  return op.responses.filter((r) => r.status >= 200 && r.status < 300).flatMap((r) => r.htmlInJson ?? []);
}

function indent(source: string, level: number): string {
  return source.replace(/\n/g, `\n${"  ".repeat(level)}`);
}

/** Renames repeated `:id` params so each is its own variable: `/a/:id/b/:id` → `/a/:id/b/:id2`. */
export function namePathParams(path: string): { path: string; params: string[] } {
  const params: string[] = [];
  const named = path
    .split("/")
    .map((seg) => {
      if (!seg.startsWith(":")) return seg;
      // What follows the name stays after it: a Next.js data path's `:id.json` (#251).
      const [, base = "id", rest = ""] = /^:([A-Za-z_$][\w$]*)?(.*)$/.exec(seg)!;
      let name = base;
      for (let i = 2; params.includes(name); i++) name = `${base}${i}`;
      params.push(name);
      return `:${name}${rest}`;
    })
    .join("/");
  return { path: named, params };
}

/** The Contract's name: a GraphQL operationName, or a REST `METHOD /path` with the same renamed params as `rest.path`. */
export function contractName(op: OperationShape): string {
  return op.kind === "rest" ? `${op.method} ${namePathParams(op.path).path}` : op.operation;
}

function objectFields(shape: Shape | undefined): string[] {
  return shape?.type === "object" ? Object.keys(shape.fields) : [];
}

const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;

type ObjectShape = Extract<Shape, { type: "object" }>;

/** Every object a shape holds at its own level: a list's items and a union's members, at any depth. */
function objectsIn(shape: Shape | undefined): ObjectShape[] {
  if (shape?.type === "object") return [shape];
  if (shape?.type === "array") return objectsIn(shape.items);
  if (shape?.type === "union") return shape.anyOf.flatMap(objectsIn);
  return [];
}

/** The objects a list holds, also when the list is nullable (a union with null). */
function listedObjects(shape: Shape | undefined): ObjectShape[] {
  if (shape?.type === "array") return objectsIn(shape.items);
  if (shape?.type === "union") return shape.anyOf.flatMap(listedObjects);
  return [];
}

/** Whether a list's objects hold `key` again: a direct child of any type (`a[].a`, #288), or deeper, in a list below them, a field of that name that is itself a list of objects (`a[].b[].a`; #316). Only lists are followed, never a plain object. */
function recursIn(key: string, objects: ObjectShape[], direct = true): boolean {
  return objects.some((o) => (direct ? Object.keys(o.fields).includes(key) : listedObjects(o.fields[key]).length > 0) || Object.values(o.fields).some((v) => recursIn(key, listedObjects(v), false)));
}

/** Field names that hold a list whose objects hold the same field again, themselves or in a list below them (`filterOptions[].filterOptions`, `categories[].groups[].categories`): a tree of unknown depth (#288, #316). */
function recursiveFields(shape: Shape | undefined, found: string[] = []): string[] {
  if (shape?.type === "array") return recursiveFields(shape.items, found);
  if (shape?.type === "record") return recursiveFields(shape.values, found);
  if (shape?.type === "union") { for (const s of shape.anyOf) recursiveFields(s, found); return found; }
  if (shape?.type !== "object") return found;
  for (const [key, value] of Object.entries(shape.fields)) {
    if (!found.includes(key) && recursIn(key, listedObjects(value))) found.push(key);
    recursiveFields(value, found);
  }
  return found;
}

/** Seen only as null or as an empty list: it may still be an object field whose subfields no answer showed. */
function onlyEmpty(shape: Shape | undefined): boolean {
  if (shape === undefined || shape.type === "null") return true;
  if (shape.type === "array") return onlyEmpty(shape.items);
  return shape.type === "union" && shape.anyOf.every(onlyEmpty);
}

/** The selection set of a response shape, one field per line: objects nest, lists select their items, a union's objects merge. */
function selectionLines(shape: Shape | undefined, depth: number): string[] {
  const objects = objectsIn(shape);
  if (!objects.length) return [];
  const merged = objects.reduce((a, b) => mergeShapes(a, b) as ObjectShape);
  const pad = "  ".repeat(depth);
  // Objects with a __typename and fields only some have may be of different types: a GraphQL union selects each one's own in a fragment.
  const mixed = "__typename" in merged.fields && (merged.optional ?? []).length > 0;
  const fields = Object.entries(merged.fields)
    .filter(([key]) => GRAPHQL_NAME.test(key))
    .flatMap(([key, value]) => {
      const inner = selectionLines(value, depth + 1);
      if (inner.length) return [`${pad}${key} {`, ...inner, `${pad}}`];
      return [`${pad}${key}${onlyEmpty(value) ? " # TODO: seen only as null or []: an object field needs its subfields" : ""}`];
    });
  return mixed && fields.length
    ? [`${pad}# TODO: only some of these objects have some fields: if their __typename differs, select those in inline fragments (... on <Type> { <field> })`, ...fields]
    : fields;
}

/** A persisted query's text rebuilt from its answer's field paths (#250), or undefined when no answer had `data` fields. */
function rebuiltQuery(op: OperationShape, name: string): string | undefined {
  const body = successBody(op);
  const data = body?.kind === "json" && body.shape.type === "object" ? body.shape.fields.data : undefined;
  const fields = selectionLines(data, 1);
  if (!fields.length) return undefined;
  return [`${op.graphql?.operationType ?? "query"} ${GRAPHQL_NAME.test(name) ? `${name} ` : ""}{`, ...fields, "}"].join("\n");
}

const BUILT_IN_SCALARS = new Set(["Int", "Float", "String", "Boolean", "ID"]);

/** Each variable definition of a query document whose named type is no built-in scalar, as `$name: Type` with the type as the query writes it (`[Enum!]!`) (#278, #316). */
function customTypedVariables(query: string): string[] {
  const found: string[] = [];
  for (const m of stripNoise(query).matchAll(/\$([_A-Za-z][_0-9A-Za-z]*)\s*:\s*((?:\[\s*)*)([_A-Za-z][_0-9A-Za-z]*)((?:\s*[!\]])*)/g)) {
    const entry = `$${m[1]}: ${(m[2]! + m[3] + m[4]).replace(/\s+/g, "")}`;
    if (!BUILT_IN_SCALARS.has(m[3]!) && !found.includes(entry)) found.push(entry);
  }
  return found;
}

function graphqlLines(op: OperationShape, name: string): string[] {
  const lines: string[] = [];
  const rebuilt = op.graphql?.query ? undefined : rebuiltQuery(op, name);
  if (op.graphql?.query) {
    lines.push("  // The frontend's query text: trim it to the fields the command reads.");
    lines.push(`  graphql: ${templateLiteral(op.graphql.query)},`);
    const custom = customTypedVariables(op.graphql.query);
    if (custom.length) {
      lines.push(`  // ${custom.join(", ")}: no built-in scalar, so an enum, an input type or a custom scalar. The Capture`);
      lines.push("  // kept only the type of what the page sent: take the values or fields a flag needs from the frontend's");
      lines.push("  // JavaScript (reference/contracts.md, GraphQL enums and input types).");
    }
  } else if (rebuilt) {
    const vars = objectFields(op.request.variables).map((v) => `$${v}`);
    lines.push("  // The Capture saw a persisted query (hash only): this query was rebuilt from the response shape's field");
    lines.push(`  // paths. Add the root field's arguments${vars.length ? ` and the variable definitions (${vars.join(", ")}: their types)` : ""},`);
    lines.push("  // trim it, then check once that the server takes query text (reference/contracts.md, Persisted queries).");
    lines.push(`  graphql: ${templateLiteral(rebuilt)},`);
  } else {
    lines.push("  // The Capture saw a persisted query (hash only) and no answer: write the query text here");
    lines.push("  // (reference/contracts.md, Persisted queries).");
    lines.push('  graphql: "",');
  }
  const variables = op.request.variables;
  const varSource = variables?.type === "object" ? zodSource(variables, 1) : "z.object({})";
  lines.push(`  variables: ${varSource},`);
  return lines;
}

/** What a draft reads of the skill's site.ts: its origin, and the names and values of site.headers. */
export type DraftSite = { origin: string; headers: Record<string, string> };

/**
 * rest.host and rest.sends for a shape on another host of the site's domain (#263): the host, and what the page sent there:
 * the Session's authorization and cookie by name, and each of site.headers the shape's request has with the same value or
 * with none kept (null), never an originOnlyHeader.
 */
function hostFields(op: OperationShape, site: DraftSite | undefined): string[] {
  if (!site || !URL.canParse(site.origin)) return [];
  const host = op.host;
  if (host === new URL(site.origin).hostname || !onSiteDomain(siteDomain(site.origin), host)) return [];
  const sent = new Map(Object.entries(op.request.headers ?? {}).map(([n, v]) => [n.toLowerCase(), v]));
  const names = Object.entries(site.headers)
    .map(([n, v]) => [n.toLowerCase(), v] as const)
    .filter(([n, v]) => !originOnlyHeader(n) && sent.has(n) && (sent.get(n) === null || sent.get(n) === v))
    .map(([n]) => n)
    .sort();
  const sends = [
    ...(sent.has("authorization") ? ["authorization: true"] : []),
    ...(sent.has("cookie") ? ["cookie: true"] : []),
    ...(names.length ? [`siteHeaders: [${names.map((n) => JSON.stringify(n)).join(", ")}]`] : []),
  ];
  return [`host: ${JSON.stringify(host)}`, ...(sends.length ? [`sends: { ${sends.join(", ")} }`] : [])];
}

function restLines(op: OperationShape, site: DraftSite | undefined): string[] {
  const lines: string[] = [];
  const { path, params } = namePathParams(op.path);
  const plus = new Set(path.split("/").filter((s) => /^:[A-Za-z_$][\w$]*\+$/.test(s)).map((s) => s.slice(1, -1)));
  const queryKeys = objectFields(op.request.query);
  const body = op.request.body;
  const bodyShape = body && (body.kind === "json" || body.kind === "form") ? body.shape : undefined;
  // One convention with check --writes (capturedVariables): an object body's fields are top-level
  // variables next to path params and query; any other body is the one variable `body`.
  const bodyFields = bodyShape?.type === "object" ? bodyShape : undefined;
  const fieldKeys = bodyFields ? Object.keys(bodyFields.fields) : [];
  const optional = new Set(bodyFields?.optional ?? []);
  const urlKeys = [...params, ...queryKeys.filter((k) => !params.includes(k))];
  // A query key some calls did not send: check can call the Operation without it.
  const queryOptional = new Set(op.request.query?.type === "object" ? (op.request.query.optional ?? []) : []);
  const elsewhere = hostFields(op, site);
  const rest: string[] = [`method: ${JSON.stringify(op.method)}`, `path: ${JSON.stringify(path)}`, ...elsewhere];
  if (queryKeys.length) {
    const pairs = queryKeys.map((k) => `${propertyKey(k)}: v[${JSON.stringify(k)}]`).join(", ");
    rest.push(`query: (v) => ({ ${pairs} })`);
  }
  if (bodyFields) {
    const pairs = fieldKeys.map((k) => `${propertyKey(k)}: v[${JSON.stringify(k)}]`).join(", ");
    rest.push(pairs ? `body: (v) => ({ ${pairs} })` : "body: () => ({})");
  } else if (bodyShape?.type === "record") {
    // Keyed by data (ids, dates): the keys are top-level variables too, so the body is every variable but the URL's.
    const omit = urlKeys.map((k, i) => `${JSON.stringify(k)}: _${i}, `).join("");
    rest.push(`body: ({ ${omit}...body }) => body`);
  } else if (bodyShape) rest.push("body: (v) => v.body");
  if (body?.kind === "form") rest.push('bodyType: "form"');
  const clash = fieldKeys.filter((k) => urlKeys.includes(k));
  if (clash.length) {
    lines.push(`  // ${clash.join(", ")}: in the URL and in the body. One variable carries both, and check compares the body's value.`);
  }
  if (elsewhere.length) {
    lines.push("  // On another host of the site's domain: sends lists what the Capture showed the page sending there (reference/contracts.md, Another host of the site's domain).");
  }
  lines.push(`  rest: { ${rest.join(", ")} },`);
  const varLines = [
    ...urlKeys.filter((k) => !fieldKeys.includes(k)).map((k) =>
      plus.has(k)
        ? `    ${propertyKey(k)}: z.string() /* one or more path segments joined by "/" (:${k}+ in rest.path) */,`
        : `    ${propertyKey(k)}: z.string()${queryOptional.has(k) && !params.includes(k) ? ".optional()" : ""},`,
    ),
    ...fieldKeys.map((k) => `    ${propertyKey(k)}: ${indent(zodSource(bodyFields!.fields[k], 0), 2)}${optional.has(k) ? ".optional()" : ""},`),
    ...(bodyShape && !bodyFields && bodyShape.type !== "record" ? [`    body: ${indent(zodSource(bodyShape, 0), 2)},`] : []),
  ];
  const catchall = bodyShape?.type === "record" ? `.catchall(${indent(zodSource(bodyShape.values, 0), 1)})` : "";
  lines.push(varLines.length ? `  variables: z.object({\n${varLines.join("\n")}\n  })${catchall},` : `  variables: z.object({})${catchall},`);
  return lines;
}

function responseLines(op: OperationShape): string[] {
  const lines: string[] = [];
  const body = successBody(op);
  const embedded = successHtmlInJson(op);
  if (body?.kind === "html" && body.outline?.length && op.html) {
    if (body.truncated) lines.push("  // The page was too big to outline whole: the shape file's outline is cut short.");
    lines.push(...draftHtml(body.outline));
  } else if (embedded.length && op.html) {
    // The richest HTML string holds the data (the listing, not a status message beside it).
    const [first] = [...embedded].sort((a, b) => sizeOf(b.outline) - sizeOf(a.outline));
    lines.push(`  // The JSON answer carries HTML at ${embedded.map((e) => e.path).join(", ")}: drafted as an HTML Operation`);
    lines.push(`  // whose html.from returns the HTML at ${first!.path}. If the JSON's own fields hold the data, draw`);
    lines.push("  // response from the shape file's JSON body instead and drop html.");
    lines.push(...draftHtml(first!.outline, fromSource(first!.path), body?.kind === "json" ? besideHtml(body.shape, first!.path, embedded.map((e) => e.path)) : undefined));
  } else if (body && (body.kind === "json" || body.kind === "form")) {
    if (embedded.length) {
      lines.push(`  // HTML strings at ${embedded.map((e) => e.path).join(", ")} (htmlInJson in the shape file): the JSON's own fields are drafted.`);
      lines.push("  // When the data is only in that HTML, read it with html.from (reference/contracts.md, HTML Operations).");
    }
    lines.push(`  response: ${zodSource(body.shape, 1)},`);
  } else {
    const why = op.aborted >= op.seen ? "the request was aborted during the Capture" : `the response was ${body?.kind ?? "not seen"}`;
    lines.push(`  // No JSON response shape: ${why}.`);
    lines.push("  response: z.unknown(),");
  }
  return lines;
}

/** What the agent must still decide about the Operation, from how the Capture marked it. */
function noteLines(op: OperationShape): string[] {
  const lines: string[] = [];
  if (op.serverAction || op.rsc) {
    lines.push("  // Next.js: a server action or an RSC stream is never an Operation. Use the JSON route the page also");
    lines.push("  // calls (often /api/...) instead; see reference/add-task.md, Next.js sites.");
  }
  if (op.kind === "rest" && op.path.startsWith("/_next/data/")) {
    lines.push("  // Next.js: the segment after /_next/data/ is the build id, which changes with every deploy, so never hardcode");
    lines.push("  // it. Prefer the page's own __NEXT_DATA__ (an HTML Operation), or take buildId from it through needs; see");
    lines.push("  // reference/add-task.md, Next.js sites.");
  }
  if (op.kind === "rest") {
    const capitals = [...new Set(op.path.split("/").filter((s) => CAPITALS.test(s) && !NOISE_SEGMENT.test(s)))];
    if (capitals.length) {
      lines.push(`  // ${capitals.join(", ")} in the path looks like one value of a set (a search key, a type), and a Capture sees only one.`);
      lines.push("  // If the Task needs the others, make it a :variable with a needs constant (reference/add-task.md, 5. Generate).");
    }
  }
  if (op.navigation) {
    lines.push("  // A page load (a document request), not an API call: an HTML Operation only when the page itself carries");
    lines.push("  // the data (a site with no JSON calls). Drop it when a JSON call carries the same data.");
  }
  const body = successBody(op);
  const trees = op.kind === "rest" && !op.html && body?.kind === "json" ? recursiveFields(body.shape) : [];
  if (trees.length) {
    lines.push(`  // ${trees.join(", ")}: a list whose objects hold the same field again, a tree of unknown depth. Write it as one`);
    lines.push("  // schema that refers to itself with z.lazy, never a fixed number of levels (reference/contracts.md, Cutting `response` down).");
  }
  if (op.loginFlow) {
    lines.push("  // The Capture let this through as a sign-in step: it usually belongs in site.ts (login.tokenRequest,");
    lines.push("  // postLogin or bootstrap) rather than here. If it stays an Operation, decide its effect yourself.");
  } else if (op.effect === "write" && !op.effectUnknown && !readByAllowRead(op)) {
    lines.push("  // A write needs trigger(page): drive the UI up to this request so `check --writes` can intercept it.");
  }
  return lines;
}

/**
 * Whether --allow-read makes a draft a read (#259): only for a POST, and never for a GraphQL mutation. A wrong
 * read would run a real write without --confirm.
 */
function readByAllowRead(op: OperationShape): boolean {
  return op.allowedRead === true && op.method === "POST" && op.graphql?.operationType !== "mutation";
}

/** The effect a draft declares. */
export function draftedEffect(op: OperationShape): Effect {
  return readByAllowRead(op) ? "read" : op.effect;
}

/**
 * A draft `src/operations/<name>.ts` (ARCHITECTURE §4) from one shape file.
 * It covers every field the Capture saw; the agent cuts `response` down to
 * the fields the command reads and decides nullability.
 */
export function draftOperation(
  op: OperationShape,
  opts: { name?: string; from?: string; site?: DraftSite; notes?: string[] } = {},
): { name: string; source: string } {
  const name = opts.name ?? contractName(op);
  const what = op.kind === "graphql" ? `GraphQL ${op.graphql?.operationType ?? "query"}` : `${op.method} ${op.path}`;
  const lines: string[] = [];
  lines.push(opts.from ? `// From ${opts.from} (${what}).` : `// From a Capture of ${what}.`);
  lines.push("// DRAFT: keep only the response fields the command reads, and decide which may be");
  lines.push("// null, because one Capture is too narrow to tell.");
  lines.push('import { z } from "zod";');
  lines.push('import { defineOperation } from "../runtime/operation";');
  lines.push("");
  lines.push("export default defineOperation({");
  lines.push(`  name: ${JSON.stringify(name)},`);
  if (readByAllowRead(op)) {
    lines.push("  // Let through by --allow-read, so drafted as a read. If it changes the user's data on the site after all,");
    lines.push('  // declare effect "write" and add trigger(page) (reference/contracts.md, Writes and `trigger`).');
  } else if (op.effectUnknown) {
    lines.push("  // A persisted query (hash only) sent by POST: nothing in the Capture says whether it writes, so it");
    lines.push("  // was treated as a write. Declare its effect from what it does to the user's data; a write's rebuilt");
    lines.push("  // graphql below starts with `mutation`, not `query`.");
  }
  lines.push(`  effect: ${JSON.stringify(draftedEffect(op))},`);
  lines.push(...(op.kind === "graphql" ? graphqlLines(op, name) : restLines(op, opts.site)), ...responseLines(op), ...noteLines(op), ...(opts.notes ?? []));
  lines.push("});");
  return { name, source: `${lines.join("\n")}\n` };
}
