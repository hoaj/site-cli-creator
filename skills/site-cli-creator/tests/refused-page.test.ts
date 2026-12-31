// When a Capture says the site refused its Chrome (tools/lib/refused-page.ts), without a browser.
import { describe, expect, test } from "bun:test";
import { abortedElsewhere, deniedCalls, LoadLog, pageAnswer, refusedPage, type PageAnswer, type Refusal } from "../tools/lib/refused-page";

const BLOCK_PAGE = "<html><head><title>Attention Required! | Cloudflare</title></head><body></body></html>";
/** A SPA's empty shell: nothing to read until its script loads the data. */
const SHELL_PAGE = '<!doctype html><html><head><title>Shop</title><script src="/app.js"></script></head><body><div id="root"></div></body></html>';
const HTML = [{ name: "content-type", value: "text/html; charset=utf-8" }];

async function refusal(pages: (PageAnswer | undefined)[], fetches: number[] = []): Promise<Refusal | undefined> {
  const log = new LoadLog();
  for (const p of pages) log.addPage(Promise.resolve(p));
  for (const status of fetches) log.addFetch(status, undefined, false, []);
  await log.settle();
  return log.refusal();
}

describe("pageAnswer", () => {
  test("the status, and the bot wall whose block page or header it is", () => {
    expect(pageAnswer(200, [], "<h1>Hi</h1>")).toEqual({ status: 200 });
    expect(pageAnswer(403, [], BLOCK_PAGE)).toEqual({ status: 403, blocked: "cloudflare" });
    expect(pageAnswer(403, [{ name: "cf-mitigated", value: "challenge" }], undefined)).toEqual({ status: 403, blocked: "cloudflare" });
    expect(pageAnswer(403, [], JSON.stringify({ url: "https://geo.captcha-delivery.com/x" }))).toEqual({ status: 403, blocked: "datadome" });
    expect(pageAnswer(202, [{ name: "x-amzn-waf-action", value: "challenge" }], undefined)).toEqual({ status: 202, blocked: "aws-waf" });
  });

  test("a page whose HTML holds nothing to read (a SPA's empty shell) is marked noData; one with text or JSON, or a 304 with an empty body, is not (#160)", () => {
    expect(pageAnswer(200, HTML, SHELL_PAGE)).toEqual({ status: 200, noData: true });
    expect(pageAnswer(200, HTML, "<html><body><p>Hi</p></body></html>")).toEqual({ status: 200 });
    expect(pageAnswer(200, [{ name: "content-type", value: "application/json" }], "{}")).toEqual({ status: 200 });
    expect(pageAnswer(304, HTML, "")).toEqual({ status: 304 });
  });

  test("a 2xx HTML page load with an empty body holds nothing to read either: noData; a 304 revalidated from cache and a body of another type stay data (review, #160)", () => {
    expect(pageAnswer(200, HTML, "")).toEqual({ status: 200, noData: true });
    expect(pageAnswer(204, HTML, "")).toEqual({ status: 204, noData: true });
    expect(pageAnswer(304, HTML, "")).toEqual({ status: 304 });
    expect(pageAnswer(200, [{ name: "content-type", value: "application/json" }], "")).toEqual({ status: 200 });
    expect(pageAnswer(200, [], "")).toEqual({ status: 200 });
  });

  test("a page whose body could not be read is marked unread, unless its status or headers tell the wall (#162)", () => {
    expect(pageAnswer(200, HTML, undefined)).toEqual({ status: 200, unread: true });
    expect(pageAnswer(503, [], undefined)).toEqual({ status: 503, unread: true });
    expect(pageAnswer(403, [{ name: "cf-mitigated", value: "challenge" }], undefined)).toEqual({ status: 403, blocked: "cloudflare" });
  });

  test("several Set-Cookie lines are each appended", () => {
    const cookies = ["a=1; Path=/", "b=2; Path=/"].map((value) => ({ name: "set-cookie", value }));
    expect(pageAnswer(503, cookies, "")).toEqual({ status: 503 });
  });

  test("a header Headers rejects (a value outside Latin-1, a control character, an invalid name) is skipped, not the page load (#161)", () => {
    const rejected = [
      { name: "x-note", value: "✓" },
      { name: "x-line", value: "a\nb" },
      { name: "bad name", value: "v" },
    ];
    expect(pageAnswer(403, [...rejected, { name: "cf-mitigated", value: "challenge" }], undefined)).toEqual({ status: 403, blocked: "cloudflare" });
    expect(pageAnswer(503, rejected, "")).toEqual({ status: 503 });
    expect(pageAnswer(200, [...rejected, ...HTML], SHELL_PAGE)).toEqual({ status: 200, noData: true });
  });
});

describe("LoadLog.refusal", () => {
  test("the last page load answered 403, 429 or 503, or a block page at any status", async () => {
    for (const status of [403, 429, 503]) expect(await refusal([{ status }])).toEqual({ status });
    expect(await refusal([{ status: 200, blocked: "cloudflare" }])).toEqual({ status: 200, blocked: "cloudflare" });
    for (const status of [200, 304, 401, 404, 500]) expect(await refusal([{ status }])).toBeUndefined();
    expect(await refusal([])).toBeUndefined();
  });

  test("an AWS WAF challenge (202 with its header) is a refused page load (#287)", async () => {
    expect(await refusal([{ status: 202, blocked: "aws-waf" }])).toEqual({ status: 202, blocked: "aws-waf" });
  });

  test("a fetch that answered 2xx or 304 is data (earlierData); any other answer is not", async () => {
    for (const status of [200, 204, 304]) expect(await refusal([{ status: 403 }], [status])).toEqual({ status: 403, earlierData: true });
    expect(await refusal([{ status: 403 }], [401, 403, 500])).toEqual({ status: 403 });
  });

  test("a fetch a block page sent is the wall's, not data, also when that page load never finished (a challenge that reloads at once); one sent from any other page is data (#159, #219)", async () => {
    const counts = async (from: PageAnswer, added = true) => {
      const log = new LoadLog();
      const sender = Promise.resolve(from);
      if (added) log.addPage(sender);
      log.addPage(Promise.resolve({ status: 403, blocked: "imperva" }));
      log.addFetch(200, sender, false, []);
      await log.settle();
      return log.refusal()?.earlierData === true;
    };
    expect(await counts({ status: 403, blocked: "imperva" })).toBe(false);
    expect(await counts({ status: 200, blocked: "cloudflare" })).toBe(false);
    expect(await counts({ status: 403 })).toBe(true);
    expect(await counts({ status: 403, blocked: "imperva" }, false)).toBe(false);
    expect(await counts({ status: 403, blocked: "cloudflare" }, false)).toBe(false);
    expect(await counts({ status: 200 }, false)).toBe(true);
    expect(await counts({ status: 403, unread: true }, false)).toBe(true);
  });

  test("a fetch sent from a page load that never finished and whose answer never comes: settle still ends, and the fetch is data (#219)", async () => {
    const log = new LoadLog();
    log.addPage(Promise.resolve({ status: 403, blocked: "cloudflare" }));
    log.addFetch(200, new Promise<PageAnswer | undefined>(() => {}), false, []);
    const started = Date.now();
    await log.settle();
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(log.refusal()).toEqual({ status: 403, blocked: "cloudflare", earlierData: true });
  });

  test("another page load with data counts like a fetch, a block page that answered 200 does not", async () => {
    expect(await refusal([{ status: 200 }, { status: 403 }])).toEqual({ status: 403, earlierData: true });
    expect(await refusal([{ status: 200, blocked: "cloudflare" }, { status: 403 }])).toEqual({ status: 403 });
    expect(await refusal([{ status: 403 }, { status: 200 }])).toBeUndefined();
  });

  test("an earlier page load whose HTML holds no data (a SPA's empty shell) does not hide the refusal (#160)", async () => {
    const wall = pageAnswer(403, HTML, BLOCK_PAGE);
    expect(await refusal([pageAnswer(200, HTML, SHELL_PAGE), wall])).toEqual({ status: 403, blocked: "cloudflare" });
    expect(await refusal([pageAnswer(200, HTML, SHELL_PAGE), { status: 503 }])).toEqual({ status: 503 });
    expect(await refusal([pageAnswer(200, HTML, "<html><body><p>Hi</p></body></html>"), wall])).toEqual({ status: 403, blocked: "cloudflare", earlierData: true });
    // A challenge interstitial that answers 200 with an empty body, then reloads into the block page (review).
    expect(await refusal([pageAnswer(200, HTML, ""), wall])).toEqual({ status: 403, blocked: "cloudflare" });
  });

  test("the last page load refused after an earlier page load or call with data (a home page with text): still a refusal, marked earlierData, so the Capture keeps it as a note (#160)", async () => {
    const wall = pageAnswer(403, HTML, BLOCK_PAGE);
    const home = pageAnswer(200, HTML, "<html><body><h1>Welcome</h1><p>Offers</p></body></html>");
    expect(await refusal([home, wall])).toEqual({ status: 403, blocked: "cloudflare", earlierData: true });
    expect(await refusal([home, { status: 503 }])).toEqual({ status: 503, earlierData: true });
    // A call with data from an earlier page, or one tied to no page load the rule read, is earlier data too.
    const log = new LoadLog();
    const earlier = Promise.resolve(home);
    log.addPage(earlier);
    log.addPage(Promise.resolve(wall));
    log.addFetch(200, earlier, false, []);
    await log.settle();
    expect(log.refusal()).toEqual({ status: 403, blocked: "cloudflare", earlierData: true });
    expect(await refusal([{ status: 403 }], [200])).toEqual({ status: 403, earlierData: true });
    // A call with data that the refused page itself sent (no block page) is the Task's data: no refusal at all.
    const own = new LoadLog();
    const forbidden = Promise.resolve<PageAnswer>({ status: 403 });
    own.addPage(Promise.resolve(home));
    own.addPage(forbidden);
    own.addFetch(200, forbidden, false, []);
    await own.settle();
    expect(own.refusal()).toBeUndefined();
  });

  test("an earlier page load whose body could not be read (a 200 challenge whose script moved on at once) is unknown: no data, and no wall (#162)", async () => {
    const wall = pageAnswer(403, HTML, BLOCK_PAGE);
    expect(await refusal([pageAnswer(200, HTML, undefined), wall])).toEqual({ status: 403, blocked: "cloudflare" });
    expect(await refusal([pageAnswer(200, HTML, undefined), { status: 503 }])).toEqual({ status: 503 });
    expect(await refusal([pageAnswer(200, HTML, undefined)])).toBeUndefined();
    expect(await refusal([wall, pageAnswer(200, HTML, undefined)])).toBeUndefined();
  });

  test("only the last page load can be the refusal, and one whose answer cannot be read is left out", async () => {
    expect(await refusal([{ status: 403 }, { status: 404 }])).toBeUndefined();
    expect(await refusal([{ status: 403 }, undefined])).toEqual({ status: 403 });
    const log = new LoadLog();
    log.addPage(Promise.resolve({ status: 429 }));
    log.addPage(Promise.reject(new Error("no body")));
    await log.settle();
    expect(log.refusal()).toEqual({ status: 429 });
  });
});

describe("LoadLog's data calls: denied and lostData (#221, review)", () => {
  type Fetch = { status: number; from?: Promise<PageAnswer | undefined>; loginHost?: boolean; operations?: string[] };
  async function log(pages: PageAnswer[], fetches: Fetch[]): Promise<LoadLog> {
    const l = new LoadLog();
    for (const p of pages) l.addPage(Promise.resolve(p));
    for (const f of fetches) l.addFetch(f.status, f.from, f.loginHost ?? false, f.operations ?? []);
    await l.settle();
    return l;
  }
  const denied = async (pages: PageAnswer[], fetches: Fetch[]) => (await log(pages, fetches)).denied();
  const page = { status: 200 };
  /** An Operation of the earlier Capture, as its shape file holds it. */
  const op = (operation: string, ...statuses: number[]) => ({ operation, responses: statuses.map((status) => ({ status })) });
  const call = (operation: string, status: number, more: Partial<Fetch> = {}): Fetch => ({ status, operations: [operation], ...more });
  /** Each call's Operation name as the shape files have it: here, as recorded. */
  const same = (call: string) => call;

  test("denied: no data call answered with data and one or more 401 or 403: the statuses of every data call", async () => {
    expect(await denied([page], [{ status: 401 }, { status: 401 }])).toEqual([401]);
    expect(await denied([page], [{ status: 403 }, { status: 401 }])).toEqual([401, 403]);
    expect(await denied([page], [{ status: 401 }, { status: 404 }])).toEqual([401, 404]);
  });

  test("denied: a data call that answered with data (2xx or 304), no 401 or 403, or no data call at all: undefined", async () => {
    for (const status of [200, 204, 304]) expect(await denied([page], [{ status: 401 }, { status }])).toBeUndefined();
    expect(await denied([page], [{ status: 404 }, { status: 500 }])).toBeUndefined();
    expect(await denied([page], [])).toBeUndefined();
    expect(await denied([], [])).toBeUndefined();
  });

  test("page loads are no data calls: a page load that answered 401 or 403, or 200, decides nothing", async () => {
    expect(await denied([{ status: 401 }], [])).toBeUndefined();
    expect(await denied([{ status: 200 }], [{ status: 401 }])).toEqual([401]);
  });

  test("calls on a login host, redirect hops and a block page's own calls are no data calls of the Task", async () => {
    expect(await denied([page], [{ status: 401 }, { status: 200, loginHost: true }])).toEqual([401]);
    expect(await denied([page], [{ status: 302 }, { status: 401 }])).toEqual([401]);
    const wall = Promise.resolve<PageAnswer>({ status: 403, blocked: "imperva" });
    const own = Promise.resolve<PageAnswer>(page);
    const l = new LoadLog();
    l.addPage(own);
    l.addPage(wall);
    l.addFetch(401, own, false, []);
    l.addFetch(200, wall, false, []);
    await l.settle();
    expect(l.denied()).toEqual([401]);
  });

  test("lostData: an Operation that answered with data in the earlier Capture now answers 401 or 403, and no data call answered with data: that Operation and its status", async () => {
    const now = await log([page], [call("GET /api/bills", 401), call("getCustomer", 403), call("GET /api/me", 401)]);
    expect(now.lostData([op("GET /api/bills", 200), op("getCustomer", 304), op("GET /api/me", 401), op("GET /", 200)], same)).toEqual([
      { operation: "GET /api/bills", status: 401 },
      { operation: "getCustomer", status: 403 },
    ]);
    // A batch is one call that carries several Operations.
    expect((await log([page], [{ status: 401, operations: ["a", "getCustomer"] }])).lostData([op("getCustomer", 200)], same)).toEqual([{ operation: "getCustomer", status: 401 }]);
  });

  test("lostData: an Operation the earlier Capture lacks by name never keeps it (the site renamed a call)", async () => {
    expect((await log([page], [call("GET /api/v2/bills", 401)])).lostData([op("GET /api/bills", 200)], same)).toEqual([]);
    expect((await log([page], [call("GET /api/bills", 401)])).lostData([], same)).toEqual([]);
  });

  test("lostData: an earlier Capture that got the same 401 or 403 (signed out then too, or a public page's who-is-signed-in call) keeps nothing", async () => {
    expect((await log([page], [call("GET /api/me", 401)])).lostData([op("GET /api/me", 401)], same)).toEqual([]);
    expect((await log([page], [call("GET /api/me", 401)])).lostData([op("GET /", 200), op("GET /api/me", 401)], same)).toEqual([]);
  });

  test("lostData: a data call that answered with data now keeps nothing, even with the Task's call denied (an accepted limit)", async () => {
    expect((await log([page], [call("GET /api/flags", 200), call("GET /api/bills", 401)])).lostData([op("GET /api/bills", 200)], same)).toEqual([]);
  });

  test("lostData: a page load, a login host's call and a redirect hop are no data calls: none of them is lost", async () => {
    expect((await log([{ status: 401 }], [])).lostData([op("GET /account", 200)], same)).toEqual([]);
    expect((await log([page], [call("GET /api/bills", 401, { loginHost: true })])).lostData([op("GET /api/bills", 200)], same)).toEqual([]);
    expect((await log([page], [call("GET /api/bills", 302)])).lostData([op("GET /api/bills", 200)], same)).toEqual([]);
  });
});

describe("deniedCalls (#221)", () => {
  test("names the statuses, says the shapes hold only errors unless an earlier Capture was kept, and points to fix.md 2a", () => {
    const written = deniedCalls([401, 403], true, "written");
    expect(written).toStartWith("The site answered every data call of this Capture with 401 or 403 (sign-in steps aside), so the shapes hold only its error answers");
    expect(written).toContain("sign in in a window (capture again without --headless)");
    expect(written).toContain("the site fails for its own page too: nothing in the plugin is wrong, so check again later (reference/fix.md#2a-drift).");
    // a new Task's denied Capture is written: the agent must remove it, not build on it or commit it (#221, cold read)
    expect(written).toEndWith("build nothing on these shapes: remove what this Capture wrote (a Task with no earlier Capture: delete its captures folder; over a committed one: git checkout -- <folder> && git clean -fd -- <folder>) and capture again once the site answers with data.");
    const named = deniedCalls([401], false, "named");
    expect(named).not.toContain("build nothing");
    expect(named).toStartWith("If this Chrome was signed out, sign in in its window and capture again.");
    expect(named).toContain("the CLI gets the same 401 (an auth Drift)");
  });

  test("an earlier Capture kept for another reason (a failed --script) whose error has not named the statuses: it still says the data calls answered them, not that shapes were written (#221, review)", () => {
    const kept = deniedCalls([401, 403], false, "kept");
    expect(kept).toStartWith("The site answered every data call of this Capture with 401 or 403 (sign-in steps aside). If this Chrome was signed out");
    expect(kept).not.toContain("the shapes hold");
  });
});

describe("refusedPage", () => {
  test("names the wall when there is one, --headless when it was used, and the shapes unless an earlier Capture was kept", () => {
    const plain = refusedPage({ status: 503 }, false, false);
    expect(plain).toStartWith("The tab's last page load answered 503 and no other call answered with data");
    expect(plain).toContain("and the shapes hold only the refusal. A challenge solved in the window");
    expect(plain).toEndWith("If it is a bot wall, the CLI will likely meet it too: reference/fix.md#2c-a-bot-block.");
    const blocked = refusedPage({ status: 403, blocked: "cloudflare" }, true, true);
    expect(blocked).toContain("the block page of a bot wall (cloudflare)");
    // Every block page's own calls are set aside (LoadLog.settle), also when the last page load is a plain refusal (review, #159).
    for (const hint of [plain, blocked]) expect(hint).toContain("no other call answered with data (2xx or 304), sign-in steps and a block page's own calls aside:");
    expect(blocked).toContain("so the Task's data never loaded. A wall may refuse only headless Chrome: capture again without --headless");
    expect(blocked).toEndWith("The CLI will likely meet the same wall: reference/fix.md#2c-a-bot-block.");
  });

  test("after earlier data: a note that the last page load was refused and the Capture was written, and the bot-block ladder if the Task's data was meant to come from that page (#160)", () => {
    const blocked = refusedPage({ status: 403, blocked: "cloudflare", earlierData: true }, true, false);
    expect(blocked).toStartWith("The tab's last page load answered 403, the block page of a bot wall (cloudflare), but an earlier page load or call answered with data (2xx or 304), so this Capture was written.");
    expect(blocked).toContain("If the Task's data was meant to come from that last page, the site refused this Chrome there: A wall may refuse only headless Chrome");
    expect(blocked).toContain("--allow-read <its path>");
    expect(blocked).toEndWith("If the wall stays, follow the bot-block ladder: reference/fix.md#2c-a-bot-block.");
    expect(blocked).not.toContain("never loaded");
    const plain = refusedPage({ status: 503, earlierData: true }, false, false);
    expect(plain).toContain("the site refused this Chrome there (a bot wall, a blocked address) or is down:");
    expect(plain).not.toContain("--headless");
    expect(plain).toEndWith("If it is a bot wall, follow the bot-block ladder: reference/fix.md#2c-a-bot-block.");
  });

  test("after earlier data with an earlier Capture of the Task: the note says the earlier Capture was kept, and to end the --script before the refused page if the data came from an earlier one (review, #160)", () => {
    const kept = refusedPage({ status: 403, blocked: "cloudflare", earlierData: true }, false, true);
    expect(kept).toStartWith("The tab's last page load answered 403, the block page of a bot wall (cloudflare), but an earlier page load or call answered with data (2xx or 304); the earlier Capture of the Task was kept all the same.");
    expect(kept).not.toContain("this Capture was written");
    expect(kept).toContain("If the Task's data was meant to come from that last page, the site refused this Chrome there:");
    expect(kept).toEndWith("If the Task's data really came from an earlier page, end the --script (or the clicks) before the refused page and capture again.");
  });
});

describe("abortedElsewhere (#287)", () => {
  test("an aborted write to a bot challenge's answer host names the vendor and --allow-read; any other host keeps the plain line", () => {
    expect(abortedElsewhere("POST", "a1b2c3.token.awswaf.com")).toBe(
      "aborted write outside the recorded hosts: POST a1b2c3.token.awswaf.com (not recorded): the answer to a bot challenge (aws-waf); if the page stays on the challenge, capture again with --allow-read a1b2c3.token.awswaf.com",
    );
    // AWS WAF's SDK integration posts to sdk.awswaf.com hosts.
    expect(abortedElsewhere("POST", "abc123.edge.sdk.awswaf.com")).toBe(
      "aborted write outside the recorded hosts: POST abc123.edge.sdk.awswaf.com (not recorded): the answer to a bot challenge (aws-waf); if the page stays on the challenge, capture again with --allow-read abc123.edge.sdk.awswaf.com",
    );
    const cf = abortedElsewhere("POST", "challenges.cloudflare.com");
    expect(cf).toContain("(cloudflare)");
    expect(cf).toContain("--allow-read challenges.cloudflare.com");
    for (const host of ["collect.analytics.example", "x.token.awswaf.com.example"])
      expect(abortedElsewhere("POST", host)).toBe(`aborted write outside the recorded hosts: POST ${host} (not recorded)`);
  });
});
