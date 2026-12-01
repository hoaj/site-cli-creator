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
    expect(blocked).toContain("so the Task's data never loaded. A wall may refuse only headless Chrome: capture again without --headless");
    expect(blocked).toEndWith("The CLI will likely meet the same wall: reference/fix.md#2c-a-bot-block.");
  });
});
