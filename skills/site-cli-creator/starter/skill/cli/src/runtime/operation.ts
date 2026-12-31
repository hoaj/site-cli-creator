// The Contract every src/operations/<name>.ts exports (SPEC §6).
import type { z } from "zod";
import type { Page } from "playwright-core";
import type { HtmlContract } from "./html";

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
  /** Writes only: drives the UI (relative URLs resolve against the site origin) up to the request, which `check --writes` intercepts and aborts. */
  trigger?(page: Page): Promise<void>;
};

export const defineOperation = <V extends z.ZodType, R extends z.ZodType>(op: Operation<V, R>): Operation<V, R> => op;

/**
 * A `needs` entry picked from another Operation's parsed result, with `pick` typed by that Operation's `response`
 * (#274): a callback inside it (`map`, `find`) gets typed items, and a field the response lacks fails the typecheck
 * instead of `check`. `needs: { id: pickFrom(listInvoices, (r) => r.invoices.find((i) => i.status === "open")?.id) }`.
 */
export function pickFrom<R extends z.ZodType>(op: Operation<any, R>, pick: (result: z.output<R>) => unknown): { from: string; pick(result: any): unknown } {
  return { from: op.name, pick };
}
