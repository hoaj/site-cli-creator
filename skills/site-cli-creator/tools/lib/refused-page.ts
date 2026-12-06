// Whether a site refused the Capture's Chrome (#119): what each page load answered, whether anything else
// answered with data, and the sentence that says so. No Playwright here, so the rule can be tested with
// plain objects; capture.ts reads the answers.
import { blockSignal } from "../../starter/skill/cli/src/runtime/bot-wall";
import { parsedBody } from "../../starter/skill/cli/src/runtime/decode-body";
import { bodyShape } from "./body-shape";
import { outlineHasData } from "./html-outline";

/** The statuses of a refused page load: the Capture's own rule (ARCHITECTURE §6). */
const REFUSALS = new Set([403, 429, 503]);

/**
 * How long settle waits for the answer of a page load a call was sent from that never finished (#219). Its answer
 * is read from the moment it answered, so one the tab moved on from has it at once; one still loading may never.
 */
const UNFINISHED_MS = 2_000;

/** An answer with data: 2xx, or a 304 the profile's cache revalidated. */
const withData = (status: number) => (status >= 200 && status < 300) || status === 304;

/** The statuses of a call the site refused to this session (#221). */
const DENIALS = new Set([401, 403]);

/** A redirect hop: no answer of its own, the request it leads to is one. */
const isRedirect = (status: number) => status >= 300 && status < 400 && status !== 304;

/**
 * A main-frame page load's answer: its status, the bot wall whose block page it is, `noData` when its HTML
 * holds nothing to read (a SPA's empty shell; the recorder's rule for an HTML Operation, outlineHasData; or a
 * 2xx HTML answer with an empty body, while a 304's is empty because the cache holds the page), and
 * `unread` when its body could not be read (a challenge whose script moved on before Chromium gave the body):
 * unknown, neither data nor a wall (#162).
 */
export type PageAnswer = { status: number; blocked?: string; noData?: true; unread?: true };

/** A refused last page load, and `earlierData` when an earlier page load or call answered with data (#160). */
export type Refusal = PageAnswer & { earlierData?: true };

/**
 * A page load's answer. The bot protection is told as the CLI tells one (blockSignal); only the status, the
 * vendor's name and whether the HTML holds data are kept. Headers go in one line at a time: a response's
 * Set-Cookie lines joined into one value (Playwright's allHeaders) are no valid header value. A line Headers
 * rejects (a value outside Latin-1, an invalid name) is skipped, so the page load is still read (#161).
 */
export function pageAnswer(status: number, headerLines: { name: string; value: string }[], body: string | undefined): PageAnswer {
  const headers = new Headers();
  for (const { name, value } of headerLines) {
    try {
      headers.append(name, value);
    } catch {}
  }
  const blocked = blockSignal(status, headers, body === undefined ? undefined : parsedBody(body));
  if (blocked) return { status, blocked };
  if (body === undefined) return { status, unread: true };
  const shape = bodyShape(body, headers.get("content-type"));
  // An empty 2xx HTML page holds nothing to read either; a 304 is empty because the cache holds the page.
  const empty = shape.kind === "empty" && status >= 200 && status < 300 && !!headers.get("content-type")?.includes("html");
  return { status, ...(empty || (shape.kind === "html" && !outlineHasData(shape.outline)) ? { noData: true as const } : {}) };
}

/** What a Capture's page loads and calls answered, sign-in steps aside. */
export class LoadLog {
  /** In the order the page loads finished. */
  private readonly pages: Promise<PageAnswer | undefined>[] = [];
  /** The page loads on a login host (site.ts login.hosts, --login-host). */
  private readonly loginHostPages = new Set<Promise<PageAnswer | undefined>>();
  /** Each fetch's status, the answer of the page load it was sent from, and whether it went to a login host. */
  private readonly fetches: { status: number; from?: Promise<PageAnswer | undefined>; loginHost: boolean }[] = [];
  private loads: PageAnswer[] = [];
  private denials: number[] | undefined;
  /** A call with data sent from the last page load, and one sent from any other (or from none the rule read). */
  private fetchedOnLast = false;
  private fetchedElsewhere = false;

  /** A main-frame page load on the recorded hosts; one whose answer cannot be read counts for nothing. */
  addPage(answer: Promise<PageAnswer | undefined>, loginHost = false): void {
    this.pages.push(answer);
    if (loginHost) this.loginHostPages.add(answer);
  }

  /**
   * The status of a fetch, XHR or event stream, and `sentFrom`: the answer of the tab's page load it was sent
   * from, the same promise as given to addPage. Never a frame's document: a block page may frame a resource of
   * the site that answers 200. A block page's own calls (a vendor's sensor on the site's origin) are no data
   * either (#159), also when that page load never finished (a challenge that moves on at once, never given to
   * addPage): settle waits up to UNFINISHED_MS for its answer, and a call whose page load's answer never came is data (#219).
   * `loginHost`: sent to a login host, so it is no data call of the Task for denied().
   */
  addFetch(status: number, sentFrom?: Promise<PageAnswer | undefined>, loginHost = false): void {
    this.fetches.push({ status, from: sentFrom, loginHost });
  }

  /** Waits for every page load's answer; call it before the browser closes. */
  async settle(): Promise<void> {
    const answers = new Map(await Promise.all(this.pages.map(async (p) => [p, await p.catch(() => undefined)] as const)));
    const read = [...answers].filter((e): e is [Promise<PageAnswer | undefined>, PageAnswer] => e[1] !== undefined);
    this.loads = read.map(([, a]) => a);
    const last = read.at(-1)?.[0];
    const unfinished = [...new Set(this.fetches.map((f) => f.from))].filter((from): from is Promise<PageAnswer | undefined> => from !== undefined && !answers.has(from));
    if (unfinished.length) {
      const timeout = Bun.sleep(UNFINISHED_MS).then(() => undefined);
      const late = await Promise.all(unfinished.map(async (p) => [p, await Promise.race([p.catch(() => undefined), timeout])] as const));
      for (const [p, answer] of late) answers.set(p, answer);
    }
    const own = this.fetches.filter(({ from }) => !(from && answers.get(from)?.blocked));
    const data = own.filter((f) => withData(f.status)).map((f) => f.from);
    this.fetchedOnLast = data.some((from) => from !== undefined && from === last);
    this.fetchedElsewhere = data.some((from) => from === undefined || from !== last);
    // The Task's data calls: its fetches on the site's hosts, or with none, its page loads there (an HTML Task).
    const fetched = own.filter((f) => !f.loginHost && !isRedirect(f.status)).map((f) => f.status);
    const loaded = read.filter(([p, a]) => !this.loginHostPages.has(p) && !a.blocked && !isRedirect(a.status)).map(([, a]) => a.status);
    const calls = fetched.length ? fetched : loaded;
    this.denials = calls.length && calls.every((s) => DENIALS.has(s)) ? [...new Set(calls)].sort((a, b) => a - b) : undefined;
  }

  /**
   * The statuses, when the site answered every data call of the Task with 401 or 403 (#221): its fetches, XHRs and
   * event streams, or with none, its page loads. Sign-in steps, calls and page loads on a login host, a block page's
   * own calls and redirect hops aside. The site refused this session: the data never loaded.
   */
  denied(): number[] | undefined {
    return this.denials;
  }

  /**
   * The tab's last page load, when it was refused and no call it sent answered with data. With nothing else
   * that answered with data, the Task's data never loaded; when an earlier page load or another call did, it is
   * marked `earlierData`: the data may have come from there (#160). A page that loaded with data (not a block
   * page, a body that was read, #162, and HTML with something to read: not a SPA's empty shell) counts like a
   * fetch: the data may be in its HTML. A fetch a block page sent does not (addFetch).
   */
  refusal(): Refusal | undefined {
    const last = this.loads.at(-1);
    if (!last || !(REFUSALS.has(last.status) || last.blocked) || this.fetchedOnLast) return undefined;
    const pageData = this.loads.some((a) => !a.blocked && !a.unread && !a.noData && withData(a.status));
    return this.fetchedElsewhere || pageData ? { ...last, earlierData: true } : last;
  }
}

/**
 * What a Capture says when its page load was refused. `kept`: an earlier Capture of the Task was kept, so no
 * shapes were written (#158). After earlier data, a note: the Capture was written (or the earlier one kept), and the
 * steps hold only if the Task's data was meant to come from that last page (#160); when the earlier one was kept, and
 * the data came from an earlier page, the --script ends before the refused page.
 */
export function refusedPage({ status, blocked, earlierData }: Refusal, headless: boolean, kept: boolean): string {
  const retry =
    (headless ? "A wall may refuse only headless Chrome: capture again without --headless (--script still drives the page). " : "") +
    "A challenge solved in the window sends its answer as a write, which a read Task aborts (stderr names each aborted write): capture again with --allow-read <its path>. ";
  if (earlierData) {
    return (
      `The tab's last page load answered ${status}${blocked ? `, the block page of a bot wall (${blocked})` : ""}, but an earlier page load or call answered with data (2xx or 304)` +
      `${kept ? "; the earlier Capture of the Task was kept all the same" : ", so this Capture was written"}. ` +
      `If the Task's data was meant to come from that last page, the site refused this Chrome there${blocked ? "" : " (a bot wall, a blocked address) or is down"}: ${retry}` +
      `${blocked ? "If the wall stays" : "If it is a bot wall"}, follow the bot-block ladder: reference/fix.md#2c-a-bot-block.` +
      (kept ? " If the Task's data really came from an earlier page, end the --script (or the clicks) before the refused page and capture again." : "")
    );
  }
  const what = blocked
    ? `The tab's last page load answered ${status}, the block page of a bot wall (${blocked}), and no other call answered with data (2xx or 304), sign-in steps and a block page's own calls aside: the site refused this Chrome`
    : `The tab's last page load answered ${status} and no other call answered with data (2xx or 304), sign-in steps and a block page's own calls aside: the site refused this Chrome (a bot wall, a blocked address) or is down`;
  return (
    `${what}, so the Task's data never loaded${kept ? "" : " and the shapes hold only the refusal"}. ` +
    retry +
    `${blocked ? "The CLI will likely meet the same wall" : "If it is a bot wall, the CLI will likely meet it too"}: reference/fix.md#2c-a-bot-block.`
  );
}

/** What sameDenials reads of an Operation: a shape file's, or the recorder's. */
export type Answered = { operation: string; loginFlow?: true; responses: { status: number }[] };

/**
 * Whether the earlier Capture of the Task got the same denials (#221, review): every Operation that answered 401 or 403
 * now, sign-in steps aside, was in the earlier Capture and never answered with data there (a public page's call that
 * asks who is signed in). The denial is then part of the site, not of this session. A denied Operation the earlier
 * Capture lacks, or that answered with data there, is a change: the denial counts.
 */
export function sameDenials(earlier: Answered[], now: Answered[]): boolean {
  const before = new Map<string, boolean>();
  for (const op of earlier) if (op.responses.length) before.set(op.operation, (before.get(op.operation) ?? false) || op.responses.some((r) => withData(r.status)));
  const denied = now.filter((op) => !op.loginFlow && op.responses.some((r) => DENIALS.has(r.status)));
  return denied.length > 0 && denied.every((op) => before.get(op.operation) === false);
}

/**
 * What a Capture says when the site answered every data call with 401 or 403 (#221). `kept`: an earlier Capture of
 * the Task was kept, and the error has already said why, so only the next steps follow.
 */
export function deniedCalls(statuses: number[], headless: boolean, kept: boolean): string {
  const s = statuses.join(" or ");
  return (
    (kept ? "" : `The site answered every data call of this Capture with ${s} (sign-in steps aside), so the shapes hold only its error answers, not the Task's data. `) +
    `If this Chrome was signed out, sign in ${headless ? "in a window (capture again without --headless)" : "in its window"} and capture again. ` +
    `If it was signed in and the CLI gets the same ${s} (an auth Drift), the site fails for its own page too: nothing in the plugin is wrong, so check again later (reference/fix.md#2a-drift).`
  );
}
