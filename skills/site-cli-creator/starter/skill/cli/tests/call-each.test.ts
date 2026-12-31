// ctx.callEach (#296, #293): a detail call per result: a cap, three at once, notFound items skipped, one shared
// Retry-After wait, partial results.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { run } from "../src/main";
import type { Deps } from "../src/runtime/call";
import { CALL_EACH_MAX, defineCommand } from "../src/runtime/command";
import { defineOperation } from "../src/runtime/operation";
import { saveSession } from "../src/runtime/session";
import { errorOf, fakeFetch, getItem, json, loginSite, makeApp, makeDeps, makeSite, renameItem, tempHome, type Recorded } from "./helpers";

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
        await Bun.sleep(idOf(r) === late && !ok ? 40 : 5);
        return ok ? found(r) : json({}, 401);
      },
      { site },
    );
    expect(out.code).toBe(0);
    expect(renews).toBe(1);
    expect(out.loginCalls).toEqual([]);
    expect(itemIds(out.output)).toEqual(ids(6).map((i) => i.id));
  });
});
