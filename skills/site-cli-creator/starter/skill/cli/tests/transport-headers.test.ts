// Which of Chrome's raw headers are the final answer's (transport.ts), from synthetic CDP events: no Chrome needed.
import { expect, test } from "bun:test";
import { chromeRequests } from "../src/runtime/transport";

type Event = [name: string, params: Record<string, unknown>];

/** One request followed through `events`, all of them reported before its headers are asked for. */
async function headersAfter(events: Event[]) {
  const on: Record<string, (event: unknown) => void> = {};
  const cdp = { on: (name: string, listener: (event: unknown) => void) => void (on[name] = listener), send: async () => {} };
  const requests = await chromeRequests({ newCDPSession: async () => cdp } as never, {} as never);
  const own = requests.follow("#tag");
  for (const [name, params] of events) on[`Network.${name}`]!({ requestId: "1", ...params });
  // With every event in, the headers are there at once: "waited" means they were not found.
  const got = await Promise.race([own.headers(500), Bun.sleep(50).then(() => "waited")]);
  own.end();
  return got;
}

const sent: Event = ["requestWillBeSent", { type: "Fetch", request: { urlFragment: "#tag" } }];
const redirected = (status: number): Event => ["requestWillBeSent", { type: "Fetch", request: {}, redirectResponse: { status, headers: { location: "/next" } } }];
const extra = (statusCode: number, cookie: string): Event => ["responseReceivedExtraInfo", { statusCode, headers: { "set-cookie": cookie } }];
const answered: Event = ["responseReceived", { hasExtraInfo: true, response: { status: 200 } }];

test("after a redirect with raw headers of its own, the final answer's are picked", async () => {
  expect(await headersAfter([sent, extra(302, "hop=1"), redirected(302), extra(200, "final=1"), answered])).toEqual([["set-cookie", "final=1"]]);
});

test("after an internal redirect of Chrome's, which has no raw headers, the final answer's Set-Cookie is still found, with no wait", async () => {
  expect(await headersAfter([sent, redirected(307), extra(200, "final=1"), answered])).toEqual([["set-cookie", "final=1"]]);
});
