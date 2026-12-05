// When a Capture says the site refused its Chrome (tools/lib/refused-page.ts), without a browser.
import { describe, expect, test } from "bun:test";
import { LoadLog, pageAnswer, refusedPage, type PageAnswer } from "../tools/lib/refused-page";

const BLOCK_PAGE = "<html><head><title>Attention Required! | Cloudflare</title></head><body></body></html>";

async function refusal(pages: (PageAnswer | undefined)[], fetches: number[] = []): Promise<PageAnswer | undefined> {
  const log = new LoadLog();
  for (const p of pages) log.addPage(Promise.resolve(p));
  for (const status of fetches) log.addFetch(status);
  await log.settle();
  return log.refusal();
}

describe("pageAnswer", () => {
  test("the status, and the bot wall whose block page or header it is", () => {
    expect(pageAnswer(200, [], "<h1>Hi</h1>")).toEqual({ status: 200 });
    expect(pageAnswer(403, [], BLOCK_PAGE)).toEqual({ status: 403, blocked: "cloudflare" });
    expect(pageAnswer(403, [{ name: "cf-mitigated", value: "challenge" }], undefined)).toEqual({ status: 403, blocked: "cloudflare" });
    expect(pageAnswer(403, [], JSON.stringify({ url: "https://geo.captcha-delivery.com/x" }))).toEqual({ status: 403, blocked: "datadome" });
  });

  test("several Set-Cookie lines are each appended", () => {
    const cookies = ["a=1; Path=/", "b=2; Path=/"].map((value) => ({ name: "set-cookie", value }));
    expect(pageAnswer(503, cookies, undefined)).toEqual({ status: 503 });
  });
});

describe("LoadLog.refusal", () => {
  test("the last page load answered 403, 429 or 503, or a block page at any status", async () => {
    for (const status of [403, 429, 503]) expect(await refusal([{ status }])).toEqual({ status });
    expect(await refusal([{ status: 200, blocked: "cloudflare" }])).toEqual({ status: 200, blocked: "cloudflare" });
    for (const status of [200, 304, 401, 404, 500]) expect(await refusal([{ status }])).toBeUndefined();
    expect(await refusal([])).toBeUndefined();
  });

  test("a fetch that answered 2xx or 304 is data; any other answer is not", async () => {
    for (const status of [200, 204, 304]) expect(await refusal([{ status: 403 }], [status])).toBeUndefined();
    expect(await refusal([{ status: 403 }], [401, 403, 500])).toEqual({ status: 403 });
  });

  test("a fetch a block page sent is the wall's, not data; one sent from any other page, or from a page load that never finished, is (#159)", async () => {
    const counts = async (from: PageAnswer, added = true) => {
      const log = new LoadLog();
      const sender = Promise.resolve(from);
      if (added) log.addPage(sender);
      log.addPage(Promise.resolve({ status: 403, blocked: "imperva" }));
      log.addFetch(200, sender);
      await log.settle();
      return log.refusal() === undefined;
    };
    expect(await counts({ status: 403, blocked: "imperva" })).toBe(false);
    expect(await counts({ status: 200, blocked: "cloudflare" })).toBe(false);
    expect(await counts({ status: 403 })).toBe(true);
    expect(await counts({ status: 403, blocked: "imperva" }, false)).toBe(true);
  });

  test("another page load with data counts like a fetch, a block page that answered 200 does not", async () => {
    expect(await refusal([{ status: 200 }, { status: 403 }])).toBeUndefined();
    expect(await refusal([{ status: 200, blocked: "cloudflare" }, { status: 403 }])).toEqual({ status: 403 });
    expect(await refusal([{ status: 403 }, { status: 200 }])).toBeUndefined();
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
});
