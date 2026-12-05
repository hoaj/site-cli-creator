// Whether a site refused the Capture's Chrome (#119): what each page load answered, whether anything else
// answered with data, and the sentence that says so. No Playwright here, so the rule can be tested with
// plain objects; capture.ts reads the answers.
import { blockSignal } from "../../starter/skill/cli/src/runtime/bot-wall";
import { parsedBody } from "../../starter/skill/cli/src/runtime/decode-body";

/** The statuses of a refused page load: the Capture's own rule (ARCHITECTURE §6). */
const REFUSALS = new Set([403, 429, 503]);

/** An answer with data: 2xx, or a 304 the profile's cache revalidated. */
const withData = (status: number) => (status >= 200 && status < 300) || status === 304;

/** A main-frame page load's answer: its status, and the bot wall whose block page it is. */
export type PageAnswer = { status: number; blocked?: string };

/**
 * A page load's answer. The bot protection is told as the CLI tells one (blockSignal); only the status and the
 * vendor's name are kept. Headers go in one line at a time: a response's Set-Cookie lines joined into one value
 * (Playwright's allHeaders) are no valid header value.
 */
export function pageAnswer(status: number, headerLines: { name: string; value: string }[], body: string | undefined): PageAnswer {
  const headers = new Headers();
  for (const { name, value } of headerLines) headers.append(name, value);
  const blocked = blockSignal(status, headers, body === undefined ? undefined : parsedBody(body));
  return { status, ...(blocked ? { blocked } : {}) };
}

/** What a Capture's page loads and calls answered, sign-in steps aside. */
export class LoadLog {
  /** In the order the page loads finished. */
  private readonly pages: Promise<PageAnswer | undefined>[] = [];
  /** Each fetch with data, and the answer of the page load it was sent from. */
  private readonly fetches: (Promise<PageAnswer | undefined> | undefined)[] = [];
  private loads: PageAnswer[] = [];
  private fetchedData = false;

  /** A main-frame page load on the recorded hosts; one whose answer cannot be read counts for nothing. */
  addPage(answer: Promise<PageAnswer | undefined>): void {
    this.pages.push(answer);
  }

  /**
   * The status of a fetch, XHR or event stream, and `sentFrom`: the answer of the tab's page load it was sent
   * from, the same promise as given to addPage. Never a frame's document: a block page may frame a resource of
   * the site that answers 200. A block page's own calls (a vendor's sensor on the site's origin) are no data
   * either (#159); a call sent from a page load that never finished (never given to addPage) is.
   */
  addFetch(status: number, sentFrom?: Promise<PageAnswer | undefined>): void {
    if (withData(status)) this.fetches.push(sentFrom);
  }

  /** Waits for every page load's answer; call it before the browser closes. */
  async settle(): Promise<void> {
    const answers = new Map(await Promise.all(this.pages.map(async (p) => [p, await p.catch(() => undefined)] as const)));
    this.loads = [...answers.values()].filter((a): a is PageAnswer => a !== undefined);
    this.fetchedData = this.fetches.some((from) => !(from && answers.get(from)?.blocked));
  }

  /**
   * The tab's last page load, when it was refused and nothing else answered with data: the Task's data never
   * loaded. A page that loaded with data (not a block page) counts like a fetch: the data may be in its HTML.
   * A fetch a block page sent does not (addFetch).
   */
  refusal(): PageAnswer | undefined {
    const last = this.loads.at(-1);
    const pageData = this.loads.some((a) => !a.blocked && withData(a.status));
    return last && (REFUSALS.has(last.status) || last.blocked) && !this.fetchedData && !pageData ? last : undefined;
  }
}

/**
 * What a Capture says when its page load was refused. `kept`: an earlier Capture of the Task was kept, so no
 * shapes were written (#158).
 */
export function refusedPage({ status, blocked }: PageAnswer, headless: boolean, kept: boolean): string {
  const what = blocked
    ? `The tab's last page load answered ${status}, the block page of a bot wall (${blocked}), and no other call answered with data (2xx or 304), sign-in steps and a block page's own calls aside: the site refused this Chrome`
    : `The tab's last page load answered ${status} and no other call answered with data (2xx or 304), sign-in steps and a block page's own calls aside: the site refused this Chrome (a bot wall, a blocked address) or is down`;
  return (
    `${what}, so the Task's data never loaded${kept ? "" : " and the shapes hold only the refusal"}. ` +
    (headless ? "A wall may refuse only headless Chrome: capture again without --headless (--script still drives the page). " : "") +
    "A challenge solved in the window sends its answer as a write, which a read Task aborts (stderr names each aborted write): capture again with --allow-read <its path>. " +
    `${blocked ? "The CLI will likely meet the same wall" : "If it is a bot wall, the CLI will likely meet it too"}: reference/fix.md#2c-a-bot-block.`
  );
}
