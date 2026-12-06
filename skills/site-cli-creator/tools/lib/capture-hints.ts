// What a finished Capture tells the agent to look at next (`hints` in its output).
import type { OperationShape, SocketEntry } from "./operation-shape";

export type CaptureFacts = {
  /** refusedPage()'s sentence, when the site refused this Chrome. */
  refused?: string;
  write: boolean;
  writeOp?: string;
  /** The write that went through with --write. */
  wrote?: string;
  operations: OperationShape[];
  /** slugHint()'s sentence, when a path may still hold a title's slug. */
  slugs?: string;
  /** The login hosts named in site.ts or with --login-host. */
  loginHosts: string[];
  /** The hosts sign-in steps went to, sorted. */
  signInHosts: string[];
  /** Hosts a write was aborted on that may be sign-in hosts, sorted. */
  suspects: string[];
  blockedElsewhere: string[];
  /** Redirect hops that reached a --block URL (Chrome follows them before a route can abort). */
  blockedRedirects: string[];
  /** The WebSockets the pages opened. */
  sockets: SocketEntry[];
  explore: boolean;
};

export function captureHints(c: CaptureFacts): string[] {
  const hints: string[] = [];
  if (c.refused) hints.push(c.refused);
  if (c.write && !c.wrote) {
    hints.push(
      "No write went through: none came after a click, key press or submit" +
        (c.writeOp ? ` and matched --write-op ${c.writeOp}` : "") +
        ". Check the aborted writes below and capture again (with --write-op <operation> to name the Task's write).",
    );
  }
  if (c.operations.some((op) => op.effectUnknown && !op.serverAction)) {
    hints.push("effectUnknown: a persisted GraphQL query (hash only) was treated as a write and aborted. If it only reads, capture again with --allow-read <operationName>.");
  }
  if (c.operations.some((op) => op.serverAction || op.rsc)) {
    hints.push(
      "Next.js: serverAction (a POST with a next-action header) and rsc (a text/x-component stream) are never Operations. If an aborted server action broke the page, capture again with --allow-read <its path>. Look for the JSON /api route the page also calls (reference/add-task.md, Next.js sites).",
    );
  }
  // A site whose data arrives in no JSON call (#102): say where it is instead of leaving only page loads to drop.
  const data = c.operations.filter((op) => !op.loginFlow && !op.serverAction && !op.rsc);
  const plainJson = data.some((op) => !op.html && op.responses.some((r) => r.status >= 200 && r.status < 300 && r.body.kind === "json"));
  if (!plainJson && data.some((op) => op.html)) {
    hints.push(
      "No call answered plain JSON, and some answered HTML (html: true): the data is in the HTML. Keep the page load or fragment that holds it as an HTML Operation, whose Contract picks values with CSS selectors from the shape file's outline (reference/contracts.md, HTML Operations).",
    );
  }
  // A site whose data arrives over a WebSocket (#90): no Operation, so no Contract or Drift check, can cover it.
  const live = c.sockets.filter((s) => s.received > 0);
  if (live.length > 0) {
    hints.push(
      `This site sends data over a WebSocket (sockets: ${live.map((s) => `${s.host}${s.path}`).join(", ")}); site-cli-creator cannot build Contracts for it. Check that the data the user saw is in a recorded Operation's shape file: a Task whose data came only over the socket cannot be built (reference/add-task.md, WebSockets).`,
    );
  }
  const unstopped = c.sockets.filter((s) => s.unstopped);
  if (unstopped.length > 0) {
    hints.push(
      `A WebSocket opened outside the page's own scripts, by a Web Worker (unstopped: ${unstopped.map((s) => `${s.host}${s.path}`).join(", ")}): the Capture could not drop its frames, so what the page sent over it after a click reached the site.`,
    );
  }
  if (c.slugs) hints.push(c.slugs);
  const declared = new Set(c.loginHosts);
  const undeclared = c.signInHosts.filter((h) => !declared.has(h));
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
    hints.push("Writes to hosts outside the recorded scope were aborted (blockedElsewhere). A sign-in host among them: add --login-host <host>. The site's own API: pass --origin <url>.");
  }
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
