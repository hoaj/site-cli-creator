// The MCP surface's tools, built from the App: local mode (runtime/mcp.ts over stdio) and remote mode
// (runtime/remote.ts over HTTP) serve the same list. Also the Setup page's check of an uploaded Session.
import { z } from "zod";
import { RATE_LIMIT } from "./bot-wall";
import { Client, type ClientOptions, type Deps } from "./call";
import { check, findOperation } from "./check";
import { doctor, isCompiled } from "./doctor";
import { Failure } from "./envelope";
import { input } from "./flags";
import { BUILTINS, flagDescription, GLOBAL_FLAGS, isWriteCommand } from "./help";
import { createMcpServer, toolName, type McpTool, type ServerInfo } from "./mcp";
import { neverList } from "./never";
import { outputJsonSchema } from "./output";
import type { Session } from "./session";
import type { SessionCheck } from "./setup";
import { siteUrl, type Site } from "./site";
import { afterWrite, assertOutputSchemas, Checked, defaultDeps, failed, ok, runTask, signedIn, type App } from "./task";

const CHECK_SUMMARY = "Call every read Operation live and validate it against its Contract, to tell whether the site changed";

const MCP_ACCOUNT = z.string().min(1).optional().describe(flagDescription(GLOBAL_FLAGS, "account"));
const MCP_CONFIRM = z.boolean().optional().describe("send the write; without it the tool returns a dry run to show the user first");

/**
 * What the Setup page says when it cannot take an uploaded Session: one sentence for the Owner,
 * built from the Failure's kind and never from its message, so nothing the site sent is echoed.
 */
function sessionReason(e: unknown, skill: string): string {
  if (e instanceof Failure) {
    const refused = e.kind === "session" || (e.kind === "drift" && !!e.drifts?.length && e.drifts.every((d) => d.fingerprint.split(":")[3] === "auth"));
    if (refused) return `the site did not accept this Session (signed out or expired). Run \`${skill} login\` on your computer again and upload the new session.json`;
    if (e.kind === "network" && e.details.blocked === RATE_LIMIT) return "the site is limiting how often it may be asked right now (HTTP 429); try again in a few minutes";
    if (e.kind === "network" && e.details.blocked) return "the site refused this server's requests as automated traffic (bot protection), so it cannot reach the site this way; trying again will not help";
    if (e.kind === "network") return "the site is not responding right now; try again later";
    if (e.kind === "drift") return `the site has changed (Drift), so the Session could not be checked; run \`${skill} check\` on your computer`;
  }
  return "the Session could not be checked (an error inside the server)";
}

/**
 * The Setup page's live check: the read Operations, called as `check` does but with the uploaded
 * Session and no sign-in, so a bad upload is refused before it replaces a working Session. Only
 * login.refresh may renew it, in memory: then the renewed Session comes back to be stored, since the
 * upload's refresh token is spent. Nothing is saved here.
 */
export async function checkSession(app: App, candidate: Session): Promise<SessionCheck> {
  const deps = defaultDeps(app);
  const client = new Client(app.site, deps, { session: candidate, reauth: "renew", surface: "mcp" });
  try {
    let result: Awaited<ReturnType<typeof check>>;
    try {
      result = await check(client, app.operations, { writes: false });
    } catch (e) {
      // Several accounts and no account asked for: check ends in input naming them. One account proves the Session works.
      const accounts = e instanceof Failure && e.kind === "input" ? e.details.accounts : undefined;
      if (!accounts?.length) throw e;
      result = await check(client, app.operations, { writes: false, account: accounts[0]!.id });
    }
    const tried = result.operations.filter((r) => r.effect === "read" && r.status === "ok").length;
    // Nothing ran: fine when the reads need input no Session supplies (check's "never checkable" and
    // "needs input the chain does not supply" skips); not when a value the Session should hold is
    // missing ("no value for <key>"; a "needs <operation>" skip only follows from another row's).
    const lacking = result.operations.some((r) => r.effect === "read" && r.status === "skipped" && r.reason?.startsWith("no value for"));
    if (tried === 0 && lacking) return { ok: false, reason: `this session.json lacks what the site's reads need; upload the file \`${app.site.skill} login\` wrote` };
    const now = client.peek();
    return client.renewed && now ? { ok: true, tried, session: now } : { ok: true, tried };
  } catch (e) {
    return { ok: false, reason: sessionReason(e, app.site.skill) };
  } finally {
    await deps.release?.();
  }
}

/**
 * `loginWaitMs`: how long the login tool waits for the sign-in before answering signingIn (below an
 * MCP client's request timeout). `remote`: the tools of a remote server (below).
 */
export type McpOptions = { loginWaitMs?: number; remote?: boolean };

/**
 * The `mcp` built-in's tools: one per Task command, plus login (auth login), check and doctor.
 * A tool call runs the same code as the CLI command, with three differences: arguments come
 * typed (JSON, not flags), messages and `next` speak of tools, and a command never opens a headed
 * sign-in (Client `surface: "mcp"`), so it fails with session and the client calls login instead.
 * run() has already moved a legacy state dir by the time main() serves. Local mode serves them
 * over stdio (mcpServer); remote mode over HTTP (runtime/remote.ts). In remote mode there is no
 * Chrome to sign in with: the login tool is not listed, check offers no `writes`, and a session
 * failure sends the Owner to the Setup page (the adapter in remote.ts rewrites its `next`).
 */
export function mcpTools(app: App, options: McpOptions = {}): { info: ServerInfo; tools: McpTool[] } {
  const { site } = app;
  // A remote server has no Chrome: a Client there never tries one, so a refused sign-in is a clean session failure.
  const deps: Deps = options.remote ? { ...defaultDeps(app), login: async () => null } : defaultDeps(app);
  const signIn = signInTool(site, deps, options.loginWaitMs ?? 20_000);

  /**
   * `commandName`: the command as a bug key names it, when that is not the tool's own name. `run` makes its Client with
   * `client`, so the result says whether the site answered it (`answered`).
   */
  const tool = ({ run, commandName, outputSchema, ...listed }: Omit<McpTool, "call"> & { commandName?: string; run: (args: any, client: (options?: ClientOptions) => Client) => Promise<unknown> }): McpTool => ({
    ...listed,
    ...(outputSchema && { outputSchema }),
    async call(raw) {
      let made: Client | undefined;
      const client = (options?: ClientOptions) => (made = new Client(site, deps, options));
      const answered = () => (made?.answered ? { answered: true } : {});
      try {
        const r = listed.schema.safeParse(raw);
        if (!r.success) throw input(r.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; "));
        const out = await run(r.data, client);
        // Only a result that passed `output` is promised to match outputSchema.
        return { ...(out instanceof Checked ? { ...ok(out.value), matches: out.valid } : ok(out)), ...answered() };
      } catch (e) {
        return { ...failed(e, site, commandName ?? listed.name, "mcp"), ...answered() };
      } finally {
        await deps.release?.(); // no Chrome stays open between tool calls
      }
    },
  });

  const tasks = app.commands.map((command) => {
    const write = isWriteCommand(command);
    const schema = command.args.extend({ account: MCP_ACCOUNT, ...(write && { confirm: MCP_CONFIRM }) }).strict();
    return tool({
      name: toolName(command.name),
      description: command.summary,
      schema,
      annotations: write ? { title: command.summary, readOnlyHint: false, destructiveHint: true, openWorldHint: true } : { title: command.summary, readOnlyHint: true, openWorldHint: true },
      outputSchema: write ? undefined : outputJsonSchema(command),
      commandName: command.name,
      run: async ({ account, confirm, ...args }, client) => {
        signIn.assertClosed();
        return runTask(client({ confirm: confirm === true, surface: "mcp" }), command, args, account);
      },
    });
  });

  const checkSchema = z.object({
    op: z.string().optional().describe(flagDescription(BUILTINS.check.flags, "op")),
    ...(!options.remote && { writes: z.boolean().optional().describe(flagDescription(BUILTINS.check.flags, "writes")) }),
    account: MCP_ACCOUNT,
  }).strict();

  const tools: McpTool[] = [...tasks];
  if (site.auth === "login" && !options.remote) {
    tools.push(tool({
      name: "login",
      description: "Open Chrome so the user signs in to the site; call it when a tool fails with kind session",
      schema: z.object({}).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      run: signIn.run,
    }));
  }
  tools.push(tool({
    name: "check",
    description: options.remote ? CHECK_SUMMARY : `${CHECK_SUMMARY}; writes: true also checks writes without sending them`,
    schema: checkSchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async ({ op, writes, account }, client) => {
      signIn.assertClosed();
      assertOutputSchemas(app);
      // A write is checked by driving its page in Chrome, which a remote server does not have.
      if (options.remote && op !== undefined && findOperation(app.operations, op).effect === "write") {
        throw input("checking a write needs Chrome, which a remote server does not have; check reads only");
      }
      const checking = client({ surface: "mcp" });
      // A site hook (its sign-in or bootstrap) may have sent a write, as a Task may (#200).
      return check(checking, app.operations, { op, writes: !!writes, account }, app.checkWrites).catch((e) => {
        throw afterWrite(checking, e);
      });
    },
  }));
  // The report (paths, Chrome, gh) describes the server's host, which a remote client cannot act on.
  if (!options.remote) {
    tools.push(tool({
      name: "doctor",
      description: BUILTINS.doctor.summary,
      schema: z.object({}).strict(),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: () => doctor(site, { env: deps.env, exec: app.exec, compiled: isCompiled(), webmcp: app.operations.some((op) => op.webmcp) }),
    }));
  }
  return { info: { name: site.skill === site.plugin ? site.plugin : `${site.plugin}-${site.skill}`, version: site.version, instructions: instructions(site, !!options.remote) }, tools };
}

/**
 * The login tool's headed sign-in. `run` opens Chrome for the user to sign in, and answers within
 * waitMs either way, so one sign-in never holds the server (calls are handled one at a time) past the
 * client's request timeout. A sign-in still open answers signingIn; calling login again reports on
 * that same sign-in. `assertClosed` ends any other tool call while its Chrome window is open.
 */
function signInTool(site: Site, deps: Deps, waitMs: number) {
  let open: Promise<unknown> | null = null;
  const assertClosed = () => {
    if (!open) return;
    throw new Failure("session", `A sign-in to ${siteUrl(site)} is still open in a Chrome window.`, {
      next: "Ask the user to finish signing in in the Chrome window, then call this tool again.",
    });
  };
  const start = () => {
    const client = new Client(site, deps);
    return client.signIn(false).then((session) => {
      if (!session) throw new Failure("session", `Sign-in to ${siteUrl(site)} did not complete in the Chrome window.`, { next: "Ask the user whether they want to try again; if so, call login again and have them finish signing in in the Chrome window." });
      return signedIn(client, session);
    }, (e) => {
      // The login tool's own failure (no Chrome, a profile in use): pointing back at login would loop. A postLogin write
      // not sent again keeps its own next: calling login again would send it again (#200).
      if (e instanceof Failure && e.kind === "session" && !e.details.writeNotResent) e = new Failure("session", e.message, { ...e.details, next: "Tell the user what the message says; once they have fixed it, call login again." });
      throw afterWrite(client, e);
    });
  };
  const run = async () => {
    if (!open) {
      const started = start();
      open = started;
      started.then(() => { open = null; }, () => { open = null; });
    }
    const done = await Promise.race([open.then((r) => ({ r })), Bun.sleep(waitMs).then(() => null)]);
    if (!done) return { signingIn: true, message: "Chrome is open for the user to sign in. Ask them to finish there, then call login again to confirm, or call the tool that needed it." };
    return done.r;
  };
  return { run, assertClosed };
}

function instructions(site: Site, remote: boolean): string {
  const never = neverList(site);
  return [
    `These tools run Tasks on ${siteUrl(site)}${site.auth === "login" ? " as the signed-in user" : ""}; every result is JSON.`,
    `A tool with a confirm argument writes: call it without confirm first, show the user the dry run it returns, and call it again with confirm: true only after the user's explicit yes.`,
    `A failed call returns {"error": {kind, message, next}}: do what next says. On kind drift, stop and do not work around it.`,
    `A result with partial: {reason} is incomplete: the site's sign-in wall or rate limit stopped the tool part way; tell the user so and why, and do not call it again at once.`,
    ...(remote ? [`When a tool fails with kind session, the Owner must give this server a new Session on its Setup page; do what next says.`] : []),
    ...(never.length ? [`These tools never do the following: ${never.map((n) => n.why.replace(/[.!?]+$/, "")).join("; ")}.`] : []),
  ].join(" ");
}

/** Local mode: the tools as a stdio JSON-RPC server. */
export function mcpServer(app: App, options: McpOptions = {}) {
  const { info, tools } = mcpTools(app, options);
  return createMcpServer(info, tools);
}
