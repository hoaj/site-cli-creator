// What a Capture keeps of one Operation (a shape file, and its entry in index.json), and how two
// observations of it become one. Shapes only: recorder.ts makes them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mergeBodies, type BodyShape } from "./body-shape";
import type { GraphqlCall } from "./graphql";
import { mergeHtmlInJson, type HtmlInJson } from "./html-outline";
import { mergeOptional, mergeShapes, parseJson, type Shape } from "./shape";

export type Effect = "read" | "write";

type ResponseShape = {
  status: number;
  contentType?: string;
  /** Response header names; values only for the allowlist. Set-Cookie is listed in `setCookies` instead. */
  headers?: Record<string, string | null>;
  /** Names of the cookies the response sets, never their values: where a bootstrap's cookie comes from. */
  setCookies?: string[];
  body: BodyShape;
  /** HTML strings inside a JSON answer (Drupal's /views/ajax): where each sits, as a Fingerprint path, and its outline. */
  htmlInJson?: HtmlInJson[];
};

/** The true-or-absent flags an OperationShape may carry, in the order the Capture writes them. */
const MARKERS = ["effectUnknown", "loginFlow", "navigation", "allowedRead", "serverAction", "rsc", "html"] as const;

type Markers = Partial<Record<(typeof MARKERS)[number], true>>;

/** The markers set on `op`, as `{name: true}`. */
export function markers(op: Markers): Markers {
  return Object.fromEntries(MARKERS.filter((k) => op[k]).map((k) => [k, true]));
}

export type OperationShape = {
  operation: string;
  kind: "graphql" | "rest";
  /** `read` for a POST --allow-read let through that is no GraphQL mutation: the effect its draft declares (#315), though the Capture still treated the call as a write when deciding what to abort. */
  effect: Effect;
  /** A persisted GraphQL query sent by POST with only a hash: nothing shows whether it writes, so the Capture treated it as a write. Decide its effect yourself. */
  effectUnknown?: true;
  /** Part of signing in (a login host, a token or post-login step), let through: it belongs in site.ts, not operations/. */
  loginFlow?: true;
  /** A page load (a document request), not an API call. */
  navigation?: true;
  /** Let through because --allow-read named it; a merged Operation drops it when another observation is a write without it (#259, #315). */
  allowedRead?: true;
  /** A Next.js server action (a POST with a `next-action` header): an RPC into the page's server code, never an Operation. */
  serverAction?: true;
  /** A React Server Component stream (`text/x-component`, `?_rsc=`, an `rsc: 1` header): no JSON, so no Zod Contract can parse it. */
  rsc?: true;
  /**
   * The answer is HTML (a page, a fragment) or a JSON answer that carries HTML strings: an HTML
   * Operation can read it with `html.fields` (reference/contracts.md, HTML Operations).
   */
  html?: true;
  resourceType: string;
  host: string;
  method: string;
  path: string;
  /**
   * The pages that sent it, as redacted paths (`host/path` for a page on another host), in the
   * order first seen. capture.ts lists them in index.json only, never in the shape file.
   */
  pages?: string[];
  graphql?: Omit<GraphqlCall, "variables">;
  request: {
    headers: Record<string, string | null>;
    query?: Shape;
    variables?: Shape;
    body?: BodyShape;
    /** Claim names and types of a bearer JWT in the `authorization` header (what postLogin can decode), never their values. */
    bearerClaims?: Shape;
  };
  responses: ResponseShape[];
  seen: number;
  aborted: number;
  /** Calls recorded without an answer because the page cancelled them itself (not the Capture's abort, no page load in its tab since): a new Capture cannot change that (#317). Absent when none. */
  cancelled?: number;
  /** Calls recorded without an answer because it was a stream still open when the Capture ended (#317). Absent when none. */
  streams?: number;
  /** Calls still under way when the Capture ended that were sent after an earlier call of the same Operation in this Capture had answered (a long poll's next round), recorded without an answer (#317). Absent when none. */
  longPolls?: number;
};

/** A page load (a `document` request), as against a call (XHR, fetch, event stream) to the same method and path: the Capture keeps them apart (#271). */
export const pageLoad = (op: Pick<OperationShape, "resourceType">) => op.resourceType === "document";

/** One Operation as a Capture's index.json lists it. */
export type CaptureEntry = Pick<OperationShape, "operation" | "kind" | "effect" | "method" | "host" | "path" | "pages" | "seen" | "aborted"> &
  Markers & { file: string };

/**
 * A WebSocket the pages opened, as a Capture lists it (#90): never an Operation. Frames are counted, never
 * read: `sent` reached the site, `dropped` a read Capture kept from it (sent after a click, key press or
 * submit), `received` came from it. `unstopped`: opened outside the page's own scripts (a Web Worker), so
 * a read Capture could not drop its frames.
 */
export type SocketEntry = { host: string; path: string; pages: string[]; sent: number; received: number; dropped: number; unstopped?: true };

/** The folder under captures/ an explore Capture goes to; never a Task's slug. */
export const EXPLORE = "explore";

function mergeHeaders(a: Record<string, string | null>, b: Record<string, string | null>) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = out[k] ?? v;
  return Object.fromEntries(Object.entries(out).sort(([x], [y]) => x.localeCompare(y)));
}

function mergeResponse(a: ResponseShape, b: ResponseShape): ResponseShape {
  const headers = a.headers && b.headers ? mergeHeaders(a.headers, b.headers) : (a.headers ?? b.headers);
  const cookies = [...new Set([...(a.setCookies ?? []), ...(b.setCookies ?? [])])].sort();
  const contentType = a.contentType ?? b.contentType;
  const embedded = mergeHtmlInJson(a.htmlInJson ?? [], b.htmlInJson ?? []);
  return {
    status: a.status,
    ...(contentType ? { contentType } : {}),
    ...(headers ? { headers } : {}),
    ...(cookies.length ? { setCookies: cookies } : {}),
    body: mergeBodies(a.body, b.body),
    ...(embedded.length ? { htmlInJson: embedded } : {}),
  };
}

/** Joins two observations of one Operation: two calls in one Capture, or the same Operation in two Captures. */
export function mergeOperation(a: OperationShape, b: OperationShape): OperationShape {
  const responses = [...a.responses];
  for (const r of b.responses) {
    const i = responses.findIndex((x) => x.status === r.status);
    if (i === -1) responses.push(r);
    else responses[i] = mergeResponse(responses[i]!, r);
  }
  responses.sort((x, y) => x.status - y.status);
  // A query string on only some of the calls: each of its keys is optional, as a key seen only sometimes is.
  const query = a.request.query && b.request.query ? mergeShapes(a.request.query, b.request.query) : allOptional(a.request.query ?? b.request.query);
  const variables = mergeOptional(a.request.variables, b.request.variables);
  const bearer = mergeOptional(a.request.bearerClaims, b.request.bearerClaims);
  const body = a.request.body && b.request.body ? mergeBodies(a.request.body, b.request.body) : (a.request.body ?? b.request.body);
  const pages = [...new Set([...(a.pages ?? []), ...(b.pages ?? [])])];
  // The query text when one observation had it; the persisted query's hash when either had it (Apollo's retry with text sends it too).
  const graphql = a.graphql && !a.graphql.query && b.graphql?.query ? b.graphql : a.graphql;
  const persistedQuery = graphql?.persistedQuery ?? a.graphql?.persistedQuery ?? b.graphql?.persistedQuery;
  const merged: OperationShape = {
    ...a,
    ...(pages.length ? { pages } : {}),
    effect: a.effect === "write" || b.effect === "write" ? "write" : "read",
    ...markers(b), // a's are already in ...a
    graphql: graphql && persistedQuery ? { ...graphql, persistedQuery } : graphql,
    request: {
      headers: mergeHeaders(a.request.headers, b.request.headers),
      ...(query ? { query } : {}),
      ...(variables ? { variables } : {}),
      ...(body ? { body } : {}),
      ...(bearer ? { bearerClaims: bearer } : {}),
    },
    responses,
    seen: a.seen + b.seen,
    aborted: a.aborted + b.aborted,
  };
  for (const k of ["cancelled", "streams", "longPolls"] as const) {
    const n = (a[k] ?? 0) + (b[k] ?? 0);
    if (n) merged[k] = n;
    else delete merged[k];
  }
  // One ordinary write (a write without --allow-read) keeps a merged Operation a write (#259); an observation that is itself a read keeps the other's (#315).
  const plainWrite = (o: OperationShape) => o.effect === "write" && !o.allowedRead;
  if (!(a.allowedRead || b.allowedRead) || plainWrite(a) || plainWrite(b)) delete merged.allowedRead;
  return merged;
}

/** An object shape with every key optional (a query string some calls did not have at all). */
function allOptional(shape: Shape | undefined): Shape | undefined {
  if (shape?.type !== "object") return shape;
  return { ...shape, optional: Object.keys(shape.fields).sort() };
}

/**
 * What a failed Capture's index.json says (#281, #317): undefined when its --script did not fail; else the write that
 * went through before it failed (`wrote`, by name), the shape files of those that can be drafted (`files`: listed as a
 * write, with a recorded answer) and the names of those that cannot (`unanswered`: no such file).
 */
export function failedCapture(dir: string): { wrote: string[]; files: string[]; unanswered: string[] } | undefined {
  const read = (file: string): any => {
    if (!existsSync(file)) return undefined;
    try {
      const parsed = parseJson(readFileSync(file, "utf8"));
      return parsed.ok ? parsed.value : undefined;
    } catch {
      return undefined;
    }
  };
  const index = read(join(dir, "index.json"));
  if (index?.scriptFailed !== true) return undefined;
  const wrote: string[] = typeof index.wrote === "string" ? index.wrote.split(", ") : [];
  const entries: any[] = Array.isArray(index.operations) ? index.operations : [];
  const answered = entries.filter((e) => {
    if (!wrote.includes(e?.operation) || e.effect !== "write") return false;
    const responses = read(join(dir, String(e.file)))?.responses;
    return Array.isArray(responses) && responses.length > 0;
  });
  return { wrote, files: answered.map((e) => String(e.file)), unanswered: wrote.filter((w) => !answered.some((e) => e.operation === w)) };
}

/** A REST shape file's name before the clash suffix: the Operation name made path-safe, `call` adding -xhr. */
function restBase(op: Pick<OperationShape, "method" | "path" | "host">, originHost: string, call: boolean): string {
  const name = `${op.method}-${op.path.replace(/:id/g, "id").replace(/^\/|\/$/g, "") || "root"}${call ? "-xhr" : ""}`;
  return pathSafe(op.host === originHost ? name : `${op.host}-${name}`);
}

const pathSafe = (name: string) => name.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "operation";

/** Whether a shape file is named as a call's `-xhr` file (#271): never a page load's, nor a name its path alone gives. */
export function isCallFile(file: string, op: OperationShape): boolean {
  if (op.kind !== "rest" || pageLoad(op)) return false;
  const base = file.replace(/(?:-\d+)?\.shape\.json$/, "");
  return base === restBase(op, op.host, true) || base === restBase(op, "", true);
}

/**
 * File names for the shape files: the Operation name made path-safe, unique within one Capture. A REST call (no page
 * load) gets -xhr when this Capture holds the page load of its host, method and path (#271); else when the earlier
 * Capture of the Task held the call, -xhr exactly when its file there was one; else when any of the skill's Captures
 * holds that page load. So a call's file name changes only when its page load joins the same Capture.
 */
export function shapeFileNames(ops: OperationShape[], originHost: string, skill: { earlier?: CaptureEntry[]; others?: CaptureEntry[] } = {}): string[] {
  const used = new Set<string>();
  const isCall = (op: OperationShape) => {
    if (op.kind !== "rest" || pageLoad(op)) return false;
    const same = (e: Pick<OperationShape, "host" | "method" | "path">) => e.host === op.host && e.method === op.method && e.path === op.path;
    if (ops.some((o) => o.kind === "rest" && pageLoad(o) && same(o))) return true;
    // Every earlier match counts: a write page load has no `navigation`, so its entry matches beside the call's.
    const before = (skill.earlier ?? []).filter((e) => e.kind === "rest" && !e.navigation && same(e));
    if (before.length) return before.some((e) => isCallFile(e.file, op));
    return [...(skill.earlier ?? []), ...(skill.others ?? [])].some((e) => e.kind === "rest" && e.navigation === true && same(e));
  };
  return ops.map((op) => {
    const base = op.kind === "graphql" ? pathSafe(op.host === originHost ? op.operation : `${op.host}-${op.operation}`) : restBase(op, originHost, isCall(op));
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}-${i}`;
    used.add(name.toLowerCase());
    return `${name}.shape.json`;
  });
}
