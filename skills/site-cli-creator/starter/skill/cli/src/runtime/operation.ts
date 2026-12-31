// The Contract every src/operations/<name>.ts exports (SPEC §6).
import type { z } from "zod";
import type { Page } from "playwright-core";
import type { HtmlContract } from "./html";
import { isLoginPath, isSignInWall, type Site } from "./site";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * A WebMCP Operation's Contract (`webmcp` below, runtime/webmcp.ts). Here, not in webmcp.ts: a draft (draft-contract)
 * type-checks against this file with html.ts alone, without webmcp.ts's Chrome code.
 */
export type WebMcpContract = {
  /** The path on the origin of the page that registers the tool. */
  page: string;
  /** The tool's name, as the page registers it. */
  tool: string;
  /** The tool's inputSchema as the page publishes it (the Capture's webmcpTools); `check` compares it, without its prose (publishedSchema). */
  inputSchema: Record<string, unknown>;
  /** The tool's outputSchema, when the page publishes one; `check` compares it too. */
  outputSchema?: Record<string, unknown>;
  /** What `response` parses, from the tool's result as Chrome delivers it (default: the result itself). A throw or undefined is Drift. */
  from?(output: unknown): unknown;
};

export type QueryValue = string | number | boolean;

/**
 * Where `check` gets a variable: a chain-root id from the session (`key` "account" means the
 * selected --account), an earlier Operation's parsed result, or a constant (`{ value: 25 }`: what a
 * command passes for a fixed parameter such as a page size or a sort order). A required variable
 * without an entry can never be checked: `check` skips the Operation and lists it in `warnings`.
 */
export type Need =
  | { from: "session"; key: string }
  | { from: string; pick(result: any): unknown }
  | { value: unknown };

export type NotFound = { status?: number[]; redirectTo?: string };

export type Operation<V extends z.ZodType = z.ZodType, R extends z.ZodType = z.ZodType> = {
  /** GraphQL operationName, "METHOD /path/:param" for REST, or the tool's name for WebMCP. */
  name: string;
  /** Declared, never inferred from the method. */
  effect: "read" | "write";
  /** Trimmed GraphQL query: only the fields the CLI reads. POSTed to origin + site.graphqlPath. */
  graphql?: string;
  /**
   * A server that runs only the queries it knows by their hash (a safelist) refuses query text: then
   * the request carries this hash in `extensions.persistedQuery` and no `query`, as the frontend sends
   * it. `graphql` stays: it names what the Operation reads and runs, for `site.never` and `check --writes`.
   */
  persistedQuery?: { sha256Hash: string };
  /**
   * REST request. `:name` segments in `path` are filled from variables; `:name+` takes one or more
   * segments (the value split on `/`). Each segment is encoded, and one that is empty, `.` or `..` is
   * an input error. `body` builds the request
   * body from variables, sent as JSON, or form-urlencoded when `bodyType` is "form" (a flat object
   * of strings, numbers, booleans or arrays of them). For `check --writes`, the intercepted request's
   * path params, query and body fields (JSON or form, by its content-type) are merged into one object
   * and checked against `variables`; a body that is no object is the variable `body`. So a Contract
   * keeps each body field a top-level variable: `body: (v) => ({ name: v.name })`.
   */
  rest?: {
    method: Method;
    path: string;
    /**
     * Another host of the site's domain the request goes to over https (`api.example.com` for `www.example.com`), instead of
     * the origin's (#263). siteProblems refuses one off the site's domain (siteDomain), the origin's own host, and anything but
     * a host name. Its request carries the Session's other headers, as a redirect within the domain keeps them;
     * `authorization`, the cookie and site.headers only as `sends` says. Under SITE_CLI_ORIGIN (tests) it stays on the effective origin.
     */
    host?: string;
    /**
     * With `host`: what the Capture showed the site's own page sending to that host: the Session's `authorization` and cookie,
     * and the site.headers named in `siteHeaders` (never origin, referer or sec-fetch-*). Without `cookie` the request goes
     * with credentials "same-origin" (no cookie). draft-contract writes it from the shape.
     */
    sends?: { authorization?: true; cookie?: true; siteHeaders?: string[] };
    body?(vars: z.output<V>): unknown;
    /** How `body` is encoded: "json" (the default) or "form" (application/x-www-form-urlencoded). */
    bodyType?: "json" | "form";
    /** Query parameters: an array repeats its key (`categories[]=a&categories[]=b`), undefined and null are left out. */
    query?(vars: z.output<V>): Record<string, QueryValue | QueryValue[] | null | undefined>;
  };
  /**
   * The answer is HTML (a server-rendered page, a fragment), or HTML inside JSON (`from`): the values
   * are picked with CSS selectors (runtime/html.ts) and the picked object is what `response` parses.
   * Without `from` the request asks for HTML (`accept: text/html`).
   */
  html?: HtmlContract;
  /**
   * A tool the site's page registers for agents (WebMCP, runtime/webmcp.ts), called from a Chrome tab on that page with
   * the variables as its input, instead of a request; what it returns (or what `from` picks) is what `response` parses.
   */
  webmcp?: WebMcpContract;
  /** Validated before any call; a failure is `input` and nothing is sent. */
  variables: V;
  /** Only the fields the CLI reads; a parse failure is Drift. */
  response: R;
  needs?: Record<string, Need>;
  /**
   * How the site says the item asked for does not exist (#273). Reads only, REST or HTML. `status`: 4xx statuses other than
   * 401, 403, 407 and 429. `redirectTo`: a path on the origin (or rest.host) that a redirect hop leads to, its query aside; that page is not
   * loaded. `call` returns null for that answer; `check` reports it as Drift, since its ids come from `needs`.
   * `redirectTo` is never `/`, a login.paths page or a signInWall page. On a login skill a redirect there is notFound only
   * once the run has shown the Session current; before that the sign-in is renewed (else signed in again) and the request
   * sent once more.
   */
  notFound?: NotFound;
  /** Writes only: drives the UI (relative URLs resolve against the site origin) up to the request, which `check --writes` intercepts and aborts. */
  trigger?(page: Page): Promise<void>;
};

// Overloads: the type says `notFound` is there only when the Contract declares it, so `call`'s result can say `| null`.
export function defineOperation<V extends z.ZodType, R extends z.ZodType>(op: Operation<V, R> & { notFound: NotFound }): Operation<V, R> & { notFound: NotFound };
export function defineOperation<V extends z.ZodType, R extends z.ZodType>(op: Operation<V, R>): Operation<V, R>;
export function defineOperation(op: Operation): Operation {
  return op;
}

/** Any origin: notFoundProblem compares paths, which are the same on every origin. */
const PATH_BASE = "https://origin.invalid";

/** Why `op.notFound` is wrong on `site`, if it is: `call`, `check` and regen refuse it before anything is sent (not at import, which would crash `help` too). */
export function notFoundProblem(op: Operation, site: Site): string | undefined {
  const notFound = op.notFound;
  if (!notFound) return undefined;
  if (op.effect !== "read") return `${op.name}: notFound is for read Operations only`;
  if (!op.rest || op.graphql !== undefined || op.webmcp) return `${op.name}: notFound needs a REST or HTML Operation (rest), not GraphQL or WebMCP`;
  const status = notFound.status ?? [];
  if (status.length === 0 && notFound.redirectTo === undefined) return `${op.name}: notFound names neither a status nor redirectTo`;
  if (status.some((s) => !Number.isInteger(s) || s < 400 || s > 499 || [401, 403, 407, 429].includes(s))) return `${op.name}: notFound.status takes 4xx statuses other than 401, 403, 407 and 429`;
  if (notFound.redirectTo !== undefined && !/^\/(?!\/)[^?#\s]*$/.test(notFound.redirectTo)) return `${op.name}: notFound.redirectTo is a path on the site's origin: one leading /, no ? or #`;
  const to = notFound.redirectTo;
  if (to !== undefined) {
    const url = new URL(to, PATH_BASE);
    if (to === "/") return `${op.name}: notFound.redirectTo is the site's front page (/), where a site sends other answers too (such as an expired sign-in): name the page only an id that names nothing is sent to`;
    if (site.auth === "login" && isLoginPath(site, url, PATH_BASE)) return `${op.name}: notFound.redirectTo is one of login.paths: a redirect there is the site's sign-in, not an item that does not exist`;
    if (isSignInWall(site, url.href, PATH_BASE)) return `${op.name}: notFound.redirectTo is one of signInWall.paths: a redirect there is the site's sign-in wall, not an item that does not exist`;
  }
  return undefined;
}

/**
 * A `needs` entry picked from another Operation's parsed result, with `pick` typed by that Operation's `response`
 * (#274): a callback inside it (`map`, `find`) gets typed items, and a field the response lacks fails the typecheck
 * instead of `check`. `needs: { id: pickFrom(listInvoices, (r) => r.invoices.find((i) => i.status === "open")?.id) }`.
 */
export function pickFrom<R extends z.ZodType>(op: Operation<any, R>, pick: (result: z.output<R>) => unknown): { from: string; pick(result: any): unknown } {
  return { from: op.name, pick };
}
