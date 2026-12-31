// WebMCP Operations (#247): the schema rules, the Client's call and check, against a fake Deps.webmcp. The same through
// real Chrome and a planted page: transport.test.ts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { run } from "../src/main";
import { check } from "../src/runtime/check";
import { DryRun, errorEnvelope, Failure } from "../src/runtime/envelope";
import { NeverSent } from "../src/runtime/never";
import { defineOperation } from "../src/runtime/operation";
import { saveSession } from "../src/runtime/session";
import { enableWebMcp, publishedSchema, schemaDiff, type PageTool, type ToolAnswer, type ToolFound, type WebMcpTransport } from "../src/runtime/webmcp";
import { client, errorOf, failure, fakeFetch, loginSite, makeDeps, makeSite, tempHome } from "./helpers";

let home: ReturnType<typeof tempHome>;
beforeEach(() => (home = tempHome()));
afterEach(() => home.cleanup());

const INPUT = { type: "object", properties: { word: { type: "string" } }, required: ["word"] };

const findNotes = defineOperation({
  name: "find_notes",
  effect: "read",
  webmcp: { page: "/notes", tool: "find_notes", inputSchema: INPUT },
  variables: z.object({ word: z.string().min(1) }),
  response: z.object({ notes: z.array(z.object({ id: z.string() })) }),
  needs: { word: { value: "planted" } },
});

const addNote = defineOperation({
  name: "add_note",
  effect: "write",
  webmcp: { page: "/notes", tool: "add_note", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  variables: z.object({ text: z.string().min(1) }),
  response: z.object({ id: z.string() }),
});

const pageTool = (name: string, inputSchema: Record<string, unknown> = INPUT): PageTool => ({ toolId: `t-${name}`, frameId: "f-1", name, description: "planted", inputSchema });

/** The tools as the page registers them when nothing else is queued: as their Contracts have them. */
const REGISTERED: Record<string, Record<string, unknown>> = { find_notes: INPUT, add_note: addNote.webmcp!.inputSchema };

/** A Deps.webmcp that answers from queues and records every use; `find` without a queued answer finds the tool as REGISTERED has it. */
function fakeTools(answers: Array<ToolAnswer | Error> = [], found: ToolFound[] = []) {
  const invoked: { page: string; tool: string; input: unknown; cookie?: string }[] = [];
  const finds: string[] = [];
  const webmcp: WebMcpTransport = {
    async find(page, tool) {
      finds.push(`${page} ${tool}`);
      return found.shift() ?? (REGISTERED[tool] ? { kind: "tool", tool: pageTool(tool, REGISTERED[tool]) } : { kind: "missing" });
    },
    async invoke(page, tool, input, cookie) {
      invoked.push({ page, tool, input, cookie });
      const a = answers.shift();
      if (!a || a instanceof Error) throw a ?? new Error("no answer queued");
      return a;
    },
    async close() {},
  };
  return { webmcp, invoked, finds };
}

/** A Client whose plain fetch must never be used: a WebMCP Operation sends nothing but the tool call. */
function toolClient(tools: ReturnType<typeof fakeTools>, site = makeSite(), confirm = false, logins: Array<Record<string, string> | null> = []) {
  const { fetch, calls } = fakeFetch(() => new Response("unexpected", { status: 500 }));
  const d = makeDeps(fetch, home.dir, logins);
  return { c: client(site, { ...d.deps, webmcp: tools.webmcp }, confirm), calls, loginCalls: d.loginCalls };
}

describe("WebMCP schemas", () => {
  test("publishedSchema drops defaults and examples, at any depth, but never a property named so; prose only when asked", () => {
    const schema = {
      type: "object",
      description: "d",
      properties: { default: { type: "string", default: "x", title: "t" }, examples: { type: "array", items: { type: "string", examples: ["x"] } } },
      example: { default: 1 },
    };
    expect(publishedSchema(schema, true)).toEqual({
      type: "object",
      description: "d",
      properties: { default: { type: "string", title: "t" }, examples: { type: "array", items: { type: "string" } } },
    });
    expect(publishedSchema(schema, false)).toEqual({ type: "object", properties: { default: { type: "string" }, examples: { type: "array", items: { type: "string" } } } });
  });

  test("publishedSchema writes how many values an enum or const allows, never which (a page may fill them from the user); check ignores them", () => {
    const schema = { type: "object", properties: { enum: { type: "string", enum: ["planted-1", "planted-2"] }, kind: { const: "planted-3" } } };
    expect(publishedSchema(schema, true)).toEqual({ type: "object", properties: { enum: { type: "string", enum: "2 values, not recorded" }, kind: { const: "a value, not recorded" } } });
    expect(publishedSchema(schema, false)).toEqual({ type: "object", properties: { enum: { type: "string" }, kind: {} } });
    expect(schemaDiff(publishedSchema(schema, true), { ...schema, properties: { enum: { type: "string", enum: ["planted-4"] }, kind: { const: "planted-5" } } }, "inputSchema")).toEqual([]);
  });

  test("schemaDiff names removed, added and changed keys by path, prose and values aside", () => {
    const live = { type: "object", description: "new words", properties: { word: { type: "number", default: 3 }, limit: { type: "integer" } }, required: ["word", "limit"] };
    expect(schemaDiff(INPUT, live, "inputSchema")).toEqual([
      { path: "inputSchema.properties.word.type", code: "changed" },
      { path: "inputSchema.properties.limit", code: "added" },
      { path: "inputSchema.required", code: "changed" },
    ]);
    expect(schemaDiff(INPUT, { ...INPUT, title: "T", properties: { word: { type: "string", description: "w" } } }, "inputSchema")).toEqual([]);
    expect(schemaDiff(INPUT, { type: "object" }, "inputSchema")).toEqual([
      { path: "inputSchema.properties", code: "removed" },
      { path: "inputSchema.required", code: "removed" },
    ]);
  });
});

describe("a WebMCP Operation's call", () => {
  test("calls the tool on its page with the validated variables and returns the parsed result; no request of its own", async () => {
    const tools = fakeTools([{ kind: "done", output: { notes: [{ id: "n-1" }], extra: true } }]);
    const { c, calls } = toolClient(tools);
    expect(await c.call(findNotes, { word: "planted" })).toEqual({ notes: [{ id: "n-1" }] });
    expect(tools.invoked).toEqual([{ page: "/notes", tool: "find_notes", input: { word: "planted" }, cookie: undefined }]);
    expect(calls).toEqual([]);
  });

  test("variables that fail Zod are input, and Chrome never opens", async () => {
    const tools = fakeTools();
    const e = await failure(toolClient(tools).c.call(findNotes, { word: "" }));
    expect(e.kind).toBe("input");
    expect(tools.invoked).toEqual([]);
  });

  test("webmcp.from picks what response parses (a tool's text content holding JSON); a throw there is Drift", async () => {
    const op = defineOperation({ ...findNotes, webmcp: { ...findNotes.webmcp!, from: (o: any) => JSON.parse(o.content[0].text) } });
    const tools = fakeTools([
      { kind: "done", output: { content: [{ type: "text", text: JSON.stringify({ notes: [] }) }] } },
      { kind: "done", output: { content: [] } },
    ]);
    const { c } = toolClient(tools);
    expect(await c.call(op, { word: "planted" })).toEqual({ notes: [] });
    const e = await failure(c.call(op, { word: "planted" }));
    expect([e.kind, e.fingerprint]).toEqual(["drift", "acme:shop:find_notes:webmcp:from:no_result"]);
  });

  test("a result that no longer matches response is zod Drift; a tool gone from its page is webmcp Drift (missing); a tool that throws is webmcp Drift (tool_error), with nothing of its error text", async () => {
    const tools = fakeTools([{ kind: "done", output: { notes: [{ id: 7 }] } }, { kind: "missing" }, { kind: "error" }]);
    const { c } = toolClient(tools);
    const zod = await failure(c.call(findNotes, { word: "planted" }));
    expect([zod.kind, zod.fingerprint]).toEqual(["drift", "acme:shop:find_notes:zod:notes[].id:invalid_type"]);
    const missing = await failure(c.call(findNotes, { word: "planted" }));
    expect([missing.kind, missing.fingerprint]).toEqual(["drift", "acme:shop:find_notes:webmcp::missing"]);
    expect(missing.message).toContain("/notes");
    const error = await failure(c.call(findNotes, { word: "planted" }));
    expect([error.kind, error.fingerprint]).toEqual(["drift", "acme:shop:find_notes:webmcp::tool_error"]);
  });

  test("a page that ends on a login host: signed out, so the sign-in is renewed and the tool called again with the new cookies", async () => {
    saveSession(home.dir, { headers: { cookie: "sid=old" }, ids: { customerId: "C-1" } });
    const tools = fakeTools([{ kind: "signed-out", by: "host" }, { kind: "done", output: { notes: [] } }]);
    const { c, loginCalls } = toolClient(tools, loginSite(), false, [{ cookie: "sid=new" }]);
    expect(await c.call(findNotes, { word: "planted" })).toEqual({ notes: [] });
    expect(loginCalls).toEqual([true]);
    expect(tools.invoked.map((i) => i.cookie)).toEqual(["sid=old", "sid=new"]);
  });

  test("a bot wall's answer is network with blocked; a page request site.never forbids is NeverSent; Chrome that cannot load the page is network", async () => {
    const rule = { path: "/api/order/place*", why: "Placing an order" };
    const tools = fakeTools([{ kind: "blocked", by: "cloudflare" }, { kind: "never", rule }, Object.assign(new Error("x"), { code: "browser-page" })]);
    const { c } = toolClient(tools);
    const blocked = await failure(c.call(findNotes, { word: "planted" }));
    expect([blocked.kind, blocked.details.blocked]).toEqual(["network", "cloudflare"]);
    expect(await c.call(findNotes, { word: "planted" }).catch((e) => e)).toBeInstanceOf(NeverSent);
    const down = await failure(c.call(findNotes, { word: "planted" }));
    expect(down.kind).toBe("network");
    expect(down.details.writeNotResent).toBeUndefined();
  });

  test("a write: a dry run without --confirm, and Chrome never opens; with it, called once and marked writeSent", async () => {
    const tools = fakeTools([{ kind: "done", output: { id: "n-2" } }]);
    expect(await toolClient(tools).c.call(addNote, { text: "planted" }).catch((e) => e)).toBeInstanceOf(DryRun);
    expect(tools.invoked).toEqual([]);
    const { c } = toolClient(tools, makeSite(), true);
    expect(await c.call(addNote, { text: "planted" })).toEqual({ id: "n-2" });
    expect(tools.invoked).toHaveLength(1);
    expect(c.writeSent).toBe(true);
  });

  test("a request site.never forbids that the tool made once called: for a write it may have taken effect, so it is marked not sent again, and the message never says nothing was sent", async () => {
    const rule = { path: "/api/payments*", why: "Paying" };
    const tools = fakeTools([{ kind: "never", rule, called: true }, { kind: "never", rule, called: true }]);
    const write = toolClient(tools, makeSite(), true).c;
    const e = await write.call(addNote, { text: "planted" }).catch((x) => x);
    expect(e).toBeInstanceOf(NeverSent);
    expect(e.message).not.toContain("nothing was sent");
    expect(e.message).toContain("may have sent others");
    expect([write.writeNotResent, write.notResent === e]).toEqual([true, true]);
    const read = toolClient(tools).c;
    expect(await read.call(findNotes, { word: "planted" }).catch((x) => x)).toBeInstanceOf(NeverSent);
    expect(read.writeNotResent).toBe(false);
    const walled = toolClient(fakeTools([{ kind: "blocked", by: "cloudflare", called: true }]), makeSite(), true).c;
    const blocked = await failure(walled.call(addNote, { text: "planted" }));
    expect([blocked.kind, blocked.details.blocked, blocked.details.writeNotResent, walled.writeNotResent]).toEqual(["network", "cloudflare", true, true]);
  });

  test("a page that answered 5xx or 429 is network after the retries, and tried again: a read always, a write only before its tool was called", async () => {
    const down = (code: string) => Object.assign(new Error("x"), { code });
    const tools = fakeTools([down("browser-page-503"), { kind: "done", output: { notes: [] } }, down("browser-page-429"), down("browser-page-502"), down("browser-page-503")]);
    const { c } = toolClient(tools);
    expect(await c.call(findNotes, { word: "planted" })).toEqual({ notes: [] });
    const e = await failure(c.call(findNotes, { word: "planted" }));
    expect([e.kind, e.fingerprint]).toEqual(["network", undefined]);
    expect(tools.invoked).toHaveLength(5);
    const writes = fakeTools([down("browser-page-503"), { kind: "done", output: { id: "n-2" } }, down("browser-tool-503")]);
    const w = toolClient(writes, makeSite(), true).c;
    expect(await w.call(addNote, { text: "planted" })).toEqual({ id: "n-2" });
    const lost = await failure(toolClient(writes, makeSite(), true).c.call(addNote, { text: "planted" }));
    expect([lost.kind, lost.details.writeNotResent]).toEqual(["network", true]);
    expect(writes.invoked).toHaveLength(3);
  });

  test("a page that answered 429 through every retry is network with blocked rate-limit (#294)", async () => {
    const down = (code: string) => Object.assign(new Error("x"), { code });
    const tools = fakeTools([down("browser-page-429"), down("browser-page-429"), down("browser-page-429")]);
    const e = await failure(toolClient(tools).c.call(findNotes, { word: "planted" }));
    expect([e.kind, e.details.blocked, e.fingerprint]).toEqual(["network", "rate-limit", undefined]);
    expect(tools.invoked).toHaveLength(3);
  });

  test("check: a page that answered 5xx is tried again, then network, never webmcp Drift", async () => {
    const tools = fakeTools();
    let n = 0;
    tools.webmcp.find = async () => {
      if (n++ < 3) throw Object.assign(new Error("x"), { code: "browser-page-503" });
      return { kind: "missing" };
    };
    const e = await failure(check(toolClient(tools).c, [findNotes], {}));
    expect(e.kind).toBe("network");
    expect(n).toBe(3);
  });

  test("signed out by a 401 the page saw: renewed and called again; a write whose tool had been called is not sent again (session, renewed)", async () => {
    saveSession(home.dir, { headers: { cookie: "sid=old" }, ids: { customerId: "C-1" } });
    const tools = fakeTools([{ kind: "signed-out", by: "status", status: 401 }, { kind: "done", output: { notes: [] } }]);
    const { c, loginCalls } = toolClient(tools, loginSite(), false, [{ cookie: "sid=new" }]);
    expect(await c.call(findNotes, { word: "planted" })).toEqual({ notes: [] });
    expect(loginCalls).toEqual([true]);
    const writes = fakeTools([{ kind: "signed-out", by: "path", called: true }]);
    const w = toolClient(writes, loginSite(), true, [{ cookie: "sid=newer" }]);
    const e = await failure(w.c.call(addNote, { text: "planted" }));
    expect([e.kind, e.details.writeNotResent, e.details.signInRenewed]).toEqual(["session", true, true]);
    expect(writes.invoked).toHaveLength(1);
  });

  test("still signed out by a 401 after the sign-in: auth Drift with that status, as a request's", async () => {
    saveSession(home.dir, { headers: { cookie: "sid=old" }, ids: { customerId: "C-1" } });
    const tools = fakeTools([{ kind: "signed-out", by: "status", status: 403 }, { kind: "signed-out", by: "status", status: 403 }]);
    const e = await failure(toolClient(tools, loginSite(), false, [{ cookie: "sid=new" }]).c.call(findNotes, { word: "planted" }));
    expect([e.kind, e.fingerprint]).toEqual(["drift", "acme:shop:find_notes:auth::403"]);
  });

  test("a tool whose published inputSchema changed is webmcp Drift by path, as check's, and is never called: a read, and a write that is not marked as one that may have taken effect", async () => {
    const renamed = { type: "object", properties: { term: { type: "string" } }, required: ["term"] };
    const tools = fakeTools([], [{ kind: "tool", tool: pageTool("find_notes", renamed) }]);
    const read = await failure(toolClient(tools).c.call(findNotes, { word: "planted" }));
    expect([read.kind, read.fingerprint]).toEqual(["drift", "acme:shop:find_notes:webmcp:inputSchema.properties.word:removed"]);
    expect(read.details.diff).toEqual([
      { path: "inputSchema.properties.word", code: "removed" },
      { path: "inputSchema.properties.term", code: "added" },
      { path: "inputSchema.required", code: "changed" },
    ]);
    const writes = fakeTools([], [{ kind: "tool", tool: pageTool("add_note", { type: "object", properties: { note: { type: "string" } }, required: ["note"] }) }]);
    const w = toolClient(writes, makeSite(), true).c;
    const write = await failure(w.call(addNote, { text: "planted" }));
    expect([write.kind, write.fingerprint, write.details.writeNotResent]).toEqual(["drift", "acme:shop:add_note:webmcp:inputSchema.properties.text:removed", undefined]);
    expect([w.writeSent, w.writeNotResent]).toEqual([false, false]);
    expect([...tools.invoked, ...writes.invoked]).toEqual([]);
  });

  test("an outputSchema the Contract keeps is compared before the call too; one it does not keep is not", async () => {
    const op = defineOperation({ ...findNotes, webmcp: { ...findNotes.webmcp!, outputSchema: { type: "object", properties: { notes: { type: "array" } } } } });
    const changed = { ...pageTool("find_notes"), outputSchema: { type: "object", properties: { items: { type: "array" } } } };
    const tools = fakeTools([{ kind: "done", output: { notes: [] } }], [{ kind: "tool", tool: changed }, { kind: "tool", tool: changed }]);
    const { c } = toolClient(tools);
    const e = await failure(c.call(op, { word: "planted" }));
    expect(e.fingerprint).toBe("acme:shop:find_notes:webmcp:outputSchema.properties.notes:removed");
    expect(tools.invoked).toEqual([]);
    expect(await c.call(findNotes, { word: "planted" })).toEqual({ notes: [] });
  });

  test("a write whose tool never answered, or threw: it may have taken effect, so it is marked not sent again", async () => {
    const tools = fakeTools([Object.assign(new Error("x"), { code: "browser-tool-timeout" }), { kind: "error" }]);
    const timedOut = await failure(toolClient(tools, makeSite(), true).c.call(addNote, { text: "planted" }));
    expect([timedOut.kind, timedOut.details.writeNotResent]).toEqual(["network", true]);
    expect(timedOut.message).toContain("may have taken effect");
    const threw = await failure(toolClient(tools, makeSite(), true).c.call(addNote, { text: "planted" }));
    expect([threw.kind, threw.fingerprint, threw.details.writeNotResent]).toEqual(["drift", "acme:shop:add_note:webmcp::tool_error", true]);
    expect(tools.invoked).toHaveLength(2);
  });

  test("a write whose call threw something else than a browser-page error (Chrome closed, a protocol error): it may have reached the tool, so it is marked not sent again and not run again (#247 review)", async () => {
    const closed = Object.assign(new Error("Target page, context or browser has been closed"), { name: "TargetClosedError" });
    for (const thrown of [new Error("Protocol error (WebMCP.invokeTool): planted"), closed]) {
      const tools = fakeTools([thrown, { kind: "done", output: { id: "n-2" } }]);
      const w = toolClient(tools, makeSite(), true).c;
      const e = await failure(w.call(addNote, { text: "planted" }));
      expect([e.kind, e.details.writeNotResent, w.writeNotResent]).toEqual(["network", true, true]);
      expect(e.message).toContain("may have taken effect");
      expect(tools.invoked).toHaveLength(1);
    }
    // A read is tried again, as before.
    const reads = fakeTools([closed, { kind: "done", output: { notes: [] } }]);
    const r = toolClient(reads).c;
    expect(await r.call(findNotes, { word: "planted" })).toEqual({ notes: [] });
    expect(r.writeNotResent).toBe(false);
  });

  test("a Chrome without the WebMCP domain (before 149) is input naming the version, with a next to update Chrome, and is never tried again (#247 review)", async () => {
    // Chrome's answer to a method it does not know, as Playwright passes it on (measured on a method no Chrome has).
    const cdp = { send: async (method: string) => Promise.reject(new Error(`send: Protocol error (${method}): '${method}' wasn't found`)) };
    const tools = fakeTools();
    let tries = 0;
    tools.webmcp.find = async () => {
      tries++;
      await enableWebMcp(cdp);
      return { kind: "missing" };
    };
    const { c } = toolClient(tools);
    const e = await failure(c.call(findNotes, { word: "planted" }));
    expect([e.kind, tries]).toEqual(["input", 1]);
    expect(e.message).toContain("149");
    expect(errorEnvelope(e, makeSite()).error.next).toContain("update Google Chrome");
    // Any other protocol error is not that: it passes on as it is (a transport error).
    const other = new Error("send: Target closed");
    expect(await enableWebMcp({ send: async () => Promise.reject(other) }).catch((x) => x)).toBe(other);
  });
});

describe("check over WebMCP Operations", () => {
  test("a read: its tool is compared with the Contract, then called (which compares it again); a write: compared only, never called, without --writes too", async () => {
    const tools = fakeTools([{ kind: "done", output: { notes: [] } }]);
    const result = await check(toolClient(tools).c, [findNotes, addNote], {});
    expect(result.operations).toEqual([
      { operation: "find_notes", effect: "read", status: "ok" },
      { operation: "add_note", effect: "write", status: "ok" },
    ]);
    expect(tools.finds).toEqual(["/notes find_notes", "/notes find_notes", "/notes add_note"]);
    expect(tools.invoked.map((i) => i.tool)).toEqual(["find_notes"]);
  });

  test("a changed inputSchema or a tool gone is Drift with a Fingerprint by path, and the read is not called", async () => {
    const changed = pageTool("find_notes", { ...INPUT, properties: { word: { type: "string" }, limit: { type: "integer" } } });
    const tools = fakeTools([], [{ kind: "tool", tool: changed }, { kind: "missing" }]);
    const e = await failure(check(toolClient(tools).c, [findNotes, addNote], {}));
    expect(e.kind).toBe("drift");
    expect(e.details.drifts).toEqual([
      { operation: "find_notes", fingerprint: "acme:shop:find_notes:webmcp:inputSchema.properties.limit:added", diff: [{ path: "inputSchema.properties.limit", code: "added" }] },
      { operation: "add_note", fingerprint: "acme:shop:add_note:webmcp::missing", diff: [] },
    ]);
    expect(tools.invoked).toEqual([]);
  });

  test("an outputSchema the Contract keeps is compared too", async () => {
    const op = defineOperation({ ...findNotes, webmcp: { ...findNotes.webmcp!, outputSchema: { type: "object", properties: { notes: { type: "array" } } } } });
    const tools = fakeTools([], [{ kind: "tool", tool: { ...pageTool("find_notes"), outputSchema: { type: "object", properties: { items: { type: "array" } } } } }]);
    const e = await failure(check(toolClient(tools).c, [op], {}));
    expect(e.details.drifts?.[0]?.diff).toEqual([
      { path: "outputSchema.properties.notes", code: "removed" },
      { path: "outputSchema.properties.items", code: "added" },
    ]);
  });
});

test("remote mode refuses to serve without Chrome when an Operation is a WebMCP tool's", async () => {
  const deps = { env: { SITE_CLI_HOME: home.dir, SITE_CLI_CHROME: "/nowhere/chrome", OWNER_PASSWORD_HASH: "x" }, note: () => {} };
  const { output, code } = await run(["mcp", "--http"], { site: makeSite(), operations: [findNotes], commands: [], deps });
  expect(code).toBe(2);
  expect(errorOf(output).message).toContain("WebMCP");
});
