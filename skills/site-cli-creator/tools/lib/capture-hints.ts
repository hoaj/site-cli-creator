// What a finished Capture tells the agent to look at next (`hints` in its output).
import { tokenMatches } from "../../starter/skill/cli/src/runtime/site";
import { elementNames } from "./html-outline";
import type { OperationShape, SocketEntry } from "./operation-shape";
import { firstLine } from "./output";

export type CaptureFacts = {
  /** The origin the Capture recorded (site.ts origin or --origin): site.ts `headers` reach its host only. */
  origin?: string;
  /** refusedPage()'s sentence, when the site refused this Chrome. */
  refused?: string;
  /** deniedCalls()'s sentence, when no data call answered with data and some answered 401 or 403 (#221). */
  denied?: string;
  write: boolean;
  writeOp?: string;
  /** The write that went through with --write. */
  wrote?: string;
  operations: OperationShape[];
  /** slugHint()'s sentence, when a path may still hold a title's slug. */
  slugs?: string;
  /** false when site.ts says auth: "none" (#272): no hint names a sign-in host to add. */
  signIn?: boolean;
  /** The login hosts named in site.ts or with --login-host. */
  loginHosts: string[];
  /** The hosts sign-in steps went to, sorted. */
  signInHosts: string[];
  /** Hosts a write was aborted on that may be sign-in hosts, sorted. */
  suspects: string[];
  blockedElsewhere: string[];
  /** Requests --block aborted. */
  blockedRequests: string[];
  /** Redirect hops that reached a --block URL (Chrome follows them before a route can abort). */
  blockedRedirects: string[];
  /** The WebSockets the pages opened. */
  sockets: SocketEntry[];
  /** How many WebMCP tools the pages registered (webmcpTools, #247). */
  webmcpTools?: number;
  explore: boolean;
  /** site.ts login.tokenRequest, for a login skill. */
  tokenRequest?: string | RegExp;
  /** The URL an Operation was first sent to, as sent (CaptureRecorder.sentUrl): compared with tokenRequest, never printed. */
  sentUrl?: (op: OperationShape) => string | undefined;
  /** The header names site.ts `headers` already sends. */
  siteHeaders?: string[];
};

/**
 * A request header that names the app calling (#250): `apollographql-client-name`, `x-shop-client`, `x-client-version`.
 * Not one with a value per request or per device (`x-client-transaction-id`, `x-client-uuid`, MSAL's `x-client-sku`), nor Chrome's own `x-client-data`.
 * The recorder keeps their values in a shape file's `request.headers`: they name the app, not the user (CaptureRecorder.isClientValue redacts one that is a value).
 */
export const isClientHeader = (name: string) => /^apollographql-client-(?:name|version)$|^x-(?:[a-z0-9]+-)+client$|^x-(?:[a-z0-9]+-)*client-(?:name|version|platform|app)$/.test(name);

/** The client-identification headers the frontend sent with the Capture's calls to the origin's host (the only one site.ts `headers` reaches) that it does not send yet, sorted. */
export function clientHeaders(operations: OperationShape[], origin: string, siteHeaders: string[] = []): string[] {
  const declared = new Set(siteHeaders.map((h) => h.toLowerCase()));
  const host = new URL(origin).hostname;
  const names = operations.filter((op) => !op.loginFlow && op.host === host).flatMap((op) => Object.keys(op.request.headers));
  return [...new Set(names.filter((n) => isClientHeader(n) && !declared.has(n)))].sort();
}

/**
 * The first read the frontend sent with an `authorization` header (#215): not a sign-in step and not on a sign-in host.
 * A read is also a call --allow-read let through (a persisted query, a POST search). `operations` is in the order
 * first sent, so it is the earliest call login can wait for.
 */
export function firstAuthorized(c: Pick<CaptureFacts, "operations" | "loginHosts" | "signInHosts">): OperationShape | undefined {
  const signIn = new Set([...c.loginHosts, ...c.signInHosts]);
  return c.operations.find(
    (op) => "authorization" in op.request.headers && (op.effect === "read" || op.allowedRead) && !op.loginFlow && !op.navigation && !signIn.has(op.host),
  );
}

/**
 * The persisted GraphQL queries (hash only, sent by POST: `effectUnknown`, not a server action) a Capture aborted (#249):
 * each one may be a read the page needed, which --allow-read lets through.
 */
export function persistedAborted(operations: OperationShape[]): string[] {
  return operations.filter((op) => op.kind === "graphql" && op.effectUnknown && op.aborted > 0).map((op) => op.operation);
}

/** What to do about persisted queries a Capture aborted (#249); `rerun` follows the flags: where the command is, or the command. */
export function persistedHint(persisted: string[], rerun: string): string {
  const one = persisted.length === 1;
  return (
    `effectUnknown: ${persisted.join(", ")} ${one ? "is a persisted GraphQL query" : "are persisted GraphQL queries"} (hash only), treated as a write and aborted. If ${one ? "it only reads" : "they only read"}, capture again with ${allowReadFlags(persisted)}${rerun}. ` +
    `Check first that ${one ? "it changes" : "each one changes"} nothing on the site: a write named there goes through for real. ` +
    "That Capture may name more: a page may send more persisted queries once these answer (one that needs another's data), so capture again the same way until none is aborted."
  );
}

/** What an earlier Capture's shape file says of one Operation (capture.ts reads them for allowReadLost). */
export type EarlierOperation = Pick<OperationShape, "operation" | "allowedRead" | "effectUnknown"> &
  Partial<Pick<OperationShape, "kind" | "path">> & { responses: { status: number }[] };

/** What --allow-read takes for an Operation: a GraphQL operationName, else its path (a part of host/path). */
const allowReadValue = (op: { operation: string; kind?: string; path?: string }) => (op.kind === "rest" && op.path ? op.path : op.operation);

/**
 * Reads the Task's earlier Capture got through --allow-read that this one aborted for want of it: `lost`, this run's
 * aborted Operations that the earlier Capture marks `allowedRead`, or that answered 2xx there while their effect is
 * unknown (a persisted query, a server action) and were not its write (`earlierIndex.wrote`). Such a run never replaces
 * the earlier Capture; `flags` is every --allow-read to pass again: the earlier Capture's own (`earlierIndex.allowRead`,
 * its index.json `allowRead`), then, for a lost one none of them lets through, its name or path, and, when the earlier
 * index.json records none (an older Capture), each `allowedRead` of the earlier Capture. A shape file's path may have
 * redacted a value the request's path holds (redactValues), so a path is named only when `matches` (as plan() matches,
 * against the URL this run sent: CaptureRecorder.allowReadMatches) says it lets the read through; a lost one no flag
 * lets through does not keep the earlier Capture, which would be kept again on every run (#249). An Operation a flag of
 * this run (`allowRead`) lets through, as when it matched only some of its calls, is never lost (#315).
 */
export function allowReadLost(
  operations: OperationShape[],
  earlier: EarlierOperation[],
  matches: (op: OperationShape, flag: string) => boolean,
  earlierIndex: { wrote?: string[]; allowRead?: string[] } = {},
  thisRun: string[] = [],
): { lost: string[]; flags: string[] } {
  const { wrote = [], allowRead } = earlierIndex;
  const byName = new Map(earlier.map((e) => [e.operation, e]));
  const lost = operations.flatMap((op): { op: OperationShape; flag?: string }[] => {
    const before = byName.get(op.operation);
    if (!before || op.aborted === 0 || op.allowedRead || op.loginFlow) return [];
    if (thisRun.some((flag) => matches(op, flag))) return [];
    const answered = op.effectUnknown && before.responses.some((r) => r.status >= 200 && r.status < 300) && !wrote.includes(op.operation);
    if (!before.allowedRead && !answered) return [];
    if (allowRead?.some((flag) => matches(op, flag))) return [{ op }];
    const own = allowReadValue(op);
    return matches(op, own) ? [{ op, flag: own }] : [];
  });
  if (lost.length === 0) return { lost: [], flags: [] };
  // The lost ones in the order this Capture sent them.
  const flags = [...(allowRead ?? []), ...lost.flatMap((l) => (l.flag ? [l.flag] : [])), ...(allowRead ? [] : earlier.filter((e) => e.allowedRead).map(allowReadValue))];
  return { lost: lost.map((l) => l.op.operation), flags: [...new Set(flags)] };
}

/** `--allow-read <a> --allow-read <b>`. */
export const allowReadFlags = (operations: string[]) => operations.map((op) => `--allow-read ${op}`).join(" ");

/** The hint for requests --block aborted; also in the error of a failed --script, which --block may have caused. */
export const BLOCKED_HINT =
  "--block aborted requests (blockedRequests) the page's own scripts may have needed. If the Task's data never appeared, answer it inside the page: in --script, page.route('<its URL>', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '<a made-up answer of its shape>' })), then page.reload(). A page.route cannot guard the first load, but after the reload the page gets the script's answer and the request never reaches the site (reference/add-task.md, --script).";

/** ANSI escape codes, as Playwright's call log carries them. */
const ANSI = /\x1b\[[0-9;]*m/g;

/** An element as a failed --script's error names it (#291): tag, id and classes only, never its text or other attributes; id and classes as an HTML outline shows them (elementNames). */
function elementOutline(startTag: string): string {
  const tag = startTag.match(/^<([a-zA-Z][\w-]*)/)?.[1]?.toLowerCase() ?? "element";
  const attr = (name: string) => startTag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
  const { id, classes } = elementNames(attr("id"), attr("class"));
  return `<${tag}${id ? ` id="${id}"` : ""}${classes.length ? ` class="${classes.join(" ")}"` : ""}>`;
}

const WAIT_NOTE = "the calls the start page makes while it loads are sent before the --script starts (the tool waits up to 10 s for its load event), so a waitForResponse or waitForRequest at the script's start may wait for a call that has already answered: start by waiting for an element the Task needs, and wait for a response only after an action the script takes itself (reference/add-task.md, --script)";

/** The Operations recorded without an answer (#269): not a sign-in step, not an event stream (which answers only when it closes), seen more often than aborted or missed for a reason a new Capture cannot change (cancelled, streams, longPolls: #317), no response (finished with none, failed without the Capture aborting it, or still under way when settle() gave up). */
export function unanswered(operations: OperationShape[]): string[] {
  return operations.filter((op) => !op.loginFlow && op.resourceType !== "eventsource" && op.seen > op.aborted + (op.cancelled ?? 0) + (op.streams ?? 0) + (op.longPolls ?? 0) && op.responses.length === 0).map((op) => op.operation);
}

export function unansweredHint(ops: string[]): string {
  const one = ops.length === 1;
  return `${ops.join(", ")} ${one ? "was" : "were"} recorded without ${one ? "its answer" : "their answers"} (still loading when the Capture ended, or cancelled when its tab loaded another page): ${one ? "its shape file has" : "their shape files have"} no responses, so draft-contract has nothing to draft a response from. Capture again and let the data show before the --script ends or navigates (wait for an element that shows it).`;
}

/** A failed --script's error, for every message that describes it (capture.ts): the first line, ANSI codes stripped, then a note in parentheses for what Playwright's call log shows (#291). */
export function scriptFailure(message: string): string {
  const text = message.replace(ANSI, "");
  const notes: string[] = [];
  const line = text.split("\n").find((l) => l.includes(" intercepts pointer events"));
  // `<child> from <root> subtree` names the subtree's root: the banner, not the part of it the click hit.
  const tag = line?.match(/(?:<\/[\w-]+>|\/>) from (<[a-zA-Z][^>]*>).* subtree intercepts/)?.[1] ?? line?.match(/<[a-zA-Z][^>]*>/)?.[0];
  if (tag) notes.push(`${elementOutline(tag)} intercepts pointer events: something covers the target, such as a cookie banner; accept or close it in the script first (reference/add-task.md, --script)`);
  if (/exceeded while waiting for event "(?:request|response)/.test(text)) notes.push(WAIT_NOTE);
  return firstLine(text) + notes.map((n) => ` (${n})`).join("");
}

export function captureHints(c: CaptureFacts): string[] {
  const hints: string[] = [];
  if (c.refused) hints.push(c.refused);
  // A site whose data arrives in no JSON call (#102): say where it is instead of leaving only page loads to drop.
  // Only a call that answered JSON with data (2xx) means the data is elsewhere: a call's JSON error (a 401 in an auth Drift,
  // a public page's who-is-signed-in call) does not. A denied Capture gets no HTML hint of its own: its denied hint ends
  // with one sentence instead, when a page load answered 2xx with text (#221, review).
  const data = c.operations.filter((op) => !op.loginFlow && !op.serverAction && !op.rsc);
  const plainJson = data.some((op) => !op.html && op.responses.some((r) => r.status >= 200 && r.status < 300 && r.body.kind === "json"));
  if (c.denied) {
    const pageText = data.some((op) => op.navigation && op.html);
    hints.push(
      c.denied +
        (pageText
          ? " If the Task's data is in the page's HTML (a public page whose script only asks who is signed in), ignore this hint and keep the page load as an HTML Operation."
          : ""),
    );
  }
  if (c.write && !c.wrote) {
    hints.push(
      "No write went through: none came after a click, key press or submit" +
        (c.writeOp ? ` and matched --write-op ${c.writeOp}` : "") +
        ". Check the aborted writes below and capture again (with --write-op <operation> to name the Task's write).",
    );
  }
  const lost = unanswered(c.operations);
  if (lost.length > 0) hints.push(unansweredHint(lost));
  const persisted = persistedAborted(c.operations);
  if (persisted.length > 0) hints.push(persistedHint(persisted, c.write ? "" : " (next is that command)"));
  const client = c.origin ? clientHeaders(c.operations, c.origin, c.siteHeaders) : [];
  if (client.length > 0) {
    hints.push(
      `The frontend sent client-identification headers (${client.join(", ")}). An API that wants them often answers a request without them 403 with an empty body, which looks like a bot wall: put them in site.ts headers with the values the shape files' request.headers hold (they name the app, not the user; one that is null matched a value the Capture saw elsewhere or looked like an id: read it in DevTools, Network, the same request) before climbing the bot-block ladder (reference/fix.md#2c-a-bot-block).`,
    );
  }
  if (c.operations.some((op) => op.serverAction || op.rsc)) {
    hints.push(
      "Next.js: serverAction (a POST with a next-action header) and rsc (a text/x-component stream) are never Operations. If an aborted server action broke the page, capture again with --allow-read <its path>. Look for the JSON /api route the page also calls (reference/add-task.md, Next.js sites).",
    );
  }
  // Aborted calls whose effect is unknown (persisted queries, server actions) may have been where the page's JSON comes from.
  const heldBack = c.operations.filter((op) => op.effectUnknown && op.aborted > 0).map((op) => op.operation);
  if (!c.denied && !plainJson && data.some((op) => op.html)) {
    const one = heldBack.length === 1;
    hints.push(
      heldBack.length
        ? `No call answered plain JSON, but this Capture aborted ${heldBack.join(", ")} (effectUnknown), which may be where the page's JSON comes from: the data may not be in the HTML. If ${one ? "it only reads" : "they only read"}, capture again with --allow-read for ${one ? "it" : "each"} (above) before you take the page's HTML as the data.`
        : "No call answered plain JSON, and some answered HTML (html: true): the data is in the HTML. Keep the page load or fragment that holds it as an HTML Operation, whose Contract picks values with CSS selectors from the shape file's outline (reference/contracts.md, HTML Operations).",
    );
  }
  // A site whose data arrives over a WebSocket (#90): no Operation, so no Contract or Drift check, can cover it.
  const live = c.sockets.filter((s) => s.received > 0);
  if (live.length > 0) {
    hints.push(
      `This site sends data over a WebSocket (sockets: ${live.map((s) => `${s.host}${s.path}`).join(", ")}); site-cli-creator cannot build Contracts for it. Check that the data the user saw is in a recorded Operation's shape file: a Task whose data came only over the socket cannot be built (reference/add-task.md, WebSockets).`,
    );
  }
  if (c.webmcpTools) {
    hints.push(
      "The site's pages register WebMCP tools (webmcpTools): tools the site publishes for agents, each with a description and an inputSchema. Before building the Task from the recorded calls, check whether one covers it, and choose by how the Task is used: a one-off action with a user present, or bulk or scheduled reads (reference/add-task.md, WebMCP tools).",
    );
  }
  const unstopped = c.sockets.filter((s) => s.unstopped);
  if (unstopped.length > 0) {
    hints.push(
      `A WebSocket opened outside the page's own scripts, by a Web Worker (unstopped: ${unstopped.map((s) => `${s.host}${s.path}`).join(", ")}): the Capture could not drop its frames, so what the page sent over it after a click reached the site.`,
    );
  }
  if (c.slugs) hints.push(c.slugs);
  // Compared with the URL login sees (port, query and ids as sent); without it there is nothing to compare, so no hint.
  const first = c.tokenRequest === undefined ? undefined : firstAuthorized(c);
  const sent = first && c.sentUrl?.(first);
  if (first && sent && !tokenMatches(c.tokenRequest!, sent)) {
    const named = first.kind === "graphql" ? `${first.host}${first.path} (GraphQL ${first.operation})` : `${first.method} ${first.host}${first.path}`;
    hints.push(
      `site.ts login.tokenRequest (${String(c.tokenRequest)}) does not match ${named}, the first request this Capture saw carry an authorization header. login waits for the first request tokenRequest matches: one the page sends only after its data loads never comes when that data call fails, so login cannot save a session during an auth Drift. If the start page sends ${named} on every load, point tokenRequest at it (reference/add-skill.md step 4).`,
    );
  }
  const declared = new Set(c.loginHosts);
  const undeclared = c.signIn === false ? [] : c.signInHosts.filter((h) => !declared.has(h));
  if (undeclared.length > 0) {
    hints.push(
      `Sign-in went through ${undeclared.join(", ")} (loginHosts): add ${undeclared.length === 1 ? "it" : "them"} to site.ts login.hosts (host names, no port), or pass ${undeclared.map((h) => `--login-host ${h}`).join(" ")} until then. Leave out a host that only served a token to the site's own pages.`,
    );
  }
  const suspected = c.suspects.filter((h) => !undeclared.includes(h));
  if (suspected.length > 0) {
    hints.push(
      `A write was aborted on ${suspected.join(", ")}, where a tab loaded a page or that is named like a sign-in host. If signing in stalled there, capture again with ${suspected.map((h) => `--login-host ${h}`).join(" ")} and add ${suspected.length === 1 ? "it" : "them"} to site.ts login.hosts.`,
    );
  }
  if (c.blockedElsewhere.length > 0) {
    const signIn = c.signIn === false ? "" : " A sign-in host among them: add --login-host <host>.";
    hints.push(`Writes to hosts outside the recorded scope were aborted (blockedElsewhere).${signIn} An API the Task needs on another domain is a CLI skill of its own (add-skill --origin, reference/contracts.md, API on another host).`);
  }
  if (c.blockedRequests.length > 0) hints.push(BLOCKED_HINT);
  if (c.blockedRedirects.length > 0) {
    hints.push(
      `A redirect reached a --block URL (${c.blockedRedirects.join(", ")}): Chrome follows a redirect before the tool can abort it, so the site got that request. If it must never, capture from a page whose calls do not redirect there.`,
    );
  }
  if (c.explore) {
    hints.push(
      "Explore: propose a Task per page (or per group of calls) from pages, let the user pick, then copy each chosen read Task's Operations into its own Capture with split-capture.ts (reference/explore.md). A write Task still needs its own Capture: capture.ts --task <slug> --write.",
    );
  }
  return hints;
}
