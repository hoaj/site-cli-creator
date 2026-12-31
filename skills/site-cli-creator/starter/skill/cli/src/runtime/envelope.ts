// stdout carries exactly one JSON document per run: the command's result, a dry run, or an
// error envelope. Progress goes to stderr. Nothing a site returned may reach an envelope:
// only names, shapes, type names and status codes.
import { RATE_LIMIT, SIGN_IN_WALL } from "./bot-wall";

export const EXIT = { ok: 0, bug: 1, input: 2, drift: 3, session: 4, network: 5 } as const;
export type Kind = Exclude<keyof typeof EXIT, "ok">;

/** One field that no longer matches a Contract. `received` is a type name, never a value. */
export type DiffEntry = { path: string; code: string; expected?: string; received?: string };
export type DriftEntry = { operation: string; fingerprint: string; diff: DiffEntry[] };
export type Account = { id: string; label?: string };

export type FailureDetails = {
  fingerprint?: string;
  diff?: DiffEntry[];
  drifts?: DriftEntry[];
  stack?: string[];
  accounts?: Account[];
  /**
   * kind network only: the site refused the request as automated traffic, and the bot protection
   * that did it (a vendor name such as "cloudflare", or "captcha"). Never a value the site sent.
   */
  blocked?: string;
  /**
   * Any kind, from a command that had already sent a write the site answered with success: the failure came
   * after it (a later call, a mapping, a bug in run), so the write must not be run again.
   */
  writeSent?: boolean;
  /**
   * Any kind, from a command whose write got a sign-in page and was not sent again (call.ts): it may have
   * taken effect, whatever failed after it (renewing the sign-in there included), so the user checks on the site first.
   */
  writeNotResent?: boolean;
  /**
   * Any kind, with writeNotResent, from a command whose GraphQL write ran (its root field answered) and got UNAUTHENTICATED,
   * so it was not sent again (call.ts): it ran, so `next` says WRITE_RAN instead of WRITE_SENT and WRITE_NOT_RESENT (#156).
   */
  writeRan?: boolean;
  /**
   * With writeRan: a write other than the one that ran was answered with success (otherWriteSent), or got a sign-in page or
   * ran too and was not sent again (otherWriteNotResent), so `next` keeps its WRITE_SENT or WRITE_NOT_RESENT after WRITE_RAN.
   */
  otherWriteSent?: boolean;
  otherWriteNotResent?: boolean;
  /**
   * With writeNotResent, on the session failure call.ts throws there: the run renewed the sign-in right after that answer
   * (login.refresh, or another run's renewal or sign-in taken over), so `next` says SIGN_IN_RENEWED.
   */
  signInRenewed?: boolean;
  /** Replaces the kind's fixed `next`, when that sentence would be wrong here (the MCP login tool's own failures). */
  next?: string;
};

export class Failure extends Error {
  readonly kind: Kind;
  readonly details: FailureDetails;
  constructor(kind: Kind, message: string, details: FailureDetails = {}) {
    super(message);
    this.name = "Failure";
    this.kind = kind;
    this.details = details;
  }
  get fingerprint() { return this.details.fingerprint; }
  get diff() { return this.details.diff; }
  get drifts() { return this.details.drifts; }
}

/** A signed-out site's sign-in wall (site.signInWall) answered `name` instead: a block that passes with time (SPEC §10), network. */
export function signInWallFailure(name: string, fromChrome: boolean): Failure {
  return new Failure("network", `${name}: the site showed its sign-in page instead${fromChrome ? ", even from Chrome" : ""}, as it does to a signed-out visitor whose address has asked much lately (signInWall).`, { blocked: SIGN_IN_WALL });
}

/** A 429 that outlasted its Retry-After wait or the retries (SPEC §10): network, blocked RATE_LIMIT; only the seconds the site asked for, never what it sent. */
export function rateLimitFailure(origin: string, waitMs?: number): Failure {
  const asked = waitMs === undefined ? "" : `; it asked to wait ${Math.ceil(waitMs / 1000)} s`;
  return new Failure("network", `${origin} is limiting requests (HTTP 429)${asked}.`, { blocked: RATE_LIMIT });
}

/**
 * Another Chrome profile (`--from-profile`) is missing or could not be opened, typically because a
 * Capture still runs on it. An input failure for `login --from-profile`; the silent refresh falls
 * back to the CLI's own profile instead.
 */
export class ProfileUnavailable extends Failure {
  constructor(message: string) {
    super("input", message);
  }
}

/**
 * site.never forbids a request the sign-in window waited for, and the sign-in ended without a session (#222): a bug for
 * `login` (with `--from-profile` too); the headless sign-in that renews a session only warns of it and ends signed out.
 */
export class NeverConflict extends Failure {
  constructor(message: string) {
    super("bug", message);
  }
}

/**
 * A mistake in the plugin's own code or config (site.ts, a Contract, the registry), found by the
 * runtime. It is a bug, and its message is written by the runtime, so it may go into the envelope.
 */
export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContractError";
  }
}

/** Thrown by `call` for a write Operation without --confirm; main turns it into the dry run. */
export class DryRun {
  constructor(readonly operation: string, readonly variables: unknown) {}
}

export type EnvelopeSite = { plugin: string; skill: string; version: string; repo?: string };

/** Who reads the envelope: an agent running the CLI, or an MCP client calling the `mcp` server's tools. */
export type Surface = "cli" | "mcp";

/**
 * How `next` starts for a write that got a sign-in page and was not sent again (details.writeNotResent), on every surface
 * and for every kind, after WRITE_SENT when an earlier write of the Task was answered with success. SIGN_IN_RENEWED
 * follows it in the session failure call.ts throws there when the run renewed the sign-in (details.signInRenewed).
 */
export const WRITE_NOT_RESENT = "Tell the user the write may already have taken effect and was not sent again, and ask them to check on the site. Do not run it again until they confirm it did not take effect.";
export const SIGN_IN_RENEWED = "If it did not, run it again: the sign-in has been renewed.";

/** The rest of that session failure's `next`, with `signIn` the surface's step to sign in again (run login, call the login tool, ask the Owner). */
export function notResentNext(renewed: boolean, signIn: string): string {
  return renewed ? `${SIGN_IN_RENEWED} If it ends this way again, ${signIn} before running it again.` : `If it did not, ${signIn}, then run it again.`;
}

/** The step that signs in again, inside a sentence: the generic one of either surface. */
export const signInStep = (skill: string, surface: Surface) => (surface === "mcp" ? "call the login tool" : `run \`${skill} login\``);

/**
 * How `next` starts instead, on every surface and for every kind, once a GraphQL write ran and was not sent again
 * (details.writeRan): its root field proves it ran, so there is nothing to check before deciding to run it again (#156).
 */
export const WRITE_RAN = "Tell the user the write ran on the site and was not sent again. Do not run it again: that would repeat it.";

/** After WRITE_RAN, before the hedge of another write of the run (details.otherWriteSent, otherWriteNotResent). */
export const OTHER_WRITE = "For another write of the same run:";

/** The rest of `next` of a session failure after that write, or of its own before the run had shown the Session current (#154): the sign-in the run renewed, or the surface's step to sign in again. */
export function ranNext(renewed: boolean, signIn: string): string {
  return renewed ? `The sign-in has been renewed. If the next step ends with a session error, ${signIn}.` : `${capitalized(signIn)} before the next step.`;
}

/** First in `next` of any failure after a write the site answered with success (details.writeSent), on both surfaces. */
export const WRITE_SENT = "The write was sent and the site answered with success, so it may have taken effect. Check on the site before running it again.";

export function nextStep(kind: Kind, site: EnvelopeSite, hasAccounts = false, surface: Surface = "cli", blocked: string | boolean = false): string {
  const feedback = `${site.plugin}-feedback`;
  if (blocked === SIGN_IN_WALL) {
    // Measured on Facebook: the wall depends on how much the address has asked lately, not on how the request looks,
    // so a retry now only feeds it, and no fix makes it go. Only a wall that lasts is worth a report.
    const report =
      surface === "mcp"
        ? `Only if it still happens after a day, it is worth a report ("the site walls the CLI"). ${capitalized(feedbackOffer(site))}.`
        : `Only if it still happens after a day, offer to report it through the ${feedback} skill (the site walls the CLI), and file it only if the user says yes.`;
    return `Tell the user the site showed its sign-in page instead of the content, as it does to signed-out visitors whose address has asked much lately, and stop. Do not retry now, and do not work around it with raw calls or the browser: it passes with time, so try again in a few hours. ${report}`;
  }
  if (blocked === RATE_LIMIT) {
    // A 429 past the CLI's one wait or its retries: the site limits how often it is asked. No wall and no bug: it passes with time.
    return `Tell the user the site is limiting how often it may be asked right now (HTTP 429), and stop. Do not retry in a loop, and do not work around it with raw calls or the browser: try again later, after a minute or more. It is no bug in the plugin, so do not report it.`;
  }
  if (blocked) {
    // Not an outage and not Drift: the site may block the CLI every time. That is a bug in the plugin
    // (it does not yet look like the browser), which the maintainer fixes with `fix` (#111), so a
    // block that keeps happening is worth a report.
    const report =
      surface === "mcp"
        ? `Ask the user whether it happens every time; if so, the plugin cannot reach the site this way, which is a bug ("the site blocks the CLI"). ${capitalized(feedbackOffer(site))}.`
        : `Ask the user whether it happens every time; if so, offer to report it through the ${feedback} skill as a bug (the site blocks the CLI), and file it only if the user says yes.`;
    return `Tell the user the site refused the request as automated traffic (bot protection), and stop. Do not retry, not even to find out whether it keeps happening, and do not work around it with raw calls or the browser. ${report}`;
  }
  if (surface === "mcp") return mcpNextStep(kind, site, hasAccounts);
  switch (kind) {
    case "bug":
      return `Tell the user this is a bug in the ${site.skill} CLI. Offer to file it through the ${feedback} skill, passing this whole envelope, and file it only if the user says yes.`;
    case "input":
      return hasAccounts
        ? `This login has several accounts. Ask the user which one to use, then pass --account <id> on this command and every later one.`
        : `Fix the command or its flags; run \`${site.skill} help\` to see them.`;
    case "drift":
      return `Stop: the site has changed and the ${site.skill} CLI no longer matches it. Do not work around it with raw calls, curl or the browser. Offer to file it through the ${feedback} skill, passing this whole envelope, and file it only if the user says yes.`;
    case "session":
      return `Run \`${site.skill} login\` (Chrome opens and the user signs in), then rerun the command.`;
    case "network":
      return `Tell the user the site isn't responding right now, and stop. Do not retry in a loop.`;
  }
}

/** How an MCP client offers a report: the Feedback skill when it has it, else the repo's new-issue page. */
function feedbackOffer(site: EnvelopeSite): string {
  return `if the ${site.plugin}-feedback skill is available, offer to file it through it, passing this whole error; otherwise offer the user ${site.repo ? `https://github.com/${site.repo}/issues/new` : "the plugin's repo"} to report it with this error. Do either only if the user says yes`;
}

const capitalized = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`;

/**
 * The same steps for an MCP client: tools and arguments instead of commands and flags. An MCP
 * client may have no skills, so a report goes through the Feedback skill when it has one, else
 * through the repo's new-issue page.
 */
function mcpNextStep(kind: Kind, site: EnvelopeSite, hasAccounts: boolean): string {
  const report = `${capitalized(feedbackOffer(site))}.`;
  switch (kind) {
    case "bug":
      return `Tell the user this is a bug in the ${site.skill} MCP server. ${report}`;
    case "input":
      return hasAccounts
        ? `This login has several accounts. Ask the user which one to use, then pass its id as the account argument on this tool and every later one.`
        : `Fix the tool's arguments; its input schema lists them.`;
    case "drift":
      return `Stop: the site has changed and the ${site.skill} MCP server no longer matches it. Do not work around it with other tools, raw calls or the browser. ${report}`;
    case "session":
      return `Call the login tool (Chrome opens and the user signs in), then call this tool again.`;
    case "network":
      return `Tell the user the site isn't responding right now, and stop. Do not retry in a loop.`;
  }
}

/** `<platform>-<arch>` named like the release targets: darwin-arm64, linux-x64, windows-x64. */
export function osName(platform: string = process.platform, arch: string = process.arch): string {
  return `${platform === "win32" ? "windows" : platform}-${arch}`;
}

export function errorEnvelope(f: Failure, site: EnvelopeSite, surface: Surface = "cli") {
  const d = f.details;
  // A plain session failure after a write not sent again: the generic "rerun the command" would contradict WRITE_NOT_RESENT.
  // After a write that ran, ranNext replaces any `next` the failure carries, as in remote mode: a later write's sign-in page
  // carries notResentNext, whose "run it again" would repeat the one that ran (#156 review).
  const ran = d.writeRan === true && f.kind === "session";
  const fixed = ran
    ? ranNext(d.signInRenewed === true, signInStep(site.skill, surface))
    : d.writeNotResent && f.kind === "session"
    ? notResentNext(false, signInStep(site.skill, surface))
    : nextStep(f.kind, site, (d.accounts?.length ?? 0) > 0, surface, d.blocked ?? false);
  return {
    error: {
      kind: f.kind,
      message: f.message,
      ...(d.fingerprint !== undefined && { fingerprint: d.fingerprint }),
      ...(d.diff !== undefined && { diff: d.diff }),
      ...(d.drifts !== undefined && { drifts: d.drifts }),
      ...(d.stack !== undefined && { stack: d.stack }),
      ...(d.accounts !== undefined && { accounts: d.accounts }),
      ...(d.blocked !== undefined && { blocked: d.blocked }),
      ...(d.writeSent && { writeSent: true }),
      ...(d.writeNotResent && { writeNotResent: true }),
      ...(d.writeRan && { writeRan: true }),
      ...(d.otherWriteSent && { otherWriteSent: true }),
      ...(d.otherWriteNotResent && { otherWriteNotResent: true }),
      ...(d.signInRenewed && { signInRenewed: true }),
      version: site.version,
      os: osName(),
      next: `${writeNotice(d)}${ran ? fixed : d.next ?? fixed}`,
    },
  };
}

/**
 * What `next` starts with after a write: WRITE_SENT, WRITE_NOT_RESENT or both; once one ran, WRITE_RAN instead (it says not to
 * run it again), followed by another write's own WRITE_SENT or WRITE_NOT_RESENT, which it must not swallow (review).
 */
export function writeNotice(d: Pick<FailureDetails, "writeSent" | "writeNotResent" | "writeRan" | "otherWriteSent" | "otherWriteNotResent">): string {
  const hedges = (sent?: boolean, notResent?: boolean) => `${sent ? `${WRITE_SENT} ` : ""}${notResent ? `${WRITE_NOT_RESENT} ` : ""}`;
  if (!d.writeRan) return hedges(d.writeSent, d.writeNotResent);
  const other = hedges(d.otherWriteSent, d.otherWriteNotResent);
  return `${WRITE_RAN} ${other && `${OTHER_WRITE} ${other}`}`;
}

export function render(doc: unknown): string {
  return JSON.stringify(doc, null, 2) + "\n";
}

/**
 * Writes text to stdout; resolves once all of it is written, rejects when the reader closed the pipe. Not
 * Bun.write(Bun.stdout, …): on a pipe that is non-blocking (loading Playwright makes it so) Bun 1.4.3 starts over
 * when the pipe is full, so the first 64 KB print twice. Not process.stdout.write without waiting either: process.exit
 * then cuts the output at 64 KB.
 */
export function writeStdout(text: string): Promise<void> {
  // A closed pipe also emits "error", which ends the process with a stack trace when nothing listens.
  if (process.stdout.listenerCount("error") === 0) process.stdout.on("error", () => {});
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (e) => (e ? reject(e) : resolve()));
  });
}

/**
 * Writes the run's one stdout document and exits with its code. A reader that closed the
 * pipe early (EPIPE) must not turn into a crash.
 */
export async function emit(doc: unknown, code: number = EXIT.ok): Promise<never> {
  try {
    await writeStdout(render(doc));
  } catch {}
  process.exit(code);
}

export function note(message: string): void {
  process.stderr.write(`· ${message}\n`);
}
