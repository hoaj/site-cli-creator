// WebMCP Operations (SPEC §6, #247): a tool the site's own page registers for agents (`document.modelContext.registerTool`),
// listed and called over the Chrome DevTools Protocol's WebMCP domain from a Chrome tab on that page, never through the
// page's JavaScript. Chrome has it from 149: on a site in its origin trial as it is, and on any page with WEBMCP_FLAG,
// which every Chrome that lists or calls tools starts with. Chrome does not check a tool's input against its inputSchema:
// the Contract's `variables` does, before anything opens.
import type { BrowserContext, CDPSession, Page, Response } from "playwright-core";
import { blockSignal, SIGN_IN_WALL } from "./bot-wall";
import { WEBMCP_CHROME } from "./chrome";
import { closeContext, launchInMemory, refuseRedirects, routeRefusals, runsHeadless, type Refuse } from "./chrome-context";
import { parsedBody } from "./decode-body";
import { Failure, type DiffEntry } from "./envelope";
import { forbiddenRequest, neverList } from "./never";
import { onSiteDomain, siteDomain } from "./hosts";
import { htmlMatches } from "./html";
import { effectiveOrigin, isSignInWall, signedOutSelector, signedOutUrl, signInWallSelector, type Env, type NeverRule, type Site } from "./site";
import { setCookies } from "./transport";

/** Turns WebMCP on in a Chrome that is not in the site's origin trial (a local page, a test). */
export const WEBMCP_FLAG = "--enable-blink-features=WebMCP";

/** A tool as Chrome's WebMCP domain reports it. */
export type PageTool = {
  toolId: string;
  frameId: string;
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, boolean>;
};

/**
 * The JSON Schema keywords a tool's schema is recorded and compared by: its structure, the prose (PROSE_KEYS) and the
 * values it allows (LISTED_KEYS). Any other keyword is dropped at any depth: a default or example (may be the signed-in
 * user's own), `$comment`, `errorMessage`, an `x-` vendor keyword, and whatever else a page may fill with free text.
 */
const KEYWORDS = new Set([
  "type", "properties", "items", "required", "additionalProperties", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "minLength", "maxLength", "minItems", "maxItems", "format", "anyOf", "oneOf", "allOf", "not", "$ref", "$defs", "definitions",
  "nullable", "description", "title", "pattern", "enum", "const",
]);
/**
 * The values a schema allows, which a page may fill from the signed-in user (their saved addresses): the Capture writes
 * how many there are, never which (LISTED), and `check` ignores them, so a user's own list changing is no Drift. Names
 * that are the user's data (a property keyed by a saved address) the Capture writes as `names` instead of the list,
 * the `$ref`, or the `properties`, `$defs` or `definitions` they key, and `check` does not compare those (NOT_RECORDED).
 */
const LISTED_KEYS = new Set(["enum", "const"]);
export const LISTED = {
  enum: (n: number) => `${n} values, not recorded`,
  const: "a value, not recorded",
  names: (n: number) => (n === 1 ? "a name, not recorded" : `${n} names, not recorded`),
};
const NOT_RECORDED = /^(\d+ names|a name), not recorded$/;
/**
 * Text the page wrote: the Capture keeps it, with the values it saw redacted, for the agent to judge a tool by and write
 * `variables` from; `check` ignores it, so a redacted one is no Drift.
 */
export const PROSE_KEYS = new Set(["description", "title", "pattern"]);
/** Keywords whose object maps names to schemas: its keys are property names, never keywords. */
export const NAMED = new Set(["properties", "$defs", "definitions"]);

/**
 * A tool's schema with only its KEYWORDS, so without the values it may carry (defaults, examples; enum and const as
 * LISTED says), and with `prose` false (`check`) without its descriptions, titles and patterns, and without enum and
 * const at all.
 */
export function publishedSchema(schema: unknown, prose: boolean): unknown {
  const walk = (value: unknown, names: boolean): unknown => {
    if (Array.isArray(value)) return value.map((v) => walk(v, false));
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (!names && (!KEYWORDS.has(key) || (!prose && (PROSE_KEYS.has(key) || LISTED_KEYS.has(key))))) continue;
      if (!names && LISTED_KEYS.has(key)) {
        out[key] = key === "enum" && Array.isArray(v) ? LISTED.enum(v.length) : LISTED.const;
        continue;
      }
      out[key] = walk(v, !names && NAMED.has(key));
    }
    return out;
  };
  return walk(schema, false);
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Where a tool's live schema differs from the Contract's, prose aside (publishedSchema): `removed` and `added` keys,
 * else `changed` for a differing value (an array as a whole: `required`, `enum`). Names the Contract holds as not
 * recorded (LISTED.names) are not compared. Paths start at `root` and join keys with dots; they name schema keys, never
 * a value.
 */
export function schemaDiff(expected: unknown, live: unknown, root: string): DiffEntry[] {
  const out: DiffEntry[] = [];
  const walk = (a: unknown, b: unknown, path: string) => {
    if (typeof a === "string" && NOT_RECORDED.test(a)) return;
    if (isObject(a) && isObject(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const at = `${path}.${key}`;
        if (!(key in b)) out.push({ path: at, code: "removed" });
        else if (!(key in a)) out.push({ path: at, code: "added" });
        else walk(a[key], b[key], at);
      }
    } else if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path, code: "changed" });
  };
  walk(publishedSchema(expected, false), publishedSchema(live, false), root);
  return out;
}

/**
 * A tab on a tool's page signed out: on a login host, a login.paths page or a page showing login.signedOutSelector, when
 * it loaded or later (a page that sends the user to its sign-in from a script), or (`status`) the site answered the page,
 * or a request it or its tool made, with 401 or 403.
 */
export type ToolSignedOut = { kind: "signed-out"; by: "host" | "path" | "selector" } | { kind: "signed-out"; by: "status"; status: number };
/**
 * What a tab on a tool's page ended on: `signed-out` (ToolSignedOut), `blocked` (a bot protection's answer, or on an
 * auth "none" site site.signInWall: SIGN_IN_WALL), `never` (a request of the page or the tool that site.never forbids,
 * aborted), or the page.
 */
export type ToolPageEnd = ToolSignedOut | { kind: "blocked"; by: string } | { kind: "never"; rule: NeverRule };
/** The tool on its page, or `missing`: the page did not register it within TOOL_WAIT_MS. */
export type ToolFound = ToolPageEnd | { kind: "missing" } | { kind: "tool"; tool: PageTool };
/**
 * A call of the tool: `error` when it threw or was canceled (its error text is the site's, never passed on), else its
 * result. A page end with `called` came after the tool was called, so a write's may have taken effect.
 */
export type ToolAnswer = (ToolPageEnd & { called?: true }) | { kind: "missing" } | { kind: "error" } | { kind: "done"; output: unknown };

/**
 * Lists and calls a page's tools (Deps.webmcp). One Chrome per run, in memory, opened on the first use, with the session's
 * cookies; one tab, opened again for another page or other cookies, or after a use that ended on the page (a request
 * site.never forbids included). close() ends it (main at the end of a run, after each MCP tool call). A Failure means no
 * Chrome, or one without WebMCP (enableWebMcp); any other throw is a transport error (`code` `browser-<reason>`):
 * `browser-page` a page that did not load, `browser-page-<status>` one the site answered with 5xx or 429 (the page, or a
 * request it made before its tool was called), and `browser-tool-timeout` or `browser-tool-<status>` the same after the
 * tool was called.
 */
export type WebMcpTransport = {
  find(page: string, tool: string, cookieHeader?: string): Promise<ToolFound>;
  invoke(page: string, tool: string, input: unknown, cookieHeader?: string): Promise<ToolAnswer>;
  close(): Promise<void>;
};

/**
 * `WebMCP.enable` on a tab's CDP session. A Chrome without the domain (before WEBMCP_CHROME, or a build without it)
 * answers that the method "wasn't found": input, naming the version, never tried again as transport trouble would be.
 */
export async function enableWebMcp(cdp: { send(method: string): Promise<unknown> }): Promise<void> {
  await cdp.send("WebMCP.enable").catch((e: unknown) => {
    if (!(e instanceof Error && e.message.includes("'WebMCP.enable' wasn't found"))) throw e;
    throw new Failure("input", `This Chrome has no WebMCP, which this CLI skill's WebMCP Operations call their tools with: that needs Chrome ${WEBMCP_CHROME} or later.`, {
      next: `Tell the user to update Google Chrome to version ${WEBMCP_CHROME} or later (it has WebMCP), then try again.`,
    });
  });
}

const PAGE_TIMEOUT_MS = 30_000;
/** How long the page may keep loading after `load` (a challenge that reloads), as transport "browser"'s tab (transport.ts). */
const SETTLE_MS = 5_000;
/** How long a page has to register the tool after its load: many register it from a script that runs late. */
const TOOL_WAIT_MS = 10_000;
/** How long a tool call may run; a write then may have taken effect. */
const TOOL_TIMEOUT_MS = 60_000;

const transportError = (code: string) => Object.assign(new Error(`WebMCP failed: ${code}`), { code: `browser-${code}` });

/**
 * `seen`: the first answer of the site (a document, fetch or XHR on its domain) that refused the sign-in (401, 403) and
 * the first that was down (5xx, 429), since the page opened, since the tab was used again, and since the tool was called
 * once it is. A page load's answer counts only until the next one. `doc`: the last answer to a page load of the tab
 * itself, which says whether it is blocked: a challenge the page solves and reloads past is no block.
 */
type Tab = { page: Page; cdp: CDPSession; key: string; doc?: Response; tools: Map<string, PageTool>; end?: ToolPageEnd; added: Set<() => void>; seen: { refused?: Response; down?: Response } };

/** The site's own answers a tab watches (Tab.seen): pages and the page's API calls, not its images or scripts. */
const WATCHED = new Set(["document", "fetch", "xhr"]);

export function webmcpTransport(site: Site, options: { env: Env }): WebMcpTransport {
  const { env } = options;
  const origin = effectiveOrigin(site, env);
  const domain = siteDomain(origin);
  let context: BrowserContext | null = null;
  let tab: Tab | null = null;
  /** The first request of the open tab that site.never forbids (aborted, refuse). */
  let refused: NeverRule | undefined;
  const refuse: Refuse = (req) => {
    const rule = forbiddenRequest(site, req);
    if (rule) refused ??= rule;
    return rule !== undefined;
  };

  async function close(): Promise<void> {
    const c = context;
    context = null;
    tab = null;
    if (c) await closeContext(c);
  }

  async function open(path: string, cookieHeader: string | undefined): Promise<Tab> {
    const key = `${path}\n${cookieHeader ?? ""}`;
    // Used again only when its last use ended on nothing, and without what it saw then: those were that use's (#247 review).
    if (tab && tab.key === key && !tab.page.isClosed() && !refused && !tab.end) {
      tab.seen = {};
      return tab;
    }
    if (!context) {
      context = await launchInMemory(site, runsHeadless(site, env), env, undefined, { blockServiceWorkers: true, args: [WEBMCP_FLAG] });
      await routeRefusals(context, refuse);
    }
    await tab?.page.close().catch(() => {});
    tab = null;
    refused = undefined;
    await context.clearCookies();
    await setCookies(context, origin, cookieHeader);
    const page = await context.newPage();
    if (neverList(site).length > 0) await refuseRedirects(context, page, refuse); // a redirect hop too
    const cdp = await context.newCDPSession(page);
    const opened: Tab = { page, cdp, key, tools: new Map(), added: new Set(), seen: {} };
    const isPageLoad = (r: Response) => r.request().isNavigationRequest() && r.frame() === page.mainFrame();
    page.on("response", (r) => {
      if (isPageLoad(r)) {
        opened.doc = r;
        if (opened.seen.refused && isPageLoad(opened.seen.refused)) delete opened.seen.refused;
        if (opened.seen.down && isPageLoad(opened.seen.down)) delete opened.seen.down;
      }
      if (!WATCHED.has(r.request().resourceType()) || !URL.canParse(r.url()) || !onSiteDomain(domain, new URL(r.url()).hostname)) return;
      const status = r.status();
      if (status === 401 || status === 403) opened.seen.refused ??= r;
      else if (status >= 500 || status === 429) opened.seen.down ??= r;
    });
    cdp.on("WebMCP.toolsAdded" as never, (e: { tools: PageTool[] }) => {
      for (const t of e.tools) opened.tools.set(t.name, t);
      for (const wake of opened.added) wake();
    });
    cdp.on("WebMCP.toolsRemoved" as never, (e: { tools: { toolId: string; name: string }[] }) => {
      for (const t of e.tools) if (opened.tools.get(t.name)?.toolId === t.toolId) opened.tools.delete(t.name);
    });
    await enableWebMcp(cdp);
    const url = new URL(path, `${origin}/`).href;
    const answer = await page.goto(url, { waitUntil: "commit", timeout: PAGE_TIMEOUT_MS }).catch(() => null);
    // On some pages `load` never fires (#230): what is still loading is stopped, and the tools registered so far count.
    if (answer) {
      await page.waitForLoadState("load", { timeout: PAGE_TIMEOUT_MS }).catch(() => page.evaluate(() => window.stop()).catch(() => {}));
      // A challenge page often sets its cookie and reloads after `load`: let it finish first.
      await page.waitForLoadState("networkidle", { timeout: SETTLE_MS }).catch(() => {});
    }
    if (refused) opened.end = { kind: "never", rule: refused };
    else {
      const signedOut = await signedOutNow(page);
      const last = opened.doc ?? answer;
      const blocked = last ? await blockedBy(last) : undefined;
      const status = last?.status() ?? 0;
      if (signedOut) opened.end = { kind: "signed-out", by: signedOut };
      else if (blocked) opened.end = { kind: "blocked", by: blocked };
      else if (await onSignInWall(page)) opened.end = { kind: "blocked", by: SIGN_IN_WALL };
      else if (!answer) throw transportError("page");
      // An outage, not a page without its tool: network, as a request's 5xx or 429 is.
      else if (status >= 500 || status === 429) throw transportError(`page-${status}`);
      else if (status === 401 || status === 403) opened.end = { kind: "signed-out", by: "status", status };
    }
    tab = opened;
    return opened;
  }

  /** Whether the tab now shows the site's sign-in: on a login host or login.paths page, or showing login.signedOutSelector. */
  async function signedOutNow(page: Page): Promise<"host" | "path" | "selector" | undefined> {
    const selector = signedOutSelector(site);
    return signedOutUrl(site, page.url(), origin) ?? (selector && htmlMatches(await page.content().catch(() => ""), selector) ? "selector" : undefined);
  }

  /** Whether the tab now shows site.signInWall (auth "none"): one of its paths, or its selector on the page's HTML. */
  async function onSignInWall(page: Page): Promise<boolean> {
    const selector = signInWallSelector(site);
    return isSignInWall(site, page.url(), origin) || (selector !== undefined && htmlMatches(await page.content().catch(() => ""), selector));
  }

  const blockedBy = async (r: Response) => blockSignal(r.status(), new Headers(await r.allHeaders().catch(() => ({}))), parsedBody(await r.text().catch(() => "")));

  /**
   * What the site says about a tool that the page did not register, or that threw (`called`): the tab signed out since
   * (a script sent it to the sign-in, or the site refused the sign-in with 401 or 403 seen), on site.signInWall (blocked
   * SIGN_IN_WALL), a bot wall's answer, or an outage (5xx, 429: a transport error). Undefined when it says nothing: the
   * tool is missing, or it failed on its own.
   */
  async function cause(t: Tab, called: boolean): Promise<(ToolPageEnd & { called?: true }) | undefined> {
    const mark = called ? { called: true as const } : {};
    const signedOut = await signedOutNow(t.page);
    if (signedOut) return { kind: "signed-out", by: signedOut, ...mark };
    if (await onSignInWall(t.page)) return { kind: "blocked", by: SIGN_IN_WALL, ...mark };
    const { refused: r, down } = t.seen;
    const blocked = (r && (await blockedBy(r))) || (down && (await blockedBy(down))) || (t.doc && (await blockedBy(t.doc)));
    if (blocked) return { kind: "blocked", by: blocked, ...mark };
    if (r) return { kind: "signed-out", by: "status", status: r.status(), ...mark };
    if (down) throw transportError(`${called ? "tool" : "page"}-${down.status()}`);
    return undefined;
  }

  /** The tool, once the page has registered it; undefined after TOOL_WAIT_MS. */
  async function tool(t: Tab, name: string): Promise<PageTool | undefined> {
    if (t.tools.has(name)) return t.tools.get(name);
    let wake = () => {};
    const added = new Promise<void>((resolve) => (wake = resolve));
    const check = () => t.tools.has(name) && wake();
    t.added.add(check);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([added, new Promise<void>((resolve) => (timer = setTimeout(resolve, TOOL_WAIT_MS)))]);
    clearTimeout(timer);
    t.added.delete(check);
    return t.tools.get(name);
  }

  /** Whatever breaks (no Chrome, a page that does not load, a tool that never answers) closes Chrome, so the next use starts afresh. */
  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      await close();
      throw e;
    }
  }

  const ended = (t: Tab): ToolPageEnd | undefined => (refused ? { kind: "never", rule: refused } : t.end);

  async function find(page: string, name: string, cookieHeader?: string): Promise<ToolFound> {
    return guarded(async () => {
      const t = await open(page, cookieHeader);
      const end = ended(t);
      if (end) return end;
      const found = await tool(t, name);
      return ended(t) ?? (found ? { kind: "tool", tool: found } : ((await cause(t, false)) ?? { kind: "missing" }));
    });
  }

  async function invoke(page: string, name: string, input: unknown, cookieHeader?: string): Promise<ToolAnswer> {
    return guarded(async () => {
      const t = await open(page, cookieHeader);
      const end = ended(t);
      if (end) return end;
      const found = await tool(t, name);
      const before = ended(t);
      if (before) return before;
      if (!found) return (await cause(t, false)) ?? { kind: "missing" };
      // Every answer is kept by its invocation id: the command's own answer comes before its event, but nothing promises it.
      const answers = new Map<string, { status: string; output?: unknown }>();
      let wake = () => {};
      const onAnswer = (e: { invocationId: string; status: string; output?: unknown }) => {
        answers.set(e.invocationId, e);
        wake();
      };
      t.cdp.on("WebMCP.toolResponded" as never, onAnswer);
      // From here on, what the tab meets is the tool's doing (`called`).
      t.seen = {};
      try {
        const { invocationId } = (await t.cdp.send("WebMCP.invokeTool" as never, { frameId: found.frameId, toolId: found.toolId, input } as never)) as { invocationId: string };
        const deadline = Date.now() + TOOL_TIMEOUT_MS;
        while (!answers.has(invocationId)) {
          const left = deadline - Date.now();
          if (left <= 0 || t.page.isClosed()) {
            await t.cdp.send("WebMCP.cancelInvocation" as never, { invocationId } as never).catch(() => {});
            throw transportError("tool-timeout");
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          await new Promise<void>((resolve) => {
            wake = resolve;
            timer = setTimeout(resolve, Math.min(left, 500));
          });
          clearTimeout(timer);
        }
        const answer = answers.get(invocationId)!;
        if (refused) return { kind: "never", rule: refused, called: true };
        if (answer.status === "Completed") return { kind: "done", output: answer.output };
        return (await cause(t, true)) ?? { kind: "error" };
      } finally {
        t.cdp.off("WebMCP.toolResponded" as never, onAnswer);
      }
    });
  }

  return { find, invoke, close };
}
