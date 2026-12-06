// Output schemas, review 3 (#96): no site value in an error, a budgeted walk, partial GraphQL success,
// any thrown value after a write, z.success(), refusal before sign-in, root optional.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { mcpServer, mcpTools, run } from "../src/main";
import { defineCommand } from "../src/runtime/command";
import { ContractError } from "../src/runtime/envelope";
import { defineOperation } from "../src/runtime/operation";
import { assertOutputSchema, outputJsonSchema } from "../src/runtime/output";
import { loadSession, saveSession, stateDir } from "../src/runtime/session";
import { callTool, errorOf as err, fakeFetch, getCustomer, getItem, json, loginSite, makeApp, makeDeps, makeSite, quiet, renameItem, tempHome, textOf, type Recorded } from "./helpers";

let home: ReturnType<typeof tempHome>;
beforeEach(() => (home = tempHome()));
afterEach(() => home.cleanup());

const RAN = "Tell the user the write ran on the site and was not sent again. Do not run it again";
const WRITE_NOT_RESENT = "Tell the user the write may already have taken effect and was not sent again, and ask them to check on the site. Do not run it again until they confirm it did not take effect.";
const PREFIX = "The write was sent and the site answered with success, so it may have taken effect. Check on the site before running it again.";

const gqlWrite = defineOperation({
  name: "addThing",
  effect: "write",
  graphql: "mutation addThing($name: String!) { addThing(name: $name) { id } }",
  variables: z.object({ name: z.string() }),
  response: z.object({ data: z.object({ addThing: z.object({ id: z.number() }).nullable() }).nullable() }),
});

const appOf = (commands: ReturnType<typeof defineCommand>[], handler: (req: Recorded) => Response = () => json({ ok: true }), operations: any[] = [renameItem, gqlWrite], site = makeSite()) => {
  const f = fakeFetch(handler);
  const d = makeDeps(f.fetch, home.dir);
  return { f, d, app: makeApp(site, d.deps, { commands, operations }) };
};

describe("no site value in an error", () => {
  test("a refinement that throws with the value in its message gives a bug naming the command and the error's name only", async () => {
    const SECRET = "tok_planted_{not-json";
    const schema = z.object({ a: z.string().refine((s) => !!JSON.parse(s)) });
    const { app } = appOf([quiet("item show", schema, () => ({ a: SECRET }))]);
    const r = await run(["item", "show"], app);
    expect(r.code).toBe(1);
    expect(err(r.output).message).toContain("item show");
    expect(err(r.output).message).toContain("SyntaxError");
    expect(err(r.output).message).not.toMatch(/async|promise/i);
    expect(JSON.stringify(r.output)).not.toContain("tok_planted");
    const server = mcpServer(appOf([quiet("item show", schema, () => ({ a: SECRET }))]).app);
    const m: any = await callTool(server, "item_show");
    expect(JSON.stringify(m)).not.toContain("tok_planted");
  });
});

describe("what is said about a sent write", () => {
  const writeThen = (then: () => unknown) =>
    defineCommand({ name: "item rename", summary: "x", args: z.object({ name: z.string() }), uses: [renameItem], output: z.object({ ok: z.boolean() }), run: async ({ name }, { call }) => { await call(renameItem, { id: "I1", name }); return then() as never; } });

  test("the prefix claims only a success answer that may have taken effect", async () => {
    const r = await run(["--confirm", "item", "rename", "--name", "N"], appOf([writeThen(() => (undefined as any).boom)]).app);
    expect(err(r.output).writeSent).toBe(true);
    expect(err(r.output).next).toStartWith(PREFIX);
    expect(err(r.output).next).not.toContain("accepted");
  });

  test("any thrown value after the write is marked, a string included, on the CLI and over MCP", async () => {
    const throwsString = writeThen(() => {
      throw "unexpected state";
    });
    const cli = await run(["--confirm", "item", "rename", "--name", "N"], appOf([throwsString]).app);
    expect(cli.code).toBe(1);
    expect(err(cli.output).kind).toBe("bug");
    expect(err(cli.output).writeSent).toBe(true);
    expect(err(cli.output).next).toStartWith(PREFIX);
    const server = mcpServer(appOf([throwsString]).app);
    const m: any = await callTool(server, "item_rename", { name: "N", confirm: true });
    const e = textOf(m).error;
    expect(e.writeSent).toBe(true);
    expect(e.next).toStartWith(PREFIX);
  });
});

describe("GraphQL partial success", () => {
  const gql = defineCommand({
    name: "thing add",
    summary: "x",
    args: z.object({}),
    uses: [gqlWrite],
    output: z.object({ ok: z.string() }),
    run: async (_a, { call }) => {
      await call(gqlWrite, { name: "n" });
      return { ok: true } as never;
    },
  });
  const exec = (body: unknown) => run(["--confirm", "thing", "add"], appOf([gql], () => json(body)).app);

  test("errors next to a data object with a non-null root field: the write may have taken effect", async () => {
    const r = await exec({ data: { addThing: { id: 7 } }, errors: [{ message: "partial", extensions: { code: "SOMETHING" } }] });
    expect(r.code).not.toBe(0);
    expect(err(r.output).writeSent).toBe(true);
  });

  test("errors with data null, or only null root fields, stay unmarked", async () => {
    for (const body of [
      { data: null, errors: [{ message: "denied", extensions: { code: "FORBIDDEN" } }] },
      { data: { addThing: null }, errors: [{ message: "denied", extensions: { code: "FORBIDDEN" } }] },
    ]) {
      const r = await exec(body);
      expect(r.code).not.toBe(0);
      expect(err(r.output).writeSent).toBeUndefined();
    }
  });

  test("a non-null root field with UNAUTHENTICATED below it, which is not sent again, is still marked writeSent: CLI and MCP (#155)", async () => {
    const ran = () => json({ data: { addThing: { id: 7 } }, errors: [{ message: "not signed in", path: ["addThing", "id"], extensions: { code: "UNAUTHENTICATED" } }] });
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const { app, f } = appOf([gql], ran, [gqlWrite], loginSite());
    const r = await run(["--confirm", "thing", "add"], app);
    // The run's first Operation: nothing proved the Session current, so it may have expired (session, exit 4; #154 review).
    expect(r.code).toBe(4);
    expect(err(r.output).kind).toBe("session");
    expect(err(r.output).writeSent).toBe(true);
    expect(err(r.output).writeNotResent).toBe(true);
    expect(err(r.output).writeRan).toBe(true);
    expect(err(r.output).next).toStartWith(RAN);
    expect(f.calls).toHaveLength(1);
    const m: any = await callTool(mcpServer(appOf([gql], ran, [gqlWrite], loginSite()).app), "thing_add", { confirm: true });
    expect(textOf(m).error.writeSent).toBe(true);
    expect(textOf(m).error.writeRan).toBe(true);
    expect(textOf(m).error.next).toStartWith(RAN);
  });

  test("a write that ran is told so without a hedge, on the CLI and MCP, whatever the run then fails with (#156)", async () => {
    const ran = () => json({ data: { addThing: { id: 7 } }, errors: [{ message: "not signed in", path: ["addThing", "id"], extensions: { code: "UNAUTHENTICATED" } }] });
    // A command that catches the write's failure and then throws something else (a bug) still ends with the notice.
    const catches = defineCommand({ name: "thing add", summary: "x", args: z.object({}), uses: [gqlWrite], run: async (_a, { call }) => {
      await call(gqlWrite, { name: "n" }).catch(() => undefined);
      throw new Error("after the write");
    } });
    for (const command of [gql, catches]) {
      saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
      const cli = err((await run(["--confirm", "thing", "add"], appOf([command], ran, [gqlWrite], loginSite()).app)).output);
      saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });
      const mcp = textOf(await callTool(mcpServer(appOf([command], ran, [gqlWrite], loginSite()).app), "thing_add", { confirm: true })).error;
      for (const e of [cli, mcp]) {
        expect(e.writeRan).toBe(true);
        expect(e.next).toStartWith(RAN);
        expect(e.next).not.toContain("may");
        expect(e.next).not.toContain("run it again.");
        expect(e.next).not.toContain("then run it again");
      }
    }
  });
  test("a later write that gets a sign-in page in the same run keeps WRITE_RAN's no-rerun next, its own check in its message, on the CLI and MCP (#156 review)", async () => {
    const ran = () => json({ data: { addThing: { id: 7 } }, errors: [{ message: "not signed in", path: ["addThing", "id"], extensions: { code: "UNAUTHENTICATED" } }] });
    const handler = (r: Recorded) => (r.method === "POST" ? ran() : new Response(null, { status: 303, headers: { location: "https://login.example.test/authorize" } }));
    // The command catches the first write's failure and sends a second write, which lands on a login host.
    const both = defineCommand({ name: "thing add", summary: "x", args: z.object({}), uses: [gqlWrite, renameItem], run: async (_a, { call }) => {
      await call(gqlWrite, { name: "n" }).catch(() => undefined);
      await call(renameItem, { id: "I1", name: "n" });
    } });
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const cli = err((await run(["--confirm", "thing", "add"], appOf([both], handler, [gqlWrite, renameItem], loginSite()).app)).output);
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const mcp = textOf(await callTool(mcpServer(appOf([both], handler, [gqlWrite, renameItem], loginSite()).app), "thing_add", { confirm: true })).error;
    for (const e of [cli, mcp]) {
      expect(e.kind).toBe("session");
      expect(e.writeRan).toBe(true);
      expect(e.message).toContain("check on the site");
      expect(e.next).toStartWith(RAN);
      expect(e.next).not.toContain("If it did not");
      expect(e.next).not.toContain("run it again.");
      expect(e.next).not.toContain("then run it again");
    }
  });
  test("WRITE_RAN does not swallow another write's hedge: a later write's sign-in page or success keeps its own warning after it, on the CLI and MCP (review)", async () => {
    const ran = () => json({ data: { addThing: { id: 7 } }, errors: [{ message: "not signed in", path: ["addThing", "id"], extensions: { code: "UNAUTHENTICATED" } }] });
    const cases = [
      { hedge: WRITE_NOT_RESENT, later: () => new Response(null, { status: 303, headers: { location: "https://login.example.test/authorize" } }) },
      { hedge: PREFIX, later: () => json({ ok: true }) },
    ];
    for (const { hedge, later } of cases) {
      const handler = (r: Recorded) => (r.method === "POST" ? ran() : later());
      // The command catches the first write's failure, sends a second write, then fails on its own.
      const both = defineCommand({ name: "thing add", summary: "x", args: z.object({}), uses: [gqlWrite, renameItem], run: async (_a, { call }) => {
        await call(gqlWrite, { name: "n" }).catch(() => undefined);
        await call(renameItem, { id: "I1", name: "n" });
        throw new Error("after both writes");
      } });
      saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
      const cli = err((await run(["--confirm", "thing", "add"], appOf([both], handler, [gqlWrite, renameItem], loginSite()).app)).output);
      saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
      const mcp = textOf(await callTool(mcpServer(appOf([both], handler, [gqlWrite, renameItem], loginSite()).app), "thing_add", { confirm: true })).error;
      for (const e of [cli, mcp]) {
        expect(e.writeRan).toBe(true);
        expect(e.next).toStartWith(RAN);
        expect(e.next).toContain(`For another write of the same run: ${hedge}`);
      }
    }
    // A write that ran alone keeps WRITE_RAN alone.
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const alone = err((await run(["--confirm", "thing", "add"], appOf([gql], ran, [gqlWrite], loginSite()).app)).output);
    expect(alone.next).not.toContain("another write");
  });
});

describe("a GraphQL write that ran and got UNAUTHENTICATED on auth none (#153)", () => {
  const gql = defineCommand({ name: "thing add", summary: "x", args: z.object({}), uses: [gqlWrite], output: z.object({ ok: z.boolean() }), run: async (_a, { call }) => (await call(gqlWrite, { name: "n" }), { ok: true }) });
  const ran = () => json({ data: { addThing: { id: 7 } }, errors: [{ message: "not signed in", path: ["addThing", "id"], extensions: { code: "UNAUTHENTICATED" } }] });

  test("never exits 4 and never names a login it does not have, on the CLI and MCP", async () => {
    const site = () => makeSite({ bootstrap: async () => ({ headers: { "x-csrf": "t1" } }) });
    const { app, f } = appOf([gql], ran, [gqlWrite], site());
    const r = await run(["--confirm", "thing", "add"], app);
    expect(r.code).not.toBe(4);
    expect(f.calls).toHaveLength(1);
    // The MCP call reuses the CLI run's bootstrap, which nothing in its run proves current: rerun, and network, not Drift (review).
    const mcp = textOf(await callTool(mcpServer(appOf([gql], ran, [gqlWrite], site()).app), "thing_add", { confirm: true })).error;
    expect(err(r.output).kind).toBe("drift");
    expect(mcp.kind).toBe("network");
    for (const e of [err(r.output), mcp]) {
      expect(e.writeRan).toBe(true);
      expect(e.next).toStartWith(RAN);
      expect(`${e.message} ${e.next}`).not.toMatch(/login|sign in again/);
    }
  });
});

describe("a recursive factory cannot hang", () => {
  const make = (): z.ZodType => z.object({ left: z.array(z.lazy(make)), right: z.array(z.lazy(make)) });

  test("assertOutputSchema throws a ContractError naming the command, fast", () => {
    const t = Date.now();
    expect(() => assertOutputSchema({ name: "item show", output: make() })).toThrow(/item show.*(too large|without end)/);
    expect(Date.now() - t).toBeLessThan(3000);
  });

  test("check, a command and mcpTools all finish, the tool is listed without outputSchema", async () => {
    const t = Date.now();
    const cmd = quiet("item show", make(), () => ({ left: [], right: [] }));
    const { app } = appOf([cmd]);
    expect((await run(["check"], app)).code).toBe(1);
    expect((await run(["item", "show"], app)).code).toBe(1);
    expect(outputJsonSchema({ name: "item show", output: make() })).toBeUndefined();
    const tool = mcpTools(app).tools.find((x) => x.name === "item_show")!;
    expect(tool.outputSchema).toBeUndefined();
    expect(Date.now() - t).toBeLessThan(8000);
  });

  test("a normal memoized recursive schema stays valid", () => {
    type Tree = { name: string; children: Tree[] };
    const tree: z.ZodType<Tree> = z.object({ name: z.string().min(1), children: z.array(z.lazy(() => tree)) });
    expect(() => assertOutputSchema({ name: "item show", output: tree })).not.toThrow();
  });
});

describe("with neverResend from main 0.20.0", () => {
  const signedInSite = () => loginSite({ login: { ...loginSite().login!, paths: ["/login"] } });
  const redirect = () => new Response(null, { status: 302, headers: { location: "/login" } });
  const twoWrites = defineCommand({
    name: "item rename",
    summary: "x",
    args: z.object({ twice: z.boolean().default(false) }),
    uses: [renameItem],
    output: z.object({ ok: z.boolean() }),
    run: async ({ twice }, { call }) => {
      await call(renameItem, { id: "I1", name: "A" });
      if (twice) await call(renameItem, { id: "I1", name: "B" });
      return { ok: true };
    },
  });
  const sessionFor = () => saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });

  test("a write stopped by neverResend is not marked writeSent, and its own next stays intact", async () => {
    sessionFor();
    const { app } = appOf([twoWrites], () => redirect(), [renameItem], signedInSite());
    const r = await run(["--confirm", "item", "rename"], app);
    expect(err(r.output).kind).toBe("session");
    expect(err(r.output).writeSent).toBeUndefined();
    expect(err(r.output).next).toStartWith("Tell the user the write may already have taken effect");
    expect(err(r.output).next).not.toContain("answered with success");
  });

  test("a 2xx write followed by a write that neverResend stops still carries writeSent, the prefix in front of that failure's next", async () => {
    sessionFor();
    let n = 0;
    const { app } = appOf([twoWrites], () => (n++ === 0 ? json({ ok: true }) : redirect()), [renameItem], signedInSite());
    const r = await run(["--confirm", "item", "rename", "--twice"], app);
    expect(err(r.output).kind).toBe("session");
    expect(err(r.output).writeSent).toBe(true);
    expect(err(r.output).next).toStartWith(PREFIX);
    expect(err(r.output).next).toContain("Tell the user the write may already have taken effect");
  });

  test("a 2xx write followed by a read that fails carries writeSent in front of that failure's next", async () => {
    const getThing = defineOperation({ name: "GET /api/things", effect: "read", rest: { method: "GET", path: "/api/things" }, variables: z.object({}), response: z.object({ n: z.number() }) });
    const cmd = defineCommand({
      name: "item rename",
      summary: "x",
      args: z.object({}),
      uses: [renameItem, getThing],
      output: z.object({ ok: z.boolean() }),
      run: async (_a, { call }) => {
        await call(renameItem, { id: "I1", name: "A" });
        await call(getThing, {});
        return { ok: true };
      },
    });
    const { app } = appOf([cmd], (req) => (req.method === "PATCH" ? json({ ok: true }) : json({ message: "down" }, 503)), [renameItem, getThing]);
    const r = await run(["--confirm", "item", "rename"], app);
    expect(r.code).toBe(5);
    expect(err(r.output).writeSent).toBe(true);
    expect(err(r.output).next).toStartWith(PREFIX);
    expect(err(r.output).next).toContain("isn't responding");
  });
});

describe("a write not sent again keeps WRITE_NOT_RESENT whatever fails after it (#149)", () => {
  const NOT_RESENT = "Tell the user the write may already have taken effect and was not sent again";
  const toLoginHost = () => new Response(null, { status: 303, headers: { location: "https://login.example.test/authorize" } });
  // renew's own request is one site.never forbids: renew throws the refusal while refuseResend renews.
  const refusingRenew = () =>
    loginSite({
      never: [{ path: "/oauth/revoke", why: "Revoking every sign-in" }],
      login: { ...loginSite().login!, refresh: { renew: async (ctx) => (await ctx.fetch(`${ctx.origin}/oauth/revoke`, { method: "POST" }), { headers: {} }) } },
    });
  const rename = defineCommand({ name: "item rename", summary: "x", args: z.object({}), uses: [renameItem], output: z.object({ ok: z.boolean() }), run: async (_a, { call }) => (await call(renameItem, { id: "I1", name: "A" }), { ok: true }) });
  const withRefresh = () => saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" }, refresh: { token: "r1" } });

  test("CLI: a renew whose request site.never refuses, after a 303 to a login host, still says the write was not sent again", async () => {
    withRefresh();
    const { app, f } = appOf([rename], () => toLoginHost(), [renameItem], refusingRenew());
    const r = await run(["--confirm", "item", "rename"], app);
    expect(r.code).toBe(1);
    expect(err(r.output).kind).toBe("bug");
    expect(err(r.output).writeNotResent).toBe(true);
    expect(err(r.output).writeSent).toBeUndefined();
    expect(err(r.output).next).toStartWith(NOT_RESENT);
    expect(err(r.output).next).toContain("never sends this request (Revoking every sign-in)");
    expect(f.calls.map((c) => c.method)).toEqual(["PATCH"]);
  });

  test("MCP: the same, on the tool's error", async () => {
    withRefresh();
    const server = mcpServer(appOf([rename], () => toLoginHost(), [renameItem], refusingRenew()).app);
    const m: any = await callTool(server, "item_rename", { confirm: true });
    const e = textOf(m).error;
    expect(e.writeNotResent).toBe(true);
    expect(e.next).toStartWith(NOT_RESENT);
  });

  test("the session failure itself carries writeNotResent, and says it once", async () => {
    const { app } = appOf([rename], () => toLoginHost(), [renameItem], loginSite());
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const r = await run(["--confirm", "item", "rename"], app);
    expect(err(r.output).kind).toBe("session");
    expect(err(r.output).writeNotResent).toBe(true);
    expect(err(r.output).next).toStartWith(NOT_RESENT);
    expect(err(r.output).next.split(NOT_RESENT)).toHaveLength(2);
    expect(err(r.output).next).toContain("run `shop login`");
  });

  test("a write that was sent and answered with success carries no writeNotResent", async () => {
    const { app } = appOf([rename], () => json({ ok: "not a boolean" }), [renameItem]);
    const r = await run(["--confirm", "item", "rename"], app);
    expect(err(r.output).writeSent).toBe(true);
    expect(err(r.output).writeNotResent).toBeUndefined();
  });

  // A fallback: the command catches the session failure refuseResend throws and returns success.
  const swallowing = defineCommand({
    name: "item rename",
    summary: "x",
    args: z.object({}),
    uses: [renameItem],
    output: z.object({ ok: z.boolean() }),
    run: async (_a, { call }) => {
      try {
        await call(renameItem, { id: "I1", name: "A" });
      } catch {}
      return { ok: true };
    },
  });
  const renewing = () => loginSite({ login: { ...loginSite().login!, refresh: { renew: async (ctx) => ({ headers: { ...ctx.headers, authorization: "Bearer new" } }) } } });

  test("CLI: a command that catches the not-resent session failure and returns success still ends with it (#194)", async () => {
    withRefresh();
    const { app, f } = appOf([swallowing], () => toLoginHost(), [renameItem], loginSite());
    const r = await run(["--confirm", "item", "rename"], app);
    expect(r.code).toBe(4);
    expect(err(r.output).kind).toBe("session");
    expect(err(r.output).writeNotResent).toBe(true);
    expect(err(r.output).next).toStartWith(NOT_RESENT);
    expect(err(r.output).next).toContain("run `shop login`");
    expect(f.calls.map((c) => c.method)).toEqual(["PATCH"]);
  });

  test("MCP: the same, and a renewal there is kept in the failure it ends with (#194, #195)", async () => {
    withRefresh();
    const server = mcpServer(appOf([swallowing], () => toLoginHost(), [renameItem], renewing()).app);
    const m: any = await callTool(server, "item_rename", { confirm: true });
    expect(m.isError).toBe(true);
    const e = textOf(m).error;
    expect(e.kind).toBe("session");
    expect(e.writeNotResent).toBe(true);
    expect(e.signInRenewed).toBe(true);
    expect(e.next).toStartWith(NOT_RESENT);
    expect(e.next).toContain("the sign-in has been renewed");
  });

  test("a bug renewing there, which the command caught too, still ends it as that bug, marked writeNotResent (#194 review)", async () => {
    withRefresh();
    // renew answers an object whose headers throw: a bug in the plugin, out of renew(), not a refusal.
    const buggy = loginSite({ login: { ...loginSite().login!, refresh: { renew: async () => ({ get headers(): Record<string, string> { throw new TypeError("broken renew answer"); } }) } } });
    const r = await run(["--confirm", "item", "rename"], appOf([swallowing], () => toLoginHost(), [renameItem], buggy).app);
    expect(r.code).toBe(1);
    expect(err(r.output).kind).toBe("bug");
    expect(err(r.output).writeNotResent).toBe(true);
    expect(err(r.output).next).toStartWith(NOT_RESENT);
  });

  test("signInRenewed is set only when the run renewed the sign-in there (#195)", async () => {
    withRefresh();
    const renewed = await run(["--confirm", "item", "rename"], appOf([rename], () => toLoginHost(), [renameItem], renewing()).app);
    expect(err(renewed.output).writeNotResent).toBe(true);
    expect(err(renewed.output).signInRenewed).toBe(true);
    home.cleanup();
    home = tempHome();
    saveSession(home.dir, { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const plain = await run(["--confirm", "item", "rename"], appOf([rename], () => toLoginHost(), [renameItem], loginSite()).app);
    expect(err(plain.output).writeNotResent).toBe(true);
    expect(err(plain.output).signInRenewed).toBeUndefined();
  });

  // A site hook sends a write through its ctx.call (a Client of its own) and catches what it ends with (#200).
  const hookSending = () =>
    loginSite({
      login: {
        ...loginSite().login!,
        postLogin: async (ctx) => {
          try {
            await ctx.call(renameItem, { id: "I1", name: "A" });
          } catch {}
          return { customerId: "C-1" };
        },
      },
    });
  const onlyItsWrite = (answer: () => Response) => (req: Recorded) => (req.method === "PATCH" ? answer() : json({ id: "I1" }));
  const reading = (output: z.ZodType) => defineCommand({ name: "item show", summary: "x", args: z.object({}), uses: [getItem], output, run: async (_a, { call }) => call(getItem, { id: "I1" }) });
  const hookApp = (answer: () => Response, commands: ReturnType<typeof defineCommand>[] = [reading(z.object({ id: z.string() }))]) => {
    const f = fakeFetch(onlyItsWrite(answer));
    return { f, app: makeApp(hookSending(), makeDeps(f.fetch, home.dir, [{ authorization: "Bearer t" }]).deps, { commands, operations: [getItem, renameItem] }) };
  };

  test("a postLogin that catches its own write's not-resent failure still ends the Task with it, before the Task sends anything (#200)", async () => {
    const { f, app } = hookApp(toLoginHost);
    const r = await run(["item", "show"], app);
    expect(r.code).toBe(4);
    expect(err(r.output).kind).toBe("session");
    expect(err(r.output).writeNotResent).toBe(true);
    expect(err(r.output).next).toStartWith(NOT_RESENT);
    expect(f.calls.map((c) => c.method)).toEqual(["PATCH"]);
  });

  test("the login built-in: the same, on the CLI and the MCP login tool (#200)", async () => {
    const cli = await run(["login"], hookApp(toLoginHost).app);
    expect(cli.code).toBe(4);
    expect(err(cli.output).writeNotResent).toBe(true);
    expect(err(cli.output).next).toStartWith(NOT_RESENT);
    const m: any = await callTool(mcpServer(hookApp(toLoginHost).app), "login", {});
    expect(m.isError).toBe(true);
    expect(textOf(m).error.writeNotResent).toBe(true);
    expect(textOf(m).error.next).toStartWith(NOT_RESENT);
  });

  test("a write postLogin sent and the site answered with success marks whatever the Task then fails with (#200)", async () => {
    const r = await run(["item", "show"], hookApp(() => json({ ok: true }), [reading(z.object({ id: z.number() }))]).app);
    expect(err(r.output).kind).toBe("drift");
    expect(err(r.output).writeSent).toBe(true);
    expect(err(r.output).next).toStartWith(PREFIX);
  });

  test("what a postLogin returned after catching it is still saved, so the next Task does not run the hook and its write again (#200 review)", async () => {
    const { f, app } = hookApp(toLoginHost);
    const login = await run(["login"], app);
    expect(login.code).toBe(4);
    expect(err(login.output).writeNotResent).toBe(true);
    expect(loadSession(stateDir(app.site, { SITE_CLI_HOME: home.dir }))!.ids).toEqual({ customerId: "C-1" });
    const task = await run(["item", "show"], app);
    expect(task.code).toBe(0);
    expect(f.calls.map((c) => c.method)).toEqual(["PATCH", "GET"]);
  });

  // The hook catches the not-resent failure and then fails in some other way: still marked, on every step that runs it.
  const catchingThenThrowing = () =>
    loginSite({
      login: {
        ...loginSite().login!,
        postLogin: async (ctx) => {
          try {
            await ctx.call(renameItem, { id: "I1", name: "A" });
          } catch {}
          throw new Error("no customer id");
        },
      },
    });
  const throwingApp = (answer: () => Response = toLoginHost, handler: (req: Recorded) => Response = onlyItsWrite(answer)) =>
    makeApp(catchingThenThrowing(), makeDeps(fakeFetch(handler).fetch, home.dir, [{ authorization: "Bearer t" }]).deps, {
      commands: [reading(z.object({ id: z.string() }))],
      operations: [getCustomer, getItem, renameItem],
    });

  test("a postLogin that catches it and then throws something else is still marked writeNotResent: login, the login tool, check and a Task (#200 review)", async () => {
    for (const argv of [["login"], ["check"], ["item", "show"]]) {
      const r = await run(argv, throwingApp());
      expect(err(r.output).kind).toBe("bug");
      expect(err(r.output).writeNotResent).toBe(true);
      expect(err(r.output).next).toStartWith(NOT_RESENT);
    }
    const login: any = await callTool(mcpServer(throwingApp()), "login", {});
    // The check tool signs in again (headless, postLogin included) only for a saved sign-in the site refuses.
    saveSession(stateDir(loginSite(), { SITE_CLI_HOME: home.dir }), { headers: { authorization: "Bearer old" }, ids: { customerId: "C-1" } });
    const expired = (req: Recorded) => (req.method === "PATCH" ? toLoginHost() : json({}, 401));
    const check: any = await callTool(mcpServer(throwingApp(toLoginHost, expired)), "check", {});
    for (const m of [login, check]) {
      expect(m.isError).toBe(true);
      expect(textOf(m).error.kind).toBe("bug");
      expect(textOf(m).error.writeNotResent).toBe(true);
      expect(textOf(m).error.next).toStartWith(NOT_RESENT);
    }
  });

  test("a write postLogin sent and the site answered with success marks what login then fails with (#200 review)", async () => {
    const r = await run(["login"], throwingApp(() => json({ ok: true })));
    expect(err(r.output).kind).toBe("bug");
    expect(err(r.output).writeSent).toBe(true);
    expect(err(r.output).next).toStartWith(PREFIX);
  });
});

describe("small refusals", () => {
  test("z.success() is refused", () => {
    expect(() => assertOutputSchema({ name: "item show", output: z.object({ a: z.success(z.string()) }) })).toThrow(ContractError);
  });

  test("a root optional advertises no outputSchema", () => {
    expect(outputJsonSchema({ name: "item show", output: z.object({ a: z.string() }).optional() })).toBeUndefined();
    expect(outputJsonSchema({ name: "item show", output: z.object({ a: z.string() }) })).toBeDefined();
  });

  test("a bad schema is refused before any sign-in or account step", async () => {
    const bad = quiet("item show", z.object({ a: z.string().trim() }), () => ({ a: "x" }));
    const { app, d, f } = appOf([bad], () => json({}), [], loginSite());
    const r = await run(["item", "show"], app);
    expect(r.code).toBe(1);
    expect(err(r.output).kind).toBe("bug");
    expect(d.loginCalls).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
  });
});
