// ctx.callEach (#296, #293): a detail call per result: a cap, three at once, notFound items skipped, one shared
// Retry-After wait, partial results.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { mcpServer, run } from "../src/main";
import type { Deps } from "../src/runtime/call";
import { CALL_EACH_MAX, defineCommand } from "../src/runtime/command";
import { defineOperation } from "../src/runtime/operation";
import { saveSession } from "../src/runtime/session";
import { callTool, errorOf, fakeFetch, getItem, html, json, listTools, loginSite, makeApp, makeDeps, makeSite, renameItem, tempHome, type Recorded } from "./helpers";

let home: ReturnType<typeof tempHome>;
beforeEach(() => (home = tempHome()));
afterEach(() => home.cleanup());

const goneItem = defineOperation({ ...getItem, notFound: { status: [404] } });

/** `item details`: one callEach over `list`, printing each result's id with the id it was asked for. */
const eachCommand = (op: typeof getItem, list: { id: string }[]) =>
  defineCommand({
    name: "item details",
    summary: "x",
    args: z.object({}),
    uses: [op],
    output: z.object({ items: z.array(z.object({ id: z.string(), asked: z.string() })) }),
    run: async (_, { callEach }) => ({ items: (await callEach(op, list)).map(({ vars, result }) => ({ id: result.id, asked: vars.id })) }),
  });

const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `I${i}` }));
const idOf = (r: Recorded) => new URL(r.url).pathname.split("/").pop()!;
const indexOf = (r: Recorded) => Number(idOf(r).slice(1));
const found = (r: Recorded) => json({ id: idOf(r) });

/** Runs `item details` over `list` against `answer`. */
async function details(list: { id: string }[], answer: (r: Recorded) => Response | Promise<Response>, options: { op?: typeof getItem; site?: ReturnType<typeof makeSite>; deps?: Partial<Deps> } = {}) {
  const op = options.op ?? getItem;
  const { fetch, calls } = fakeFetch(answer);
  const made = makeDeps(fetch, home.dir);
  const slept: number[] = [];
  const deps: Deps = { ...made.deps, sleep: async (ms) => void slept.push(ms), ...options.deps };
  const app = makeApp(options.site ?? makeSite(), deps, { operations: [op], commands: [eachCommand(op, list)] });
  const { output, code } = await run(["item", "details"], app);
  return { output: output as any, code, calls, slept, notes: made.notes, loginCalls: made.loginCalls };
}

const itemIds = (output: any) => output.items.map((i: { id: string }) => i.id);

describe("ctx.callEach (#296)", () => {
  test("at most three at once, the first alone, results in input order with their vars", async () => {
    let inFlight = 0;
    let max = 0;
    const atStart: number[] = [];
    const out = await details(ids(10), async (r) => {
      atStart[indexOf(r)] = ++inFlight;
      max = Math.max(max, inFlight);
      await Bun.sleep((10 - indexOf(r)) * 3);
      inFlight--;
      return found(r);
    });
    expect(out.code).toBe(0);
    expect(max).toBe(3);
    expect([atStart[0], atStart[1]]).toEqual([1, 1]); // I0 alone, and over before I1
    expect(itemIds(out.output)).toEqual(ids(10).map((i) => i.id));
    expect(out.output.items.every((i: { id: string; asked: string }) => i.id === i.asked)).toBe(true);
  });

  test("more than CALL_EACH_MAX items is a bug before anything is sent", async () => {
    const out = await details(ids(CALL_EACH_MAX + 1), found);
    expect(out.code).toBe(1);
    expect(errorOf(out.output).message).toContain("CALL_EACH_MAX");
    expect(out.calls).toHaveLength(0);
  });

  test("a write or a WebMCP Operation is a bug; an item whose variables fail is input; nothing is sent", async () => {
    const webmcp = defineOperation({ ...getItem, webmcp: { page: "/", tool: "t", inputSchema: {} } });
    for (const [op, list, code] of [
      [renameItem as never, ids(2), 1],
      [webmcp, ids(2), 1],
      [getItem, [{ id: "I0" }, { id: 5 as unknown as string }], 2],
    ] as const) {
      const out = await details([...list], found, { op });
      expect(out.code).toBe(code);
      if (code === 1) expect(errorOf(out.output).message).toContain("callEach");
      expect(out.calls).toHaveLength(0);
    }
  });

  test("an item whose answer its Contract declares notFound is skipped; the others keep their order", async () => {
    const out = await details(ids(6), (r) => (indexOf(r) === 1 || indexOf(r) === 3 ? json({}, 404) : found(r)), { op: goneItem });
    expect(out.code).toBe(0);
    expect(itemIds(out.output)).toEqual(["I0", "I2", "I4", "I5"]);
    expect(out.notes.join("\n")).toContain("notFound");
  });

  test("a 429 pauses every call once for its Retry-After, then all go on", async () => {
    const seen = new Set<string>();
    const out = await details(ids(10), async (r) => {
      const first = !seen.has(idOf(r));
      seen.add(idOf(r));
      await Bun.sleep(2);
      return first && indexOf(r) >= 1 && indexOf(r) <= 3 ? json({}, 429, { "retry-after": "2" }) : found(r);
    });
    expect(out.code).toBe(0);
    expect(out.slept).toEqual([2000]);
    expect(itemIds(out.output)).toEqual(ids(10).map((i) => i.id));
    expect(out.notes.join("\n")).toContain("pausing every call");
  });

  test("a 429 after the wait, or a Retry-After over 60 s, stops the run with blocked rate-limit", async () => {
    const limited = async (headers: Record<string, string>, deps?: Partial<Deps>) => {
      const out = await details(ids(3), (r) => (indexOf(r) === 0 ? json({}, 429, headers) : found(r)), { deps });
      expect([out.code, errorOf(out.output).blocked]).toEqual([5, "rate-limit"]);
      return out;
    };
    const twice = await limited({ "retry-after": "1" });
    expect([twice.calls.length, twice.slept]).toEqual([2, [1000]]);
    const long = await limited({ "retry-after": "120" });
    expect([long.calls.length, long.slept]).toEqual([1, []]);
    const slept: number[] = [];
    await limited({}, { retryDelays: [500, 1500], sleep: async (ms) => void slept.push(ms) });
    expect(slept).toEqual([1500]);
  });

  // `late`: this item's 401 arrives after the others' renewal has finished.
  test.each([["together", ""], ["one after the renewal", "I3"]])("concurrent 401s renew once for all (%s)", async (_, late) => {
    let renews = 0;
    const site = loginSite({
      login: {
        ...loginSite().login!,
        refresh: {
          renew: async (ctx) => {
            renews++;
            await Bun.sleep(30); // slow: the other workers' 401s arrive while it is in flight
            return { headers: { ...ctx.headers, authorization: "Bearer new" } };
          },
        },
      },
    });
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
    const out = await details(
      ids(6),
      async (r) => {
        const ok = indexOf(r) === 0 || r.headers.authorization === "Bearer new";
        await Bun.sleep(idOf(r) === late && !ok ? 80 : 5);
        return ok ? found(r) : json({}, 401);
      },
      { site },
    );
    expect(out.code).toBe(0);
    expect(renews).toBe(1);
    expect(out.loginCalls).toEqual([]);
    expect(itemIds(out.output)).toEqual(ids(6).map((i) => i.id));
  });

  test("a request sent again after the shared renewal waits out a 429's pause too (review)", async () => {
    let renews = 0;
    const site = loginSite({
      login: {
        ...loginSite().login!,
        refresh: {
          renew: async (ctx) => {
            renews++;
            await Bun.sleep(30); // slow: the 429's pause starts while it is in flight
            return { headers: { ...ctx.headers, authorization: "Bearer new" } };
          },
        },
      },
    });
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
    let paused = false;
    let limited = false;
    const duringPause: string[] = [];
    const slept: number[] = [];
    const sleep = async (ms: number) => {
      slept.push(ms);
      paused = true;
      await Bun.sleep(80); // ends after the renewal: a resend that does not wait lands inside it
      paused = false;
    };
    const out = await details(
      ids(6),
      (r) => {
        if (paused) duringPause.push(idOf(r));
        if (indexOf(r) === 2 && !limited) {
          limited = true;
          return json({}, 429, { "retry-after": "1" });
        }
        return indexOf(r) === 0 || r.headers.authorization === "Bearer new" ? found(r) : json({}, 401);
      },
      { site, deps: { sleep } },
    );
    expect(out.code).toBe(0);
    expect(renews).toBe(1);
    expect(slept).toEqual([1000]);
    expect(duringPause).toEqual([]);
    expect(itemIds(out.output)).toEqual(ids(6).map((i) => i.id));
  });

  test("a 401 that arrives after a failed shared renewal is not sent again with the same headers, and no second sign-in is tried (review)", async () => {
    let renews = 0;
    const site = loginSite({ login: { ...loginSite().login!, refresh: { renew: async () => (renews++, null) } } });
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
    const out = await details(
      ids(4),
      async (r) => {
        if (indexOf(r) === 0) return found(r);
        await Bun.sleep(idOf(r) === "I3" ? 80 : 5); // I3's 401 arrives after the renewal and the sign-in have failed
        return json({}, 401);
      },
      { site },
    );
    expect(out.code).toBe(4);
    expect(renews).toBe(1);
    expect(out.loginCalls).toEqual([true, false]);
    expect(out.calls.filter((c) => idOf(c) === "I3")).toHaveLength(1);
  });

  test("on a login skill, items an expired session is redirected to notFound.redirectTo for are read after one renewal, not skipped (#273, review)", async () => {
    let renews = 0;
    const site = loginSite({ login: { ...loginSite().login!, refresh: { renew: async (ctx) => (renews++, { headers: { ...ctx.headers, authorization: "Bearer new" } }) } } });
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
    const listed = defineOperation({ ...getItem, notFound: { redirectTo: "/items" } });
    const out = await details(ids(4), (r) => (r.headers.authorization === "Bearer new" ? found(r) : new Response(null, { status: 302, headers: { location: "/items" } })), { op: listed, site });
    expect(out.code).toBe(0);
    expect(renews).toBe(1);
    expect(itemIds(out.output)).toEqual(ids(4).map((i) => i.id));
  });
});

describe("partial results (#293)", () => {
  const walled = () => makeSite({ signInWall: { paths: ["/login"] } });
  const wall = () => new Response(null, { status: 302, headers: { location: "/login" } });
  const after2 = (answer: () => Response) => (r: Recorded) => (indexOf(r) >= 2 ? answer() : found(r));

  test("a sign-in wall after some items: output carries partial sign-in-wall, a note on stderr, exit 0", async () => {
    const out = await details(ids(10), after2(wall), { site: walled() });
    expect(out.code).toBe(0);
    expect(itemIds(out.output)).toEqual(["I0", "I1"]);
    expect(out.output.partial).toEqual({ reason: "sign-in-wall" });
    expect(out.notes.join("\n")).toContain("the result is partial");
    expect(out.calls.filter((c) => indexOf(c) >= 5)).toHaveLength(0);
  });

  test("a rate limit after the one wait: partial rate-limit", async () => {
    const out = await details(ids(6), after2(() => json({}, 429, { "retry-after": "1" })));
    expect(out.code).toBe(0);
    expect(out.output.partial).toEqual({ reason: "rate-limit" });
    expect(itemIds(out.output)).toEqual(["I0", "I1"]);
    expect(out.slept).toEqual([1000]);
  });

  test("a wall at the first item fails as before", async () => {
    const out = await details(ids(5), wall, { site: walled() });
    expect(out.code).toBe(5);
    expect(errorOf(out.output).blocked).toBe("sign-in-wall");
    expect(out.output.partial).toBeUndefined();
  });

  test("a bot block, Drift or a lost session mid-way fails the command", async () => {
    const challenge = "<!doctype html><title>Just a moment...</title><div id=cf-chl-widget>Checking your browser</div>";
    const blocked = await details(ids(5), after2(() => html(challenge, 403, { "cf-mitigated": "challenge" })));
    expect([blocked.code, errorOf(blocked.output).blocked]).toEqual([5, "cloudflare"]);
    const drift = await details(ids(5), (r) => (indexOf(r) === 2 ? json({}, 404) : found(r)));
    expect(drift.code).toBe(3);
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const lost = await details(ids(5), after2(() => json({}, 401)), { site: loginSite() });
    expect(lost.code).toBe(4);
  });

  test("a Drift from a request still in flight when the wall is met fails the command, never a partial result", async () => {
    const out = await details(
      ids(4),
      async (r) => {
        if (indexOf(r) !== 2) return indexOf(r) === 1 ? wall() : found(r);
        await Bun.sleep(20);
        return json({}, 404);
      },
      { site: walled() },
    );
    expect(out.code).toBe(3);
  });

  test("a command that uses callEach must return an object without its own partial", async () => {
    for (const result of [(list: unknown) => list, () => ({ partial: 1 })]) {
      const cmd = defineCommand({ name: "item details", summary: "x", args: z.object({}), uses: [getItem], run: async (_, { callEach }) => result(await callEach(getItem, ids(2))) });
      const { fetch } = fakeFetch(found);
      const { output, code } = await run(["item", "details"], makeApp(makeSite(), makeDeps(fetch, home.dir).deps, { operations: [getItem], commands: [cmd] }));
      expect(code).toBe(1);
      expect(errorOf(output).message).toContain("callEach");
    }
  });

  test("MCP: outputSchema lists an optional partial; a partial result is structured content that matches", async () => {
    const { fetch } = fakeFetch(after2(wall));
    const app = makeApp(walled(), makeDeps(fetch, home.dir).deps, { operations: [getItem], commands: [eachCommand(getItem, ids(5))] });
    const server = mcpServer(app);
    const schema = (await listTools(server)).find((t) => t.name === "item_details").outputSchema;
    expect(schema.properties.partial.properties.reason.enum).toEqual(["sign-in-wall", "rate-limit"]);
    expect(schema.required).not.toContain("partial");
    expect(JSON.stringify(schema)).not.toContain("additionalProperties");
    const result = await callTool(server, "item_details");
    expect(result.structuredContent.partial).toEqual({ reason: "sign-in-wall" });
    expect(result.isError).toBeUndefined();
  });
});
